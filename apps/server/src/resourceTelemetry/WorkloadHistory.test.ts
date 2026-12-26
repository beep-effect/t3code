import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  NodeId,
  ProviderThreadId,
  ProviderTurnId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import {
  CALM_HOST_PRESSURE,
  WORKLOAD_WINDOW_MAX_MS,
  type HostPressureAgent,
  type WorkloadTurn,
} from "@t3tools/contracts/resourceTelemetry";
import { EMPTY_TOTALS } from "@t3tools/provider-core/server/usage";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import * as Config from "../config.ts";
import { idleThreadProjection, liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ServerActivation from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as UsageService from "../usage/UsageService.ts";
import * as HostResources from "./HostResources.ts";
import * as WorkloadHistory from "./WorkloadHistory.ts";

const GiB = 1024 ** 3;
const MINUTE = 60_000;
const NOW = WORKLOAD_WINDOW_MAX_MS + 100 * MINUTE;
const minute = (value: number) => NOW + (value - 100) * MINUTE;
const thread = ThreadId.make("thread-1");
const codex = ProviderDriverKind.make("codex");

interface SampleOptions {
  readonly minute: number;
  readonly uptimeMinute?: number | null;
  readonly bootId?: string;
  readonly cpuUtilization?: number;
  readonly availableShare?: number | null;
  readonly swapUsedShare?: number;
  /** Seconds stalled since boot. */
  readonly stalled?: Partial<
    Record<keyof WorkloadHistory.LoadSample["stallMicros"], number | null>
  >;
  readonly slice?: string;
  readonly agentsAvailableShare?: number;
  readonly darwinMemoryLevel?: number;
  readonly machineKills?: number | null;
  readonly agentKills?: number | null;
  readonly killedAgents?: WorkloadHistory.LoadSample["killedAgents"];
  readonly agents?: ReadonlyArray<HostPressureAgent>;
}

function sample(options: SampleOptions): WorkloadHistory.LoadSample {
  const slice = options.slice ?? "slice:1";
  const counter = (source: string, value: number | null | undefined) =>
    value === null ? null : { source, value: value ?? 0 };
  const stalled = (source: string, seconds: number | null | undefined) =>
    counter(source, seconds == null ? seconds : seconds * 1_000_000);
  const uptimeMinute = options.uptimeMinute === undefined ? options.minute : options.uptimeMinute;
  const availableShare = options.availableShare === undefined ? 0.6 : options.availableShare;
  return {
    kind: "sample",
    intervalMs: MINUTE,
    at: minute(options.minute),
    bootId: options.bootId ?? "boot-a",
    uptimeMs: uptimeMinute === null ? null : uptimeMinute * MINUTE,
    cpuUtilization: options.cpuUtilization ?? 0.4,
    availableMemoryBytes: availableShare === null ? null : availableShare * 100 * GiB,
    totalMemoryBytes: 100 * GiB,
    swapTotalBytes: 100 * GiB,
    swapFreeBytes: Math.round((1 - (options.swapUsedShare ?? 0)) * 100) * GiB,
    stallMicros: {
      memory: stalled("host", options.stalled?.memory),
      agentsMemory: stalled(slice, options.stalled?.agentsMemory),
      cpu: stalled("host", options.stalled?.cpu),
      io: stalled(slice, options.stalled?.io),
    },
    agentsAvailableShare: options.agentsAvailableShare ?? 0.5,
    darwinMemoryLevel: options.darwinMemoryLevel ?? null,
    oomKills: {
      machine: counter("host", options.machineKills),
      agents: counter(slice, options.agentKills),
    },
    killedAgents: options.killedAgents ?? [],
    agents: options.agents ?? [],
    otherAgentsMemoryBytes: null,
  };
}

const turn = (overrides: Partial<WorkloadTurn>): WorkloadTurn => ({
  threadId: thread,
  driver: codex,
  model: "model-a",
  startedAt: minute(90),
  completedAt: minute(92),
  status: "completed",
  recovered: false,
  oomKilled: false,
  tokens: { ...EMPTY_TOTALS, outputTokens: 10 },
  usageComplete: true,
  estimatedCostUsd: 1,
  costSource: "modelPriced",
  ...overrides,
});

const summarize = (
  samples: ReadonlyArray<SampleOptions>,
  turns: ReadonlyArray<WorkloadTurn> = [],
  windowMs = WORKLOAD_WINDOW_MAX_MS,
) => WorkloadHistory.summarize({ samples: samples.map(sample), turns }, NOW, windowMs);

const killed = (oomKills: number, scope = "scope-a") => ({
  scope,
  threadId: thread,
  agent: "codex",
  oomKills,
});

describe("summarize", () => {
  it("joins starved minutes into one episode with its kills, agents and turns", () => {
    const agent = (memoryBytes: number): HostPressureAgent => ({
      threadId: thread,
      agent: "codex",
      memoryBytes,
      cpuCores: 1,
    });
    const inside = turn({});
    const outside = turn({ startedAt: minute(80), completedAt: minute(85) });
    const summary = summarize(
      [
        { minute: 89 },
        { minute: 90, availableShare: 0.09, agents: [agent(1 * GiB)] },
        {
          minute: 91,
          availableShare: 0.05,
          stalled: { memory: 30 },
          machineKills: 2,
          agentKills: 1,
          killedAgents: [killed(1)],
          agents: [agent(8 * GiB)],
        },
        {
          minute: 92,
          availableShare: 0.3,
          stalled: { memory: 36 },
          machineKills: 2,
          agentKills: 1,
          killedAgents: [killed(1)],
          agents: [agent(2 * GiB)],
        },
      ],
      [outside, inside],
    );

    expect(summary).toMatchObject({
      recordedMinutes: 3,
      starvedMinutes: 2,
      lowestAvailableMemoryBytes: 5 * GiB,
      oomKills: { machine: 2, agents: 1 },
      kills: [
        {
          startedAt: minute(90),
          endedAt: minute(91),
          spansGap: false,
          agents: [{ threadId: thread, agent: "codex", oomKills: 1 }],
          ownLimit: false,
        },
      ],
      usage: { turns: 2, estimatedCostUsd: 2 },
    });
    expect(summary.episodes).toMatchObject([
      {
        startedAt: minute(90),
        endedAt: minute(92),
        causes: ["memory"],
        worstStall: { memory: 0.5 },
        oomKills: { machine: 2, agents: 1 },
        heaviestAgents: [{ memoryBytes: 8 * GiB }],
        turns: [inside],
      },
    ]);
  });

  it("lists the longest periods and names what ran short in the others too", () => {
    const starved = (at: number, stalled: { memory?: number; io?: number }) => [
      { minute: at, availableShare: 0.05 },
      { minute: at + 1, availableShare: 0.05, stalled },
    ];
    const summary = summarize([
      ...starved(1, { io: 30 }),
      ...starved(3, { memory: 30 }),
      { minute: 5, availableShare: 0.05, stalled: { memory: 60 } },
      ...Array.from({ length: 8 }, (_, index) => starved(7 + index * 2, { memory: 30 })).flat(),
    ]);
    expect(summary).toMatchObject({ starvedCauses: ["io", "memory"], moreEpisodes: 2 });
    expect(summary.episodes).toHaveLength(8);
    expect(summary.episodes.at(-1)).toMatchObject({ startedAt: minute(3), endedAt: minute(5) });
  });

  it("keeps readings and turns from before the clock was set back out of the window", () => {
    const starved = { availableShare: 0.05, stalled: { memory: 30 } };
    expect(
      summarize(
        [
          { minute: 120, uptimeMinute: 0 },
          { minute: 121, uptimeMinute: 1, ...starved },
          { minute: 210, uptimeMinute: 90, ...starved },
          { minute: 98, uptimeMinute: 98, ...starved },
          { minute: 99, uptimeMinute: 99, ...starved },
        ],
        [turn({ startedAt: minute(119), completedAt: minute(121) }), turn({})],
        10 * MINUTE,
      ),
    ).toMatchObject({
      recordedSince: minute(90),
      recordedMinutes: 1,
      starvedMinutes: 0,
      usage: { turns: 1 },
    });
  });

  it("reports a gap's kills once, without agents, turns or starved minutes", () => {
    const summary = summarize(
      [
        { minute: 60 },
        {
          minute: 90,
          availableShare: 0.05,
          stalled: { memory: 900 },
          machineKills: 1,
          killedAgents: [killed(1)],
        },
        { minute: 91, stalled: { memory: 900 }, machineKills: 1, killedAgents: [killed(1)] },
      ],
      [turn({ startedAt: minute(61), completedAt: minute(80) })],
    );
    expect(summary).toMatchObject({
      recordedMinutes: 1,
      starvedMinutes: 0,
      oomKills: { machine: 1 },
      kills: [{ spansGap: true, agents: [] }],
      episodes: [{ spansGap: true, worstStall: { memory: 0.5 }, turns: [], heaviestAgents: [] }],
    });
    expect(summarize([{ minute: 60 }, { minute: 90, machineKills: 1 }])).toMatchObject({
      kills: [{ spansGap: true }],
      episodes: [],
    });
  });

  it.each<[string, SampleOptions, SampleOptions, number | null, number | null]>([
    [
      "after a reboot",
      { minute: 90, uptimeMinute: 90, bootId: "boot-b", agentKills: 1 },
      { minute: 91, uptimeMinute: 1, agentKills: 3 },
      null,
      null,
    ],
    [
      "from a recreated slice",
      { minute: 90, slice: "slice:1", agentKills: 1, stalled: { agentsMemory: 1 } },
      { minute: 91, slice: "slice:2", agentKills: 3, stalled: { agentsMemory: 31 } },
      0,
      null,
    ],
    [
      "that restarted",
      { minute: 90, machineKills: 5, agentKills: 5 },
      { minute: 91, machineKills: 1, agentKills: 2 },
      1,
      2,
    ],
  ])("compares counters %s", (_, from, to, machine, agents) => {
    expect(summarize([from, to]).oomKills).toEqual({ machine, agents });
  });

  it.each<[string, SampleOptions, ReadonlyArray<string>]>([
    [
      "memory with half the swap in use",
      { minute: 91, availableShare: 0.12, swapUsedShare: 0.83, stalled: { memory: 6 } },
      ["memory"],
    ],
    ["stalls with memory free", { minute: 91, stalled: { memory: 30, agentsMemory: 30 } }, []],
    [
      "agents at their limit",
      { minute: 91, agentsAvailableShare: 0.02, stalled: { agentsMemory: 12 } },
      ["agentsMemory"],
    ],
    ["busy CPUs", { minute: 91, cpuUtilization: 0.95, stalled: { cpu: 36 } }, ["cpu"]],
    ["waits with idle CPUs", { minute: 91, cpuUtilization: 0.5, stalled: { cpu: 60 } }, []],
    ["storage", { minute: 91, stalled: { io: 18 } }, ["io"]],
  ])("judges %s", (_, to, causes) => {
    const summary = summarize([{ minute: 90 }, to]);
    expect(summary.episodes.flatMap((episode) => episode.causes)).toEqual(causes);
    expect(summary.starvedMinutes).toBe(causes.length);
  });

  it("tells an agent at its own limit from a starved machine", () => {
    const summary = summarize([
      { minute: 90 },
      { minute: 91, machineKills: 1, agentKills: 1, killedAgents: [killed(1)] },
    ]);
    expect(summary).toMatchObject({
      starvedMinutes: 0,
      episodes: [],
      kills: [{ ownLimit: true, oomKills: { machine: 1, agents: 1 } }],
    });
  });

  it("keeps what was not measured apart from zero", () => {
    const unmeasured = {
      availableShare: null,
      stalled: { memory: null, agentsMemory: null, cpu: null, io: null },
      machineKills: null,
      agentKills: null,
    };
    expect(
      summarize([
        { minute: 90, ...unmeasured },
        { minute: 91, ...unmeasured },
      ]),
    ).toMatchObject({
      recordedMinutes: 1,
      starvedMinutes: null,
      lowestAvailableMemoryBytes: null,
      measures: { memory: false, cpu: false, io: false, oomKills: false },
      oomKills: { machine: null, agents: null },
      episodes: [],
    });
  });

  it("leaves local commands out of usage and counts missing tokens and prices", () => {
    const unreported = turn({ tokens: null, usageComplete: false, estimatedCostUsd: 0 });
    expect(
      summarize(
        [],
        [
          turn({ tokens: null }),
          { ...unreported, status: "failed", oomKilled: true },
          turn({ model: "model-b", costSource: "unpriced", estimatedCostUsd: 0 }),
        ],
      ).usage,
    ).toMatchObject({
      turns: 2,
      outcomes: { completed: 1, failed: 1, oomKilled: 1 },
      tokens: { outputTokens: 10 },
      incompleteTurns: 1,
      unpricedTurns: 1,
      topModels: [
        { model: "model-b", tokens: { outputTokens: 10 } },
        { model: "model-a", tokens: null },
      ],
    });
    expect(summarize([], [unreported]).usage.tokens).toBeNull();
  });
});

const reading = (at: number): WorkloadHistory.LoadReading => {
  const { kind: _, intervalMs: __, ...fields } = sample({ minute: (at - NOW) / MINUTE + 100 });
  return fields;
};

const layerHistory = WorkloadHistory.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      Layer.succeed(HostResources.HostResources, {
        read: Effect.die("unused"),
        readPressure: Effect.succeed(CALM_HOST_PRESSURE),
        pressure: Stream.empty,
        readLoad: Effect.map(Clock.currentTimeMillis, reading),
      }),
      Layer.succeed(UsageService.UsageService, {
        readSummary: () => Effect.die("unused"),
        refreshRates: Effect.succeed({
          status: "cached" as const,
          source: "test",
          fetchedAt: null,
          knownModels: 1,
        }),
        readRates: Effect.succeed(null),
        priceRecords: (records) =>
          Effect.succeed(records.map(() => ({ costUsd: 0.5, costSource: "modelPriced" }))),
      }),
      ServerSettings.layerTest(),
    ),
  ),
);

const layerFiles = Config.layerTest(process.cwd(), { prefix: "workload-history-" }).pipe(
  Layer.provideMerge(NodeServices.layer),
);

const turnRecord = (id: string, completedAt: number): WorkloadHistory.TurnRecord => ({
  kind: "turn",
  id,
  sequence: 7,
  threadId: thread,
  driver: codex,
  model: "model-a",
  speed: "standard",
  startedAt: completedAt - MINUTE,
  completedAt,
  status: "completed",
  recovered: false,
  oomKilled: false,
  tokens: { ...EMPTY_TOTALS, outputTokens: 10 },
  usageComplete: true,
});

describe("WorkloadHistory.layer", () => {
  it.effect("reloads a day of history after a crash cut its last line short", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { stateDir } = yield* Config.ServerConfig;
      const file = path.join(stateDir, "workload-history.ndjson");
      yield* TestClock.setTime(NOW);
      yield* Effect.gen(function* () {
        const history = yield* WorkloadHistory.WorkloadHistory;
        yield* history.recordTurn(turnRecord("old", NOW - WORKLOAD_WINDOW_MAX_MS));
        yield* history.recordTurn(turnRecord("recent", NOW));
        yield* history.markOomKilled("recent");
        yield* TestClock.adjust("1 minute");
      }).pipe(Effect.provide(layerHistory, { local: true }));
      yield* fs.writeFileString(file, '{"kind":"sample","at":', { flag: "a" });

      const restart = (turnId: string) =>
        Effect.gen(function* () {
          const history = yield* WorkloadHistory.WorkloadHistory;
          const summary = yield* history.read({ windowMs: WORKLOAD_WINDOW_MAX_MS });
          yield* history.recordTurn(turnRecord(turnId, NOW));
          return summary;
        }).pipe(Effect.provide(layerHistory, { local: true }));
      expect(yield* restart("after-restart")).toMatchObject({
        recordedSince: NOW,
        recordedMinutes: 1,
        usage: { turns: 1, outcomes: { oomKilled: 1 }, estimatedCostUsd: 0.5 },
      });
      expect(yield* restart("last")).toMatchObject({ recordedMinutes: 1, usage: { turns: 2 } });
    }).pipe(Effect.provide(layerFiles)),
  );

  it.effect("records in memory when it cannot open its log", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { stateDir } = yield* Config.ServerConfig;
      yield* fs.remove(stateDir, { recursive: true, force: true });
      yield* fs.writeFileString(stateDir, "");
      yield* TestClock.setTime(NOW);
      const summary = yield* Effect.gen(function* () {
        const history = yield* WorkloadHistory.WorkloadHistory;
        yield* history.recordTurn(turnRecord("recent", NOW));
        return yield* history.read({ windowMs: WORKLOAD_WINDOW_MAX_MS });
      }).pipe(Effect.provide(layerHistory));
      expect(summary.usage.turns).toBe(1);
    }).pipe(Effect.provide(layerFiles)),
  );
});

describe("WorkloadHistory.layerTurnRecorder", () => {
  it.effect.each([
    ["the last recorded turn", true],
    ["the server's start, with no turn in the log", false],
  ])("records turns ended after %s and marks a later out-of-memory error", ([_, hasRecorded]) =>
    Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const at = DateTime.makeUnsafe(NOW);
      const base = { threadId: thread, occurredAt: at };
      const providerThreadId = ProviderThreadId.make("provider-thread-1");
      const providerTurnId = ProviderTurnId.make("turn-1");
      const { thread: idleThread } = idleThreadProjection(liveThreadShell(thread));
      const turnEvent = (status: "running" | "cancelled"): OrchestrationV2DomainEvent => ({
        ...base,
        id: EventId.make(`turn:${status}`),
        type: "provider-turn.updated",
        payload: {
          id: providerTurnId,
          providerThreadId,
          nodeId: NodeId.make("node-1"),
          runAttemptId: null,
          nativeTurnRef: null,
          ordinal: 1,
          status,
          startedAt: at,
          completedAt: status === "running" ? null : at,
          model: "model-a",
          turnTokenUsage: {
            usageScope: "main_agent",
            hasSubagents: false,
            usageStatus: "complete",
            inputTokens: 100,
            cachedInputTokens: 70,
            cacheCreationTokens: 20,
            outputTokens: 5,
          },
        },
      });
      yield* eventSink.write({
        events: [
          {
            ...base,
            id: EventId.make("thread"),
            type: "thread.created",
            payload: {
              ...idleThread,
              modelSelection: {
                ...idleThread.modelSelection,
                options: [{ id: "fastMode", value: true }],
              },
            },
          },
          {
            ...base,
            id: EventId.make("provider-thread"),
            type: "provider-thread.updated",
            payload: {
              id: providerThreadId,
              driver: codex,
              providerInstanceId: idleThread.providerInstanceId,
              providerSessionId: null,
              appThreadId: thread,
              ownerNodeId: null,
              nativeThreadRef: null,
              nativeConversationHeadRef: null,
              status: "idle",
              firstRunOrdinal: null,
              lastRunOrdinal: null,
              handoffIds: [],
              forkedFrom: null,
              createdAt: at,
              updatedAt: at,
            },
          },
        ],
      });
      const recordedBefore = yield* eventSink.latestSequence();
      const endTurn = eventSink.write({
        commandId: CommandId.make("command:runtime-reconcile:startup"),
        events: [turnEvent("running"), turnEvent("cancelled")],
      });
      if (hasRecorded) yield* endTurn;

      const recorded: Array<WorkloadHistory.TurnRecord> = [];
      const ended = yield* Deferred.make<void>();
      const marked = yield* Deferred.make<string>();
      const layerRecorded = Layer.succeed(WorkloadHistory.WorkloadHistory, {
        read: () => Effect.die("unused"),
        lastTurnSequence: Effect.succeed(hasRecorded ? recordedBefore : null),
        recordTurn: (turn) => {
          recorded.push(turn);
          return Effect.asVoid(Deferred.succeed(ended, undefined));
        },
        markOomKilled: (turnId) => Effect.asVoid(Deferred.succeed(marked, turnId)),
      });
      const activation = yield* Deferred.make<void>();
      yield* Effect.gen(function* () {
        if (!hasRecorded) yield* endTurn;
        yield* Deferred.succeed(activation, undefined);
        yield* Deferred.await(ended);
        yield* eventSink.write({
          events: [
            {
              ...base,
              id: EventId.make("error"),
              type: "turn-item.updated",
              payload: {
                id: TurnItemId.make("item-1"),
                threadId: thread,
                runId: null,
                nodeId: null,
                providerThreadId,
                providerTurnId,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 1,
                status: "failed",
                title: null,
                startedAt: null,
                completedAt: at,
                updatedAt: at,
                type: "error",
                failure: {
                  class: "provider_error",
                  message: "Killed: out of memory.",
                  code: "oom_kill",
                  retryable: null,
                },
              },
            },
          ],
        });
        expect(yield* Deferred.await(marked)).toBe(providerTurnId);
      }).pipe(
        Effect.provide(
          WorkloadHistory.layerTurnRecorder.pipe(
            Layer.provide(layerRecorded),
            Layer.provide(
              Layer.succeed(ServerActivation.ServerActivation, Deferred.await(activation)),
            ),
          ),
        ),
      );
      expect(recorded).toMatchObject([
        {
          id: providerTurnId,
          driver: codex,
          model: "model-a",
          status: "cancelled",
          speed: "fast",
          recovered: true,
          oomKilled: false,
          tokens: {
            uncachedInputTokens: 10,
            cachedInputTokens: 70,
            cacheCreationTokens: 20,
            outputTokens: 5,
          },
          usageComplete: true,
        },
      ]);
    }).pipe(Effect.provide(McpToolkitSupport.makeMcpTestBaseLayer({ name: "turn-recorder" }))),
  );
});
