import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  RunId,
  SecretRef,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { DEFAULT_SERVER_SETTINGS, type ServerSettings } from "@t3tools/contracts/settings";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as McpToolkitSupport from "../../../../testkit/McpToolkitSupport.ts";
import * as McpSignIn from "../../../mcpApps/McpSignIn.ts";
import * as EventSink from "../../../orchestration-v2/EventSink.ts";
import * as ProjectStore from "../../../orchestration-v2/ProjectStore.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import * as HostResources from "../../../resourceTelemetry/HostResources.ts";
import * as WorkloadHistory from "../../../resourceTelemetry/WorkloadHistory.ts";
import * as NativeTelemetryClient from "../../../resourceTelemetry/NativeTelemetryClient.ts";
import * as SecretRequests from "../../../secrets/SecretRequests.ts";
import * as Settings from "../../../serverSettings.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpSignInNotices from "../../McpSignInNotices.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { idleThreadProjection, liveThreadShell } from "../../McpToolAccess.testkit.ts";
import * as EnvironmentHandlers from "./handlers.ts";
import { EnvironmentToolkit } from "./tools.ts";

const environmentId = EnvironmentId.make("environment:preferences");
const threadId = ThreadId.make("thread:preferences");
const projectId = ProjectId.make("project:preferences");
const runId = RunId.make("run:preferences");

const seedState = Layer.effectDiscard(
  Effect.gen(function* () {
    const projectStore = yield* ProjectStore.ProjectStoreV2;
    yield* projectStore.apply({
      sequence: 1,
      eventId: EventId.make("seed:project:preferences"),
      aggregateKind: "project",
      aggregateId: projectId,
      occurredAt: "2026-10-18T00:00:00.000Z",
      commandId: null,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      type: "project.created",
      payload: {
        projectId,
        title: "Preferences",
        workspaceRoot: "/workspace/preferences",
        defaultModelSelection: null,
        scripts: [],
        createdAt: "2026-10-18T00:00:00.000Z",
        updatedAt: "2026-10-18T00:00:00.000Z",
      },
    });
    const eventSink = yield* EventSink.EventSinkV2;
    const shell = { ...liveThreadShell(threadId), projectId };
    const events: ReadonlyArray<OrchestrationV2DomainEvent> = [
      {
        id: EventId.make("seed:thread:preferences"),
        type: "thread.created",
        threadId,
        occurredAt: DateTime.makeUnsafe(0),
        payload: idleThreadProjection(shell).thread,
      },
      {
        id: EventId.make("seed:run:preferences"),
        type: "run.created",
        threadId,
        runId,
        occurredAt: DateTime.makeUnsafe(0),
        payload: {
          id: runId,
          threadId,
          ordinal: 1,
          providerInstanceId: ProviderInstanceId.make("codex"),
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
          providerThreadId: null,
          userMessageId: MessageId.make("msg:preferences:1"),
          rootNodeId: null,
          activeAttemptId: null,
          status: "running",
          requestedAt: DateTime.makeUnsafe(0),
          startedAt: null,
          completedAt: null,
          checkpointId: null,
          contextHandoffId: null,
        },
      },
    ];
    yield* eventSink.write({ events });
  }),
);

const layerEnvironment = (
  overrides: {
    readonly consumeSecret?: SecretRequests.SecretRequests["Service"]["consume"];
    readonly settings?: Partial<ServerSettings>;
    readonly providers?: ReadonlyArray<ServerProvider>;
    readonly history?: Layer.Layer<WorkloadHistory.WorkloadHistory>;
  } = {},
) => {
  const layerBase = McpToolkitSupport.makeMcpTestBaseLayer({
    prefix: "t3-mcp-environment-",
    name: "mcp-environment",
    environmentDescriptor: {
      environmentId,
      label: "Test",
      platform: { os: "linux", arch: "x64" },
      serverVersion: "0.0.0",
      capabilities: { repositoryIdentity: false },
    },
    ...(overrides.settings === undefined ? {} : { settings: overrides.settings }),
  });
  const layerSupport = seedState.pipe(Layer.provideMerge(layerBase));
  const layerSecrets =
    overrides.consumeSecret === undefined
      ? layerSupport
      : Layer.effect(
          SecretRequests.SecretRequests,
          Effect.map(SecretRequests.SecretRequests, (real) =>
            SecretRequests.SecretRequests.of({
              ...real,
              consume: overrides.consumeSecret!,
            }),
          ),
        ).pipe(Layer.provideMerge(layerSupport));
  const layerSignIn = Layer.fresh(McpSignIn.layer).pipe(
    Layer.provide(McpSignInNotices.layer),
    Layer.provideMerge(McpProviderSessions.layer),
    Layer.provideMerge(layerSecrets),
  );

  return McpToolAccess.HandlersLayer.layer(EnvironmentHandlers.layer).pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        layerSignIn,
        Layer.succeed(McpInvocationContext.McpInvocationContext, {
          environmentId,
          requestNamespace: "provider:preferences",
          thread: {
            threadId,
            providerSessionId: "provider:preferences",
            providerInstanceId: ProviderInstanceId.make("codex"),
          },
          client: undefined,
          capabilities: new Set(["orchestration" as const]),
          issuedAt: 0,
        }),
        HostResources.layer.pipe(
          Layer.provide(NativeTelemetryClient.layerTest()),
          Layer.provide(layerSignIn),
        ),
        overrides.history ?? WorkloadHistory.layerTest,
        Layer.effect(
          ProviderRegistry.ProviderRegistry,
          Effect.map(ProviderRegistry.ProviderRegistry, (registry) => ({
            ...registry,
            getProviders: Effect.succeed(overrides.providers ?? []),
          })),
        ).pipe(Layer.provide(layerSignIn)),
      ),
    ),
  );
};

it.effect("t3_mcp_server_update saves a secretRef as a secret and never shows it back", () => {
  const ref = SecretRef.make("secret-ref:linear");
  const clientRef = SecretRef.make("secret-ref:linear-client");
  return Effect.gen(function* () {
    const toolkit = yield* EnvironmentToolkit;
    const settings = yield* Settings.ServerSettingsService;
    const result = yield* toolkit
      .handle("t3_mcp_server_update", {
        name: "linear",
        server: {
          url: "https://mcp.linear.app/mcp",
          headers: {
            Authorization: { secretRef: ref, prefix: "Bearer " },
            "X-Team": "${LINEAR_TEAM}",
          },
          oauth: { clientId: "lin-client", clientSecret: { secretRef: clientRef } },
        },
      })
      .pipe(Stream.unwrap, Stream.runCollect);

    expect(result.at(-1)?.result).toEqual({
      agentServersOff: [],
      servers: {
        linear: {
          enabled: true,
          url: "https://mcp.linear.app/mcp",
          headers: { Authorization: { stored: true }, "X-Team": "${LINEAR_TEAM}" },
          oauth: { clientId: "lin-client", clientSecret: { stored: true } },
        },
      },
    });
    const saved = yield* settings.getSettings;
    expect(saved.mcpServers).toEqual({
      linear: {
        enabled: true,
        transport: {
          type: "http",
          url: "https://mcp.linear.app/mcp",
          headers: [
            { name: "Authorization", value: "Bearer lin-secret", sensitive: true },
            { name: "X-Team", value: "${LINEAR_TEAM}", sensitive: false },
          ],
          oauth: {
            clientId: "lin-client",
            clientSecret: { value: "client-secret", sensitive: true },
          },
        },
      },
    });
  }).pipe(
    Effect.provide(
      layerEnvironment({
        consumeSecret: (input) =>
          input.ref === ref
            ? Effect.succeed("lin-secret")
            : input.ref === clientRef
              ? Effect.succeed("client-secret")
              : Effect.die("unexpected secretRef"),
      }),
    ),
  );
});

it.effect("t3_mcp_server_update refuses to keep a secret across a change of transport", () => {
  const existing = {
    enabled: true,
    transport: {
      type: "http" as const,
      url: "https://mcp.linear.app/mcp",
      headers: [{ name: "Authorization", value: "Bearer lin-secret", sensitive: true }],
    },
  };
  return Effect.gen(function* () {
    const toolkit = yield* EnvironmentToolkit;
    const settings = yield* Settings.ServerSettingsService;
    const result = yield* toolkit
      .handle("t3_mcp_server_update", {
        name: "linear",
        server: { command: "linear-mcp", env: { Authorization: { stored: true } } },
      })
      .pipe(Stream.unwrap, Stream.runCollect);
    expect(result.at(-1)?.result).toMatchObject({ code: "invalid_request" });
    expect((yield* settings.getSettings).mcpServers.linear).toEqual(existing);
  }).pipe(
    Effect.provide(
      layerEnvironment({
        settings: {
          mcpServers: { linear: existing },
        },
      }),
    ),
  );
});

it.effect("t3_mcp_server_update with projectId switches the environment's server there", () => {
  const linear = {
    enabled: true,
    transport: {
      type: "http" as const,
      url: "https://mcp.linear.app/mcp",
      headers: [{ name: "Authorization", value: "Bearer lin-secret", sensitive: true }],
    },
  };
  return Effect.gen(function* () {
    const toolkit = yield* EnvironmentToolkit;
    const settings = yield* Settings.ServerSettingsService;
    const result = yield* toolkit
      .handle("t3_mcp_server_update", { projectId, name: "docs", server: { enabled: false } })
      .pipe(Stream.unwrap, Stream.runCollect);

    const saved = yield* settings.getSettings;
    expect(saved.projectSettingsOverrides[projectId]?.mcpServers).toEqual({
      linear,
      docs: { enabled: false },
    });
    expect(result.at(-1)?.result).toEqual({
      agentServersOff: [],
      servers: {
        linear: {
          enabled: true,
          url: "https://mcp.linear.app/mcp",
          headers: { Authorization: { stored: true } },
        },
        docs: { enabled: false },
      },
    });
  }).pipe(
    Effect.provide(
      layerEnvironment({
        settings: {
          mcpServers: {
            docs: {
              enabled: true,
              transport: { type: "stdio", command: "docs-mcp", args: [], env: [] },
            },
          },
          projectSettingsOverrides: {
            [projectId]: { defaultAutoPull: false, mcpServers: { linear } },
          },
        },
      }),
    ),
  );
});

it.effect("t3_mcp_server_update sets how a command server starts, in its own scope", () =>
  Effect.gen(function* () {
    const toolkit = yield* EnvironmentToolkit;
    const settings = yield* Settings.ServerSettingsService;
    const update = Effect.fnUntraced(function* (input: {
      readonly projectId?: typeof projectId;
      readonly server: { readonly command: string; readonly eager?: boolean };
    }) {
      const result = yield* toolkit
        .handle("t3_mcp_server_update", { name: "watcher", ...input })
        .pipe(Stream.unwrap, Stream.runCollect);
      return result.at(-1)?.result;
    });
    expect(yield* update({ server: { command: "watch", eager: true } })).toMatchObject({
      servers: { watcher: { command: "watch", eager: true } },
    });
    yield* update({ projectId, server: { command: "own", eager: false } });
    // Left out, the project's choice stays.
    yield* update({ projectId, server: { command: "own-2" } });
    const saved = yield* settings.getSettings;
    expect(saved.eagerMcpServers).toEqual(["watcher"]);
    expect(saved.projectSettingsOverrides[projectId]?.mcpServers?.watcher).toMatchObject({
      transport: { command: "own-2" },
      eager: false,
    });
  }).pipe(Effect.provide(layerEnvironment())),
);

it.effect("t3_mcp_server_update turns an agent's own server off and on, never one of T3's", () => {
  const transport = { type: "stdio" as const, command: "docs-mcp", args: [], env: [] };
  return Effect.gen(function* () {
    const toolkit = yield* EnvironmentToolkit;
    const settings = yield* Settings.ServerSettingsService;
    const update = Effect.fnUntraced(function* (name: string, agentServer: "off" | "on") {
      const result = yield* toolkit
        .handle("t3_mcp_server_update", { name, agentServer })
        .pipe(Stream.unwrap, Stream.runCollect);
      return result.at(-1)?.result;
    });
    for (const name of ["plugin:telegram:telegram", "plugin:My Tools:Docs Search"]) {
      expect(yield* update(name, "off")).toMatchObject({ agentServersOff: [name] });
      expect((yield* settings.getSettings).disabledAgentMcpServers).toEqual([name]);
      expect(yield* update(name, "on")).toMatchObject({ agentServersOff: [] });
    }
    expect(yield* update("docs", "off")).toMatchObject({
      code: "invalid_request",
      message: expect.stringContaining("in the environment"),
    });
    expect(yield* update("notes", "off")).toMatchObject({
      code: "invalid_request",
      message: expect.stringContaining(`in project "Preferences" (${projectId})`),
    });
    expect((yield* settings.getSettings).disabledAgentMcpServers).toEqual([]);
  }).pipe(
    Effect.provide(
      layerEnvironment({
        settings: {
          mcpServers: { docs: { enabled: true, transport } },
          projectSettingsOverrides: {
            [projectId]: {
              defaultAutoPull: false,
              mcpServers: { notes: { enabled: true, transport } },
            },
          },
        },
      }),
    ),
  );
});

it.effect("t3_mcp_servers_read lists what failed to start without the agent's own words", () => {
  const claude = ProviderInstanceId.make("claude");
  const provider: ServerProvider = {
    instanceId: claude,
    driver: ProviderDriverKind.make("claudeAgent"),
    displayName: "Claude",
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "unknown" },
    checkedAt: "2026-10-18T00:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
  };
  return Effect.gen(function* () {
    const toolkit = yield* EnvironmentToolkit;
    const sessions = yield* McpProviderSessions.McpProviderSessions;
    for (const [name, error] of [
      ["docs", "connect ECONNREFUSED https://docs.example/?token=s3cret"],
      ["telegram", "spawn failed: ENOENT"],
    ] as const) {
      yield* sessions.reportStartup(threadId, claude, name, { canDisable: true, error });
    }
    const result = yield* toolkit
      .handle("t3_mcp_servers_read", {})
      .pipe(Stream.unwrap, Stream.runCollect);
    expect(result.at(-1)?.result).toEqual({
      servers: {},
      agentServersOff: ["telegram"],
      warnings: [
        {
          name: "docs",
          instanceId: claude,
          provider: "Claude",
          definedBy: "agent",
          projectId: null,
          failedAt: "1970-01-01T00:00:00.000Z",
          message: "The connection was refused.",
        },
      ],
    });
  }).pipe(
    Effect.provide(
      layerEnvironment({
        settings: { disabledAgentMcpServers: ["telegram"] },
        providers: [provider],
      }),
    ),
  );
});

const readEnvironment = Effect.gen(function* () {
  const toolkit = yield* EnvironmentToolkit;
  const result = yield* toolkit
    .handle("t3_environment_read", {})
    .pipe(Stream.unwrap, Stream.runCollect);
  return result.at(-1)?.result;
});

it.live("t3_environment_read reports the last hour only once a reading exists", () =>
  Effect.gen(function* () {
    expect(yield* readEnvironment.pipe(Effect.provide(layerEnvironment()))).not.toHaveProperty(
      "machine.lastHour",
    );
    const history = Layer.effect(
      WorkloadHistory.WorkloadHistory,
      Effect.map(WorkloadHistory.WorkloadHistory, (empty) => ({
        ...empty,
        read: Effect.fn("WorkloadHistory.read")(function* (input) {
          return {
            ...(yield* empty.read(input)),
            recordedMinutes: 60,
            starvedMinutes: 7,
            oomKills: { machine: 2, agents: null },
          };
        }),
      })),
    ).pipe(Layer.provide(WorkloadHistory.layerTest));
    expect(
      yield* readEnvironment.pipe(Effect.provide(layerEnvironment({ history }))),
    ).toMatchObject({
      machine: { lastHour: { starvedMinutes: 7, oomKills: 2, lowestAvailableMemoryBytes: null } },
    });
  }),
);

it("preferences cuts writing-style instructions at a whole grapheme", () => {
  const view = (customInstructions: string) =>
    EnvironmentHandlers.preferences({
      ...DEFAULT_SERVER_SETTINGS,
      sourceControlWritingStyle: {
        ...DEFAULT_SERVER_SETTINGS.sourceControlWritingStyle,
        customInstructions,
      },
    }).sourceControlWritingStyle;

  expect(view(`${"a".repeat(3999)}🇺🇸`)).toMatchObject({
    customInstructions: "a".repeat(3999),
    truncated: true,
  });
  expect(view(`${"a".repeat(3999)}ကါ`)).toMatchObject({
    customInstructions: "a".repeat(3999),
    truncated: true,
  });
});

it.live(
  "t3_environment_preferences_update activates hideNewModelsByDefault from live providers",
  () =>
    Effect.gen(function* () {
      const codex = ProviderInstanceId.make("codex");
      const toolkit = yield* EnvironmentToolkit;
      const before = yield* toolkit
        .handle("t3_environment_read", {})
        .pipe(Stream.unwrap, Stream.runCollect);
      expect(before.at(-1)?.result).toMatchObject({
        preferences: { hideNewModelsByDefault: false },
      });

      const updated = yield* toolkit
        .handle("t3_environment_preferences_update", { hideNewModelsByDefault: true })
        .pipe(Stream.unwrap, Stream.runCollect);
      expect(updated.at(-1)?.result).toMatchObject({ hideNewModelsByDefault: true });

      const saved = yield* (yield* Settings.ServerSettingsService).getSettings;
      expect(saved.hideNewModelsByDefault).toBe(true);
      expect(saved.providerModelPreferences?.[codex]?.shownModels).toEqual(["gpt-shown"]);
    }).pipe(
      Effect.provide(
        layerEnvironment({
          providers: [
            {
              instanceId: ProviderInstanceId.make("codex"),
              driver: ProviderDriverKind.make("codex"),
              enabled: true,
              installed: true,
              version: null,
              status: "ready",
              auth: { status: "authenticated" },
              checkedAt: "2026-10-18T00:00:00.000Z",
              models: [
                { slug: "gpt-shown", name: "GPT Shown", isCustom: false, capabilities: null },
              ],
              slashCommands: [],
              skills: [],
            },
          ],
        }),
      ),
    ),
);

it.live(
  "t3_environment_preferences_update keeps built-in models overlapping customModels when activating from stale empty shownModels",
  () =>
    Effect.gen(function* () {
      const acp = ProviderInstanceId.make("acp-overlap");
      const toolkit = yield* EnvironmentToolkit;
      const updated = yield* toolkit
        .handle("t3_environment_preferences_update", { hideNewModelsByDefault: true })
        .pipe(Stream.unwrap, Stream.runCollect);
      expect(updated.at(-1)?.result).toMatchObject({ hideNewModelsByDefault: true });

      const saved = yield* (yield* Settings.ServerSettingsService).getSettings;
      expect(saved.hideNewModelsByDefault).toBe(true);
      expect(new Set(saved.providerModelPreferences?.[acp]?.shownModels)).toEqual(
        new Set(["overlap-starred", "ws-overlap"]),
      );
      expect(saved.providerModelPreferences?.[acp]?.hiddenModels).toEqual(["overlap-hidden"]);
      expect(saved.favorites).toEqual([
        { provider: acp, model: "overlap-starred" },
        { provider: acp, model: "unreported-custom" },
      ]);
    }).pipe(
      Effect.provide(
        layerEnvironment({
          settings: {
            hideNewModelsByDefault: false,
            favorites: [
              { provider: ProviderInstanceId.make("acp-overlap"), model: "overlap-starred" },
              { provider: ProviderInstanceId.make("acp-overlap"), model: "unreported-custom" },
            ],
            providerModelPreferences: {
              [ProviderInstanceId.make("acp-overlap")]: {
                hiddenModels: ["overlap-hidden"],
                shownModels: [],
                modelOrder: [],
              },
            },
            providerInstances: {
              [ProviderInstanceId.make("acp-overlap")]: {
                driver: ProviderDriverKind.make("acpRegistry"),
                config: {
                  customModels: [
                    "overlap-starred",
                    "overlap-hidden",
                    "ws-overlap",
                    "real-custom",
                    "unreported-custom",
                  ],
                },
              },
            },
          },
          providers: [
            {
              instanceId: ProviderInstanceId.make("acp-overlap"),
              driver: ProviderDriverKind.make("acpRegistry"),
              enabled: true,
              installed: true,
              version: null,
              status: "ready",
              auth: { status: "authenticated" },
              checkedAt: "2026-10-18T00:00:00.000Z",
              models: [
                {
                  slug: "overlap-starred",
                  name: "Overlap Starred",
                  isCustom: false,
                  capabilities: null,
                },
                {
                  slug: "overlap-hidden",
                  name: "Overlap Hidden",
                  isCustom: false,
                  capabilities: null,
                },
                { slug: "real-custom", name: "Real Custom", isCustom: true, capabilities: null },
              ],
              workspaceSnapshots: [
                {
                  cwd: "/workspace/acp",
                  checkedAt: "2026-10-18T00:00:00.000Z",
                  models: [
                    { slug: "ws-overlap", name: "WS Overlap", isCustom: false, capabilities: null },
                  ],
                  slashCommands: [],
                  skills: [],
                },
              ],
              slashCommands: [],
              skills: [],
            },
          ],
        }),
      ),
    ),
);
