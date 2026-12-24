import { assert, describe, it } from "@effect/vitest";
import {
  EventId,
  NodeId,
  ProjectId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ServerCommand,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { DEFAULT_SERVER_SETTINGS, type ServerSettings } from "@t3tools/contracts/settings";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettingsService from "../serverSettings.ts";
import * as EventSink from "./EventSink.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { applyUsageLimitsUpdate } from "@t3tools/provider-core/server/usageLimits";
import * as Orchestrator from "./Orchestrator.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import { makeFailoverHandler } from "./UsageLimitFailoverWorker.ts";

const NOW_ISO = "2026-12-09T18:00:00.000Z";
const NOW_MS = Date.parse(NOW_ISO);

const claude1 = ProviderInstanceId.make("claude_1");
const claude2 = ProviderInstanceId.make("claude_2");
const codex1 = ProviderInstanceId.make("codex_1");
const threadId = ThreadId.make("thread:failover");
const limitedRunId = RunId.make("run:limited-1");
const runId = limitedRunId;
const rootNodeId = NodeId.make("node:root-1");
const projectId = ProjectId.make("project:1");

const makeProvider = (
  instanceId: ProviderInstanceId,
  displayName: string,
  driver: "claudeAgent" | "codex" = "claudeAgent",
  overrides: Partial<ServerProvider> = {},
): ServerProvider => ({
  instanceId,
  driver: ProviderDriverKind.make(driver),
  displayName,
  enabled: true,
  installed: true,
  version: null,
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: NOW_ISO,
  models: [],
  slashCommands: [],
  skills: [],
  ...overrides,
});

function makeProjection(overrides?: {
  readonly archivedAt?: DateTime.Utc | null;
  readonly settledOverride?: "settled" | "active" | null;
  readonly failureClass?: "usage_limit" | "provider_error";
  readonly resetAt?: string | null;
  readonly pendingRequest?: boolean;
  readonly hasContinuation?: boolean;
  readonly stopped?: boolean;
  readonly disarmed?: boolean;
  readonly subagent?: boolean;
  readonly heldQueue?: boolean;
  readonly failureMessage?: string;
  readonly failedRunId?: RunId;
  readonly failedOn?: ProviderInstanceId;
}): OrchestrationV2ThreadProjection {
  const now = DateTime.makeUnsafe(NOW_MS);
  const runId = overrides?.failedRunId ?? limitedRunId;
  const runs: Array<OrchestrationV2ThreadProjection["runs"][number]> = [
    {
      id: runId,
      threadId,
      ordinal: 1,
      status: "failed",
      providerInstanceId: overrides?.failedOn ?? claude1,
      providerThreadId: null,
      rootNodeId,
      requestedAt: now,
      startedAt: now,
      completedAt: now,
      checkpointId: null,
      contextHandoffId: null,
    } as unknown as OrchestrationV2ThreadProjection["runs"][number],
  ];
  if (overrides?.hasContinuation) {
    runs.push({
      id: RunId.make("run:continued"),
      threadId,
      ordinal: 2,
      status: "completed",
      providerInstanceId: claude2,
      providerThreadId: null,
      rootNodeId: NodeId.make("node:root-2"),
      requestedAt: now,
      startedAt: now,
      completedAt: now,
      checkpointId: null,
      contextHandoffId: null,
      manualContinuationOfRunId: runId,
    } as unknown as OrchestrationV2ThreadProjection["runs"][number]);
  }
  if (overrides?.heldQueue) {
    runs.push({
      id: RunId.make("run:queued"),
      threadId,
      ordinal: 3,
      status: "queued",
      queueHeld: true,
      providerInstanceId: claude1,
      requestedAt: now,
      startedAt: null,
      completedAt: null,
    } as unknown as OrchestrationV2ThreadProjection["runs"][number]);
  }
  return {
    thread: {
      id: threadId,
      projectId,
      providerInstanceId: claude1,
      archivedAt: overrides?.archivedAt ?? null,
      deletedAt: null,
      settledOverride: overrides?.settledOverride ?? null,
      limitRecovery: overrides?.disarmed
        ? { runId, resetAt: NOW_ISO, autoResume: false, requestId: "command:stop" }
        : null,
      lineage: { relationshipToParent: overrides?.subagent ? "subagent" : null },
      updatedAt: now,
    },
    runs,
    turnItems: [
      {
        id: TurnItemId.make("item:err-1"),
        threadId,
        runId,
        nodeId: rootNodeId,
        ordinal: 1,
        type: "error",
        status: "failed",
        updatedAt: now,
        failure: {
          class: overrides?.failureClass ?? "usage_limit",
          message: overrides?.failureMessage ?? "Usage limit reached.",
          resetAt: overrides?.resetAt ?? null,
        },
      },
      ...(overrides?.stopped
        ? [
            {
              id: TurnItemId.make("item:stop-1"),
              threadId,
              runId,
              nodeId: rootNodeId,
              ordinal: 2,
              type: "run_interrupt_request",
              status: "completed",
              updatedAt: now,
            },
          ]
        : []),
    ],
    runtimeRequests: overrides?.pendingRequest ? [{ status: "pending" }] : [],
  } as unknown as OrchestrationV2ThreadProjection;
}

function makeHarness(input: {
  readonly settings: ServerSettings;
  providers: readonly ServerProvider[];
  projection: OrchestrationV2ThreadProjection;
}) {
  const dispatched: Array<OrchestrationV2ServerCommand> = [];
  const armed: Array<
    Parameters<Orchestrator.OrchestratorV2["Service"]["autoArmLimitRecovery"]>[0]
  > = [];
  const writtenNotices: Array<{ readonly title?: string | null; readonly message: string }> = [];
  let eventCounter = 0;

  const layer = Layer.mergeAll(
    Layer.mock(ServerSettingsService.ServerSettingsService)({
      getSettings: Effect.succeed(input.settings),
      streamChanges: Stream.never,
    }),
    Layer.mock(ProviderRegistry.ProviderRegistry)({
      getProviders: Effect.sync(() => input.providers),
    }),
    Layer.mock(Orchestrator.OrchestratorV2)({
      getThreadProjection: () => Effect.sync(() => input.projection),
      autoArmLimitRecovery: (armInput) =>
        Effect.sync(() => {
          armed.push(armInput);
        }),
      streamDomainEvents: Stream.never,
    }),
    Layer.mock(ThreadManagement.ThreadManagementService)({
      dispatch: (command) =>
        Effect.sync(() => {
          dispatched.push(command);
        }) as never,
    }),
    Layer.mock(EventSink.EventSinkV2)({
      write: (batch) =>
        Effect.sync(() => {
          for (const event of batch.events) {
            if (event.type === "turn-item.updated" && event.payload.type === "system_notice") {
              writtenNotices.push({
                title: event.payload.title,
                message: event.payload.message,
              });
            }
          }
          return { lastSequence: 1 } as never;
        }),
    }),
    Layer.mock(IdAllocator.IdAllocatorV2)({
      allocate: {
        event: () => Effect.sync(() => EventId.make(`evt:${++eventCounter}`)),
      } as never,
      derive: {
        runSignalTurnItem: ({ runId: id, signal }: { runId: string; signal: string }) =>
          TurnItemId.make(`signal:${id}:${signal}`),
      } as never,
    }),
  );

  return { layer, dispatched, armed, writtenNotices };
}

describe("UsageLimitFailoverWorker", () => {
  const baseSettings: ServerSettings = {
    ...DEFAULT_SERVER_SETTINGS,
    providerInstances: {
      ...DEFAULT_SERVER_SETTINGS.providerInstances,
      [claude1]: { driver: ProviderDriverKind.make("claudeAgent"), enabled: true },
      [claude2]: { driver: ProviderDriverKind.make("claudeAgent"), enabled: true },
      [codex1]: { driver: ProviderDriverKind.make("codex"), enabled: true },
    },
    autoResumeLimitedThreads: false,
    usageLimitFailover: {
      enabled: true,
      waitForReset: true,
      pools: [
        {
          name: "claude",
          members: [
            { instanceId: claude1, model: "claude-sonnet-4-6" },
            { instanceId: claude2, model: "claude-sonnet-4-6" },
          ],
        },
        {
          name: "codex",
          members: [{ instanceId: codex1, model: "gpt-5.4" }],
        },
      ],
    },
  };

  it.effect(
    "continues a usage-limited run on the next account, records a 60m cooldown, emits one notice, and stays idempotent",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const harness = makeHarness({
          settings: baseSettings,
          providers: [
            makeProvider(claude1, "Claude One"),
            makeProvider(claude2, "Claude Two"),
            makeProvider(codex1, "Codex One", "codex"),
          ],
          projection: makeProjection({ resetAt: null }),
        });

        const handler = yield* makeFailoverHandler.pipe(Effect.provide(harness.layer));
        yield* handler.handleFailedRun(threadId, runId);
        // Second call for the same run must be a no-op.
        yield* handler.handleFailedRun(threadId, runId);

        assert.equal(harness.dispatched.length, 1);
        const command = harness.dispatched[0]!;
        assert.equal(command.type, "message.dispatch");
        if (command.type !== "message.dispatch") return;
        assert.equal(command.manualContinuationOfRunId, runId);
        assert.deepEqual(command.modelSelection, {
          instanceId: claude2,
          model: "claude-sonnet-4-6",
        });
        assert.equal(command.createdBy, "system");
        assert.equal(command.creationSource, "server");

        assert.deepEqual(handler.spentInstances.get(claude1), {
          until: "2026-12-09T19:00:00.000Z",
          resetAt: null,
          failedAtMs: NOW_MS,
        });
        assert.equal(harness.writtenNotices.length, 1);
        assert.include(harness.writtenNotices[0]!.message, "Claude One");
        assert.include(harness.writtenNotices[0]!.message, "Claude Two");
      }),
  );

  it.effect(
    "arms autoResume for the earliest reset when the pool is spent, even with global autoResume off",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const earliestReset = "2026-12-09T18:30:00.000Z";
        const laterReset = "2026-12-09T20:00:00.000Z";
        const harness = makeHarness({
          settings: baseSettings,
          providers: [
            makeProvider(claude1, "Claude One", "claudeAgent", {
              usageLimits: {
                checkedAt: NOW_ISO,
                windows: [
                  {
                    id: "five_hour",
                    kind: "session",
                    label: "Session",
                    usedPercent: 100,
                    resetsAt: laterReset,
                  },
                ],
              },
            }),
            makeProvider(claude2, "Claude Two", "claudeAgent", {
              usageLimits: {
                checkedAt: NOW_ISO,
                windows: [
                  {
                    id: "five_hour",
                    kind: "session",
                    label: "Session",
                    usedPercent: 100,
                    resetsAt: laterReset,
                  },
                ],
              },
            }),
            makeProvider(codex1, "Codex One", "codex", {
              usageLimits: {
                checkedAt: NOW_ISO,
                windows: [
                  {
                    id: "primary",
                    kind: "session",
                    label: "Session",
                    usedPercent: 100,
                    resetsAt: earliestReset,
                  },
                ],
              },
            }),
          ],
          projection: makeProjection({ resetAt: laterReset }),
        });

        const handler = yield* makeFailoverHandler.pipe(Effect.provide(harness.layer));
        yield* handler.handleFailedRun(threadId, runId);

        assert.equal(harness.dispatched.length, 0);
        assert.equal(harness.armed.length, 1);
        assert.deepEqual(harness.armed[0]!.limitRecovery, {
          runId,
          resetAt: earliestReset,
          autoResume: true,
          snooze: false,
          modelSelection: { instanceId: codex1, model: "gpt-5.4" },
        });
        assert.equal(harness.writtenNotices.length, 1);
        assert.include(harness.writtenNotices[0]!.message, "Codex One");
        assert.include(harness.writtenNotices[0]!.message, earliestReset);
      }),
  );

  it.effect(
    "does nothing for archived, settled, pending-request, already-continued, or non-limit runs",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const cases = [
          makeProjection({ archivedAt: DateTime.makeUnsafe(NOW_MS) }),
          makeProjection({ settledOverride: "settled" }),
          makeProjection({ pendingRequest: true }),
          makeProjection({ hasContinuation: true }),
          makeProjection({ failureClass: "provider_error" }),
          makeProjection({ stopped: true }),
          makeProjection({ disarmed: true }),
          makeProjection({ subagent: true }),
        ];
        for (const projection of cases) {
          const harness = makeHarness({
            settings: baseSettings,
            providers: [makeProvider(claude1, "Claude One"), makeProvider(claude2, "Claude Two")],
            projection,
          });
          const handler = yield* makeFailoverHandler.pipe(Effect.provide(harness.layer));
          yield* handler.handleFailedRun(threadId, runId);
          assert.equal(harness.dispatched.length, 0);
          assert.equal(harness.armed.length, 0);
          assert.equal(harness.writtenNotices.length, 0);
        }
      }),
  );

  const reading = (checkedAtMs: number, ...usedPercents: ReadonlyArray<number>) => ({
    usageLimits: {
      checkedAt: DateTime.formatIso(DateTime.makeUnsafe(checkedAtMs)),
      windows: usedPercents.map((usedPercent, index) => ({
        id: ["five_hour", "seven_day"][index]!,
        kind: (["session", "weekly"] as const)[index]!,
        label: "Window",
        usedPercent,
        resetsAt: "2026-12-10T12:00:00.000Z",
      })),
    },
  });
  const FAILED_AT = NOW_MS - 60 * 60_000;
  const LATER = "2026-12-09T23:00:00.000Z";

  it.effect.each([
    {
      name: "returns once its reset passes",
      mark: { until: NOW_ISO, resetAt: NOW_ISO, failedAtMs: FAILED_AT },
      usage: {},
      back: true,
    },
    {
      name: "returns when a later reading shows headroom",
      mark: { until: LATER, resetAt: LATER, failedAtMs: FAILED_AT },
      usage: reading(FAILED_AT + 1, 3, 40),
      back: true,
    },
    {
      name: "stays out on a reading from before it failed",
      mark: { until: LATER, resetAt: LATER, failedAtMs: FAILED_AT },
      usage: reading(FAILED_AT - 1, 3, 40),
      back: false,
    },
    {
      name: "stays out on an update of one window only",
      mark: { until: LATER, resetAt: LATER, failedAtMs: FAILED_AT },
      usage: {
        usageLimits: applyUsageLimitsUpdate({
          previous: reading(FAILED_AT - 1, 3, 97).usageLimits,
          update: { windows: reading(0, 4).usageLimits.windows },
          checkedAt: DateTime.formatIso(DateTime.makeUnsafe(FAILED_AT + 1)),
        })!,
      },
      back: false,
    },
    {
      name: "stays out while another window is spent",
      mark: { until: LATER, resetAt: LATER, failedAtMs: FAILED_AT },
      usage: reading(FAILED_AT + 1, 3, 100),
      back: false,
    },
    {
      name: "stays out on a spent balance, which windows don't show",
      mark: { until: LATER, resetAt: null },
      usage: reading(FAILED_AT + 1, 3, 40),
      back: false,
    },
  ])("a spent account $name", ({ mark, usage, back }) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const harness = makeHarness({
        settings: baseSettings,
        providers: [
          makeProvider(claude1, "Claude One"),
          makeProvider(claude2, "Claude Two", "claudeAgent", usage),
          makeProvider(codex1, "Codex One", "codex"),
        ],
        projection: makeProjection(),
      });
      const handler = yield* makeFailoverHandler.pipe(Effect.provide(harness.layer));
      handler.spentInstances.set(claude2, mark);
      yield* handler.handleFailedRun(threadId, runId);

      const [command] = harness.dispatched;
      assert.equal(
        command?.type === "message.dispatch" ? command.modelSelection?.instanceId : undefined,
        back ? claude2 : codex1,
      );
      assert.equal(handler.spentInstances.has(claude2), !back);
    }),
  );

  it.effect.each([
    { previous: "a spent balance", failedAtMs: undefined },
    { previous: "a later failure", failedAtMs: NOW_MS + 60_000 },
  ])("another failure doesn't loosen the mark of $previous", ({ failedAtMs }) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS + 2 * 60_000);
      const harness = makeHarness({
        settings: baseSettings,
        providers: [makeProvider(claude1, "Claude One"), makeProvider(claude2, "Claude Two")],
        projection: makeProjection(),
      });
      const handler = yield* makeFailoverHandler.pipe(Effect.provide(harness.layer));
      const mark = {
        until: "2026-12-09T23:00:00.000Z",
        resetAt: null,
        ...(failedAtMs === undefined ? {} : { failedAtMs }),
      };
      handler.spentInstances.set(claude1, mark);
      yield* handler.handleFailedRun(threadId, runId);
      assert.deepEqual(handler.spentInstances.get(claude1), mark);
    }),
  );

  it.effect("keeps a failed account's own mark, whose reset its thread can still wait for", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS + 2 * 60_000);
      const harness = makeHarness({
        settings: baseSettings,
        providers: [makeProvider(claude1, "Claude One", "claudeAgent", reading(NOW_MS + 1, 3))],
        projection: makeProjection(),
      });
      const handler = yield* makeFailoverHandler.pipe(Effect.provide(harness.layer));
      handler.spentInstances.set(claude1, { until: LATER, resetAt: LATER, failedAtMs: NOW_MS });
      yield* handler.handleFailedRun(threadId, runId);
      assert.deepEqual(
        harness.armed.map(({ limitRecovery }) => limitRecovery.resetAt),
        [LATER],
      );
    }),
  );

  it.effect(
    "goes back to the old mark when an account fails again after a reading cleared it",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const input = {
          settings: baseSettings,
          providers: [makeProvider(claude1, "Claude One"), makeProvider(claude2, "Claude Two")],
          projection: makeProjection({ resetAt: LATER }),
        };
        const harness = makeHarness(input);
        const handler = yield* makeFailoverHandler.pipe(Effect.provide(harness.layer));
        const fail = (name: string, failedOn: ProviderInstanceId) => {
          const failedRunId = RunId.make(name);
          input.projection = makeProjection({ failedRunId, failedOn });
          return handler.handleFailedRun(threadId, failedRunId);
        };
        yield* handler.handleFailedRun(threadId, runId);

        yield* TestClock.setTime(NOW_MS + 10 * 60_000);
        input.providers = [
          makeProvider(claude1, "Claude One", "claudeAgent", reading(NOW_MS + 5 * 60_000, 97)),
          makeProvider(claude2, "Claude Two"),
        ];
        yield* fail("run:limited-2", claude2);
        assert.isFalse(handler.spentInstances.has(claude1));

        yield* fail("run:limited-3", claude1);
        assert.deepEqual(handler.spentInstances.get(claude1), { until: LATER, resetAt: LATER });
      }),
  );

  it.effect("leaves the thread failed when every account is spent and none reports a reset", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const settings: ServerSettings = {
        ...baseSettings,
        usageLimitFailover: {
          ...baseSettings.usageLimitFailover,
          pools: [baseSettings.usageLimitFailover.pools[0]!],
        },
      };
      const harness = makeHarness({
        settings,
        providers: [makeProvider(claude1, "Claude One"), makeProvider(claude2, "Claude Two")],
        projection: makeProjection({
          resetAt: null,
          failureMessage: "Credit balance is too low",
        }),
      });
      const handler = yield* makeFailoverHandler.pipe(Effect.provide(harness.layer));
      handler.spentInstances.set(claude2, { until: "2026-12-10T00:00:00.000Z", resetAt: null });
      yield* handler.handleFailedRun(threadId, runId);
      // The sweep calls again; the cooldown must not move and nothing may be armed.
      yield* TestClock.setTime(NOW_MS + 60_000);
      yield* handler.handleFailedRun(threadId, runId);

      assert.equal(harness.dispatched.length, 0);
      assert.equal(harness.armed.length, 0);
      assert.deepEqual(handler.spentInstances.get(claude1), {
        until: "2026-12-10T00:00:00.000Z",
        resetAt: null,
      });
    }),
  );

  it.effect("releases the user's held queue after switching, as Resume does", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const harness = makeHarness({
        settings: baseSettings,
        providers: [makeProvider(claude1, "Claude One"), makeProvider(claude2, "Claude Two")],
        projection: makeProjection({ heldQueue: true }),
      });
      const handler = yield* makeFailoverHandler.pipe(Effect.provide(harness.layer));
      yield* handler.handleFailedRun(threadId, runId);

      assert.deepEqual(
        harness.dispatched.map((command) => command.type),
        ["message.dispatch", "queue.resume"],
      );
    }),
  );
});
