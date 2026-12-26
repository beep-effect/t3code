import { McpServerName } from "@t3tools/contracts/agentTools";
import { ProjectId, SecretRef, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { ExecutionEnvironmentDescriptor } from "@t3tools/contracts/environment";
import {
  OrchestratorMcpEnvironmentTarget,
  OrchestratorMcpFailure,
} from "@t3tools/contracts/orchestratorMcp";
import { HostPressureLevel } from "@t3tools/contracts/resourceTelemetry";
import {
  BackgroundActivityProfile,
  BackgroundActivityProfileSelection,
  ServerSettings,
  ServerSettingsPatch,
} from "@t3tools/contracts/settings";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { McpStartupFailure } from "@t3tools/contracts/server";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as Schema from "effect/Schema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";
import * as ServerEnvironment from "../../../environment/ServerEnvironment.ts";
import * as McpSignIn from "../../../mcpApps/McpSignIn.ts";
import * as HostResources from "../../../resourceTelemetry/HostResources.ts";
import * as WorkloadHistory from "../../../resourceTelemetry/WorkloadHistory.ts";
import * as ThreadCommandExecutor from "../../../orchestration-v2/ThreadCommandExecutor.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as Project from "../../../project/ProjectService.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import * as SecretRequests from "../../../secrets/SecretRequests.ts";
import * as Settings from "../../../serverSettings.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const PreferenceFields = {
  environmentName: ServerSettings.fields.environmentName,
  defaultThreadEnvMode: ServerSettings.fields.defaultThreadEnvMode,
  newWorktreesStartFromOrigin: ServerSettings.fields.newWorktreesStartFromOrigin,
  enableProviderUpdateChecks: ServerSettings.fields.enableProviderUpdateChecks,
  backgroundActivity: Schema.Struct({ profile: BackgroundActivityProfileSelection }),
  sourceControlWritingStyle: Schema.Struct({
    mode: Schema.String,
    followChangeRequestTemplates: Schema.Boolean,
    customInstructions: Schema.String,
    truncated: Schema.Boolean,
  }),
};
const shared = {
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    ServerEnvironment.ServerEnvironment,
    Settings.ServerSettingsService,
    ThreadCommandExecutor.ThreadCommandExecutor,
    HostResources.HostResources,
    WorkloadHistory.WorkloadHistory,
    McpSignIn.McpSignIn,
  ],
};
const Machine = Schema.Struct({
  pressure: Schema.Struct({
    memory: HostPressureLevel,
    cpu: HostPressureLevel,
    io: HostPressureLevel,
    disk: HostPressureLevel,
  }).annotate({
    description:
      "Whether work here is stalling, by cause. `none` is fine even when busy; `elevated` slows agents; `severe` stalls or fails them.",
  }),
  cpuCount: Schema.Number,
  cpuUsedPercent: Schema.NullOr(Schema.Number),
  memoryAvailableGb: Schema.Number,
  memoryTotalGb: Schema.Number,
  diskFreeGb: Schema.NullOr(Schema.Number),
  /** Absent before the first recorded minute and from older servers. Null is not measured. */
  lastHour: Schema.optionalKey(
    Schema.Struct({
      starvedMinutes: Schema.NullOr(Schema.Number),
      oomKills: Schema.NullOr(Schema.Number),
      lowestAvailableMemoryBytes: Schema.NullOr(Schema.Number),
    }),
  ),
});
const EnvironmentReadTool = Tool.make("t3_environment_read", {
  ...shared,
  description:
    "Read this server's identity, preferences and current machine load. To pick the least loaded machine, read each linked environment and compare `machine`. Providers and models: `orchestrator_capabilities`.",
  parameters: Schema.Struct({ environmentId: OrchestratorMcpEnvironmentTarget }),
  success: Schema.Struct({
    environmentId: ExecutionEnvironmentDescriptor.fields.environmentId,
    label: Schema.String,
    serverVersion: Schema.String,
    platform: ExecutionEnvironmentDescriptor.fields.platform,
    preferences: Schema.Struct(PreferenceFields),
    /** Absent from older servers. */
    machine: Schema.optionalKey(Machine),
  }),
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);
const EnvironmentPreferencesTool = Tool.make("t3_environment_preferences_update", {
  ...shared,
  description:
    "Update environment preferences. Live full-access or default caller only. Omitted fields stay; `''` clears.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    environmentName: ServerSettingsPatch.fields.environmentName,
    defaultThreadEnvMode: ServerSettingsPatch.fields.defaultThreadEnvMode,
    newWorktreesStartFromOrigin: ServerSettingsPatch.fields.newWorktreesStartFromOrigin,
    enableProviderUpdateChecks: ServerSettingsPatch.fields.enableProviderUpdateChecks,
    backgroundActivity: Schema.optionalKey(Schema.Struct({ profile: BackgroundActivityProfile })),
    sourceControlWritingStyle: ServerSettingsPatch.fields.sourceControlWritingStyle,
  }),
  success: Schema.Struct(PreferenceFields),
}).annotate(Tool.Destructive, true);
// A secret is never a plain value: settings.json holds plain values as written.
const McpValueRead = Schema.Union([Schema.String, Schema.Struct({ stored: Schema.Boolean })]);
const McpValueWrite = Schema.Union([
  Schema.String,
  Schema.Struct({ secretRef: SecretRef, prefix: Schema.optionalKey(Schema.String) }),
  Schema.Struct({ stored: Schema.Literal(true) }),
]);
const mcpServerFields = <Value extends Schema.Top>(value: Value) =>
  Schema.Struct({
    enabled: Schema.optionalKey(Schema.Boolean),
    command: Schema.optionalKey(TrimmedNonEmptyString),
    args: Schema.optionalKey(Schema.Array(Schema.String)),
    eager: Schema.optionalKey(Schema.Boolean),
    env: Schema.optionalKey(Schema.Record(TrimmedNonEmptyString, value)),
    url: Schema.optionalKey(TrimmedNonEmptyString),
    headers: Schema.optionalKey(Schema.Record(TrimmedNonEmptyString, value)),
    oauth: Schema.optionalKey(
      Schema.Struct({
        clientId: TrimmedNonEmptyString,
        clientSecret: Schema.optionalKey(value),
      }),
    ),
  });
const mcpShared = {
  ...shared,
  dependencies: [
    ...shared.dependencies,
    SecretRequests.SecretRequests,
    Project.ProjectService,
    ProviderRegistry.ProviderRegistry,
    McpProviderSessions.McpProviderSessions,
  ],
};
const McpServersResult = {
  servers: Schema.Record(McpServerName, mcpServerFields(McpValueRead)),
  /** Absent from older servers, like `warnings`. */
  agentServersOff: Schema.optionalKey(Schema.Array(Schema.String)),
};
const McpServerWarning = Schema.Struct({
  name: Schema.String,
  instanceId: ProviderInstanceId,
  provider: Schema.String,
  definedBy: McpStartupFailure.fields.definedBy,
  projectId: McpStartupFailure.fields.projectId,
  failedAt: McpStartupFailure.fields.failedAt,
  message: McpStartupFailure.fields.message,
});
const McpServersReadTool = Tool.make("t3_mcp_servers_read", {
  ...mcpShared,
  description:
    "List the environment's MCP servers, or with `projectId` that project's own. A secret shows as `{ stored }`. `warnings`: servers that failed to start. `agentServersOff`: agents' own servers turned off.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    projectId: Schema.optional(ProjectId),
  }),
  success: Schema.Struct({
    ...McpServersResult,
    warnings: Schema.optionalKey(Schema.Array(McpServerWarning)),
  }),
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);
const McpServerUpdateTool = Tool.make("t3_mcp_server_update", {
  ...mcpShared,
  description:
    "Add, replace or remove (`server: null`) an environment MCP server. Live full-access or default caller only. `command` (+ `args`, `env`) or `url` (+ `headers`, `oauth` for a client the user registered, as Google's need). `eager`: start `command` with every session, not on first use (watchers, ports). A secret is `${ENV_VAR}`, `{ secretRef, prefix? }` from `request_secret`, or `{ stored: true }` to keep one. With `projectId`, that project's; `{ enabled }` alone switches the environment's there. `agentServer` instead of `server` turns an agent's own server, such as a plugin's, off or on everywhere, by its exact name.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    projectId: Schema.optional(ProjectId),
    // Agents name their own servers more freely than T3 does, as in `plugin:docs:docs`.
    name: TrimmedNonEmptyString,
    server: Schema.optionalKey(Schema.NullOr(mcpServerFields(McpValueWrite))),
    agentServer: Schema.optionalKey(Schema.Literals(["off", "on"])),
  }),
  success: Schema.Struct(McpServersResult),
}).annotate(Tool.Destructive, true);
export const EnvironmentToolkit = Toolkit.make(
  EnvironmentReadTool,
  EnvironmentPreferencesTool,
  McpServersReadTool,
  McpServerUpdateTool,
);
