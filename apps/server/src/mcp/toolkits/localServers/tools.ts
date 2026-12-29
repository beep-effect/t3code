import { PortSchema, ThreadId } from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as LocalServerApps from "../../../preview/LocalServerApps.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const shared = {
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    LocalServerApps.LocalServerApps,
  ],
};

const ListedServer = Schema.Struct({
  name: Schema.String,
  url: Schema.NullOr(Schema.String),
  /** Null when no port is known to be the main one; `otherPorts` then holds them all. */
  mainPort: Schema.NullOr(PortSchema),
  otherPorts: Schema.Array(PortSchema),
  folder: Schema.NullOr(Schema.String),
  startedAt: Schema.NullOr(Schema.String),
  own: Schema.Boolean,
  canStop: Schema.Boolean,
  thread: Schema.NullOr(
    Schema.Struct({
      threadId: ThreadId,
      title: Schema.NullOr(Schema.String),
      /** The subagent or side chat of that thread which started it. */
      startedBy: Schema.NullOr(Schema.Struct({ threadId: ThreadId, title: Schema.String })),
    }),
  ),
});

const LocalServerListTool = Tool.make("t3_local_server_list", {
  ...shared,
  description:
    "List the local servers T3 Code threads started on this machine: name, address, ports, folder, start time and thread. Others may hold ports too. `own:true` marks this thread's: its subagents' and its T3 terminals' included.",
  success: Schema.Struct({ servers: Schema.Array(ListedServer) }),
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const LocalServerStopTool = Tool.make("t3_local_server_stop", {
  ...shared,
  description:
    "Stop one of this thread's `own` local servers by any of its ports. Ends the whole app with all its ports. Use it, not kill by name or PID. Only for servers you or your subagents started, or the user asked to stop. Another thread's is refused: use another port or ask the user.",
  parameters: Schema.Struct({ port: PortSchema }),
  success: Schema.Struct({ name: Schema.String, ports: Schema.Array(PortSchema) }),
})
  .annotate(Tool.Destructive, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const LocalServersToolkit = Toolkit.make(LocalServerListTool, LocalServerStopTool);
