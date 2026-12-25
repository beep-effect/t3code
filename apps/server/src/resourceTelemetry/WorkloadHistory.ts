import { NonNegativeInt, ThreadId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { OrchestrationV2StoredEvent } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { TurnTokenUsage } from "@t3tools/contracts/providerRuntime";
import {
  HostPressureAgent,
  WORKLOAD_WINDOW_MAX_MS,
  type WorkloadCause,
  type WorkloadEpisode,
  type WorkloadKill,
  type WorkloadModelUsage,
  type WorkloadStall,
  type WorkloadSummary,
  type WorkloadSummaryInput,
  type WorkloadTurn,
  WorkloadTurnStatus,
  type WorkloadUsage,
} from "@t3tools/contracts/resourceTelemetry";
import { UsageTokenTotals } from "@t3tools/contracts/usage";
import { EMPTY_TOTALS, totalTokens } from "@t3tools/provider-core/server/usage";
import { resolveServerBackgroundActivitySettings } from "@t3tools/shared/backgroundActivitySettings";
import { makeAsyncRotatingFileSink } from "@t3tools/shared/logging";
import {
  getModelSelectionBooleanOptionValue,
  getModelSelectionStringOptionValue,
} from "@t3tools/shared/model";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import { toRotatedTracePaths } from "../diagnostics/TraceDiagnostics.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as UsageService from "../usage/UsageService.ts";
import * as HostResources from "./HostResources.ts";

const LOG_FILE = "workload-history.ndjson";
// A day of readings with five agents is about 2.5 MB, so the newest full file alone covers it.
const LOG_MAX_BYTES = 4 * 1024 * 1024;
const LOG_MAX_FILES = 2;
const SAMPLE_INTERVAL_MS = 60_000;
const BATTERY_SAVER_SAMPLE_INTERVAL_MS = 300_000;
const TURN_STREAM_RETRY_DELAY = "1 minute";
/** More missed readings than this are a gap: nothing is known about the time in between. */
const GAP_INTERVALS = 3;
const SHORT_MEMORY_SHARE = 0.1;
// Agents read the whole report from the CLI, so a bad day must stay a few thousand tokens.
const MAX_KILLS = 10;
const MAX_EPISODES = 8;
const MAX_EPISODE_TURNS = 5;
const MAX_EPISODE_AGENTS = 5;
const MAX_MODELS = 5;

/** A counter that only grows, until its source is recreated. */
export const LoadCounter = Schema.Struct({
  /** `host`, or the cgroup directory and its inode: a new cgroup may reuse the path. */
  source: Schema.String,
  value: NonNegativeInt,
});
export type LoadCounter = typeof LoadCounter.Type;

const LoadReadingFields = {
  at: NonNegativeInt,
  bootId: Schema.NullOr(Schema.String),
  /** Counts time asleep too. */
  uptimeMs: Schema.NullOr(NonNegativeInt),
  /** Average since the previous reading; null on the first. */
  cpuUtilization: Schema.NullOr(Schema.Number),
  availableMemoryBytes: Schema.NullOr(NonNegativeInt),
  totalMemoryBytes: NonNegativeInt,
  swapFreeBytes: Schema.NullOr(NonNegativeInt),
  swapTotalBytes: Schema.NullOr(NonNegativeInt),
  /** Total stalled microseconds: `full`, except `some` for cpu. */
  stallMicros: Schema.Struct({
    memory: Schema.NullOr(LoadCounter),
    agentsMemory: Schema.NullOr(LoadCounter),
    cpu: Schema.NullOr(LoadCounter),
    io: Schema.NullOr(LoadCounter),
  }),
  /** Room under the tightest memory limit on this server's agents. */
  agentsAvailableShare: Schema.NullOr(Schema.Number),
  /** macOS memory pressure: 1 normal, 2 warning, 4 critical. */
  darwinMemoryLevel: Schema.NullOr(Schema.Number),
  oomKills: Schema.Struct({
    machine: Schema.NullOr(LoadCounter),
    agents: Schema.NullOr(LoadCounter),
  }),
  /** Agents with any kill, live or exited since the previous reading. Absent means none. */
  killedAgents: Schema.Array(
    Schema.Struct({
      scope: Schema.String,
      threadId: Schema.NullOr(ThreadId),
      agent: TrimmedNonEmptyString,
      oomKills: NonNegativeInt,
    }),
  ),
  /** The largest by memory. */
  agents: Schema.Array(HostPressureAgent),
  /** Memory of work agents started, beyond `agents`. */
  otherAgentsMemoryBytes: Schema.NullOr(NonNegativeInt),
};
const LoadReading = Schema.Struct(LoadReadingFields);
export type LoadReading = typeof LoadReading.Type;

export const LoadSample = Schema.Struct({
  kind: Schema.Literal("sample"),
  /** The interval in force, so a slower one is not read as a gap. */
  intervalMs: NonNegativeInt,
  ...LoadReadingFields,
});
export type LoadSample = typeof LoadSample.Type;

export const TurnRecord = Schema.Struct({
  kind: Schema.Literal("turn"),
  id: Schema.String,
  /** The stored event it came from, where the next run resumes. */
  sequence: NonNegativeInt,
  threadId: ThreadId,
  driver: ProviderDriverKind,
  model: Schema.NullOr(TrimmedNonEmptyString),
  speed: Schema.Literals(["standard", "fast", "ultrafast"]),
  startedAt: NonNegativeInt,
  completedAt: NonNegativeInt,
  status: WorkloadTurnStatus,
  recovered: Schema.Boolean,
  oomKilled: Schema.Boolean,
  tokens: Schema.NullOr(UsageTokenTotals),
  usageComplete: Schema.Boolean,
});
export type TurnRecord = typeof TurnRecord.Type;

const LogLine = Schema.fromJsonString(Schema.Union([LoadSample, TurnRecord]));
const decodeLogLine = Schema.decodeUnknownOption(LogLine);
const encodeLogLine = Schema.encodeSync(LogLine);

/**
 * A day of machine load and finished turns, kept in memory and in a log that survives restarts.
 * It samples whether or not a client is connected.
 */
export class WorkloadHistory extends Context.Service<
  WorkloadHistory,
  {
    readonly read: (input: WorkloadSummaryInput) => Effect.Effect<WorkloadSummary>;
    /** Records an ended turn once; later updates of it only add what was missing. */
    readonly recordTurn: (turn: TurnRecord) => Effect.Effect<void>;
    /** Ignored for a turn that was not recorded. */
    readonly markOomKilled: (turnId: string) => Effect.Effect<void>;
    /** The newest stored event among recorded turns; null when the log had none. */
    readonly lastTurnSequence: Effect.Effect<number | null>;
  }
>()("t3/resourceTelemetry/WorkloadHistory") {}

/** What happened between two readings. */
interface Interval {
  readonly from: LoadSample;
  readonly to: LoadSample;
  readonly startedAt: number;
  readonly endedAt: number;
  readonly gap: boolean;
  readonly stall: WorkloadStall;
  readonly judged: { readonly memory: boolean; readonly cpu: boolean; readonly io: boolean };
  readonly causes: ReadonlyArray<WorkloadCause>;
  readonly kill: Omit<WorkloadKill, "startedAt" | "endedAt">;
}

function rise(before: LoadCounter | null, after: LoadCounter | null): number | null {
  if (before === null || after === null || before.source !== after.source) return null;
  return after.value >= before.value ? after.value - before.value : after.value;
}

const hasRoom = (sample: LoadSample) =>
  sample.availableMemoryBytes !== null &&
  sample.availableMemoryBytes >= sample.totalMemoryBytes * SHORT_MEMORY_SHARE;
const agentsHaveRoom = (sample: LoadSample) =>
  sample.agentsAvailableShare !== null && sample.agentsAvailableShare >= SHORT_MEMORY_SHARE;

function swapUsedBytes(sample: LoadSample): number | null {
  return sample.swapTotalBytes === null || sample.swapFreeBytes === null
    ? null
    : Math.max(0, sample.swapTotalBytes - sample.swapFreeBytes);
}

/** Null when the two readings cannot be compared. */
function intervalBetween(from: LoadSample, to: LoadSample): Interval | null {
  const sameBoot = from.bootId === to.bootId;
  // The wall clock can be set, so it only serves across a boot or where uptime is unreadable.
  const elapsedMs =
    sameBoot && from.uptimeMs !== null && to.uptimeMs !== null
      ? to.uptimeMs - from.uptimeMs
      : to.at - from.at;
  if (elapsedMs <= 0) return null;
  const gap = !sameBoot || elapsedMs > GAP_INTERVALS * Math.max(from.intervalMs, to.intervalMs);
  const stalledShare = (kind: keyof LoadSample["stallMicros"]) => {
    const stalled = sameBoot ? rise(from.stallMicros[kind], to.stallMicros[kind]) : null;
    return stalled === null ? null : Math.min(1, stalled / (elapsedMs * 1000));
  };
  const stall: WorkloadStall = {
    memory: stalledShare("memory"),
    agentsMemory: stalledShare("agentsMemory"),
    cpu: stalledShare("cpu"),
    io: stalledShare("io"),
  };

  // The severe levels of `nextPressureLevels`, over the whole interval instead of a minute's average.
  const lower =
    from.availableMemoryBytes !== null &&
    to.availableMemoryBytes !== null &&
    from.availableMemoryBytes < to.availableMemoryBytes
      ? from
      : to;
  const availableShare =
    from.availableMemoryBytes === null || lower.availableMemoryBytes === null
      ? null
      : lower.availableMemoryBytes / lower.totalMemoryBytes;
  const swapUsed = swapUsedBytes(lower);
  const swapHalfUsed =
    swapUsed !== null && swapUsed > 0 && swapUsed >= (lower.swapTotalBytes ?? 0) / 2;
  const memory =
    stall.memory !== null && availableShare !== null
      ? stall.memory >= 0.1 &&
        (availableShare < SHORT_MEMORY_SHARE || (availableShare < 0.25 && swapHalfUsed))
      : from.darwinMemoryLevel !== null && to.darwinMemoryLevel !== null
        ? from.darwinMemoryLevel >= 4 && to.darwinMemoryLevel >= 4
        : null;
  // Agents also stall on cache reclaim with room under every limit; see `stalledWithRoom`.
  const room = hasRoom(from) && hasRoom(to) && agentsHaveRoom(from) && agentsHaveRoom(to);
  const agentsMemory = stall.agentsMemory !== null && stall.agentsMemory >= 0.2 && !room;
  const cpu =
    stall.cpu === null || to.cpuUtilization === null
      ? null
      : stall.cpu >= 0.6 && to.cpuUtilization > 0.9;
  const io = stall.io === null ? null : stall.io >= 0.3;

  const agents = sameBoot
    ? to.killedAgents.flatMap(({ scope, threadId, agent, oomKills }) => {
        const before = from.killedAgents.find((entry) => entry.scope === scope)?.oomKills ?? 0;
        const killed = oomKills >= before ? oomKills - before : oomKills;
        return killed > 0 ? [{ threadId, agent, oomKills: killed }] : [];
      })
    : [];
  const agentKills = agents.reduce((sum, agent) => sum + agent.oomKills, 0);
  const oomKills = {
    machine: sameBoot ? rise(from.oomKills.machine, to.oomKills.machine) : null,
    // The slice comes and goes with its agents, which then still tell for themselves.
    agents:
      (sameBoot ? rise(from.oomKills.agents, to.oomKills.agents) : null) ??
      (agentKills > 0 ? agentKills : null),
  };
  return {
    from,
    to,
    startedAt: Math.max(0, to.at - elapsedMs),
    endedAt: to.at,
    gap,
    stall,
    judged: { memory: memory !== null, cpu: cpu !== null, io: io !== null },
    causes: [
      ...(memory ? (["memory"] as const) : []),
      ...(agentsMemory ? (["agentsMemory"] as const) : []),
      ...(cpu ? (["cpu"] as const) : []),
      ...(io ? (["io"] as const) : []),
    ],
    kill: {
      spansGap: gap,
      oomKills,
      agents: gap ? [] : agents,
      ownLimit:
        !gap &&
        agents.length === 1 &&
        (oomKills.machine === null || oomKills.machine === agentKills) &&
        room &&
        !memory &&
        !agentsMemory,
    },
  };
}

const wasKilled = ({ oomKills }: Pick<WorkloadKill, "oomKills">) =>
  (oomKills.machine ?? 0) > 0 || (oomKills.agents ?? 0) > 0;

function extreme(
  pick: (...values: ReadonlyArray<number>) => number,
  values: ReadonlyArray<number | null>,
): number | null {
  const known = values.filter((value) => value !== null);
  return known.length === 0 ? null : pick(...known);
}

function total(values: ReadonlyArray<number | null>): number | null {
  const known = values.filter((value) => value !== null);
  return known.length === 0 ? null : known.reduce((sum, value) => sum + value, 0);
}

const totalOomKills = (intervals: ReadonlyArray<Interval>) => ({
  machine: total(intervals.map((interval) => interval.kill.oomKills.machine)),
  agents: total(intervals.map((interval) => interval.kill.oomKills.agents)),
});

const samplesOf = (intervals: ReadonlyArray<Interval>) => [
  ...new Set(intervals.flatMap(({ from, to }) => [from, to])),
];

/** Each agent at its peak. One thread can run several processes of one agent. */
function heaviestAgents(samples: ReadonlyArray<LoadSample>): ReadonlyArray<HostPressureAgent> {
  const peaks = new Map<string, HostPressureAgent>();
  for (const sample of samples) {
    const usage = new Map<string, HostPressureAgent>();
    for (const agent of sample.agents) {
      const key = `${agent.threadId}:${agent.agent}`;
      const other = usage.get(key);
      usage.set(key, {
        ...agent,
        memoryBytes: agent.memoryBytes + (other?.memoryBytes ?? 0),
        cpuCores: total([agent.cpuCores, other?.cpuCores ?? null]),
      });
    }
    for (const [key, agent] of usage) {
      const peak = peaks.get(key);
      peaks.set(key, {
        ...agent,
        memoryBytes: Math.max(agent.memoryBytes, peak?.memoryBytes ?? 0),
        cpuCores: extreme(Math.max, [agent.cpuCores, peak?.cpuCores ?? null]),
      });
    }
  }
  return [...peaks.values()]
    .toSorted((left, right) => right.memoryBytes - left.memoryBytes)
    .slice(0, MAX_EPISODE_AGENTS);
}

function toEpisode(
  intervals: ReadonlyArray<Interval>,
  turns: ReadonlyArray<WorkloadTurn>,
  windowStartedAt: number,
): WorkloadEpisode {
  const spansGap = intervals.some((interval) => interval.gap);
  const startedAt = Math.max(windowStartedAt, intervals[0]!.startedAt);
  const endedAt = intervals.at(-1)!.endedAt;
  const samples = samplesOf(intervals);
  const worst = (kind: keyof WorkloadStall) =>
    extreme(
      Math.max,
      intervals.map((interval) => interval.stall[kind]),
    );
  const overlap = (turn: WorkloadTurn) =>
    Math.min(endedAt, turn.completedAt) - Math.max(startedAt, turn.startedAt);
  const running = spansGap
    ? []
    : turns
        .filter((turn) => overlap(turn) > 0)
        .toSorted(
          (left, right) =>
            Number(right.oomKilled) - Number(left.oomKilled) || overlap(right) - overlap(left),
        );
  return {
    startedAt,
    endedAt,
    spansGap,
    causes: [...new Set(intervals.flatMap((interval) => interval.causes))],
    worstStall: {
      memory: worst("memory"),
      agentsMemory: worst("agentsMemory"),
      cpu: worst("cpu"),
      io: worst("io"),
    },
    lowestAvailableMemoryBytes: extreme(
      Math.min,
      samples.map((sample) => sample.availableMemoryBytes),
    ),
    highestSwapUsedBytes: extreme(Math.max, samples.map(swapUsedBytes)),
    oomKills: totalOomKills(intervals),
    heaviestAgents: spansGap ? [] : heaviestAgents(samples),
    otherAgentsMemoryBytes: spansGap
      ? null
      : extreme(
          Math.max,
          samples.map((sample) => sample.otherAgentsMemoryBytes),
        ),
    turns: running.slice(0, MAX_EPISODE_TURNS),
    moreTurns: Math.max(0, running.length - MAX_EPISODE_TURNS),
  };
}

function addTokens(
  left: UsageTokenTotals | null,
  right: UsageTokenTotals | null,
): UsageTokenTotals | null {
  if (left === null || right === null) return left ?? right;
  return {
    uncachedInputTokens: left.uncachedInputTokens + right.uncachedInputTokens,
    cachedInputTokens: left.cachedInputTokens + right.cachedInputTokens,
    cacheCreationTokens: left.cacheCreationTokens + right.cacheCreationTokens,
    outputTokens: left.outputTokens + right.outputTokens,
    reasoningTokens: left.reasoningTokens + right.reasoningTokens,
  };
}

function summarizeUsage(ended: ReadonlyArray<WorkloadTurn>): WorkloadUsage {
  // Complete without tokens means a local command, which did no model work.
  const turns = ended.filter((turn) => turn.tokens !== null || !turn.usageComplete);
  const count = (matches: (turn: WorkloadTurn) => boolean) => turns.filter(matches).length;
  const unpriced = (turn: WorkloadTurn) => turn.tokens !== null && turn.costSource === "unpriced";
  const models = new Map<string, WorkloadModelUsage>();
  for (const turn of turns) {
    const key = `${turn.driver}:${turn.model}`;
    const usage = models.get(key);
    models.set(key, {
      driver: turn.driver,
      model: turn.model,
      turns: (usage?.turns ?? 0) + 1,
      tokens: addTokens(usage?.tokens ?? null, turn.tokens),
      estimatedCostUsd: (usage?.estimatedCostUsd ?? 0) + turn.estimatedCostUsd,
      unpricedTurns: (usage?.unpricedTurns ?? 0) + (unpriced(turn) ? 1 : 0),
    });
  }
  return {
    turns: turns.length,
    outcomes: {
      completed: count((turn) => turn.status === "completed"),
      interrupted: count((turn) => turn.status === "interrupted"),
      failed: count((turn) => turn.status === "failed"),
      cancelled: count((turn) => turn.status === "cancelled"),
      oomKilled: count((turn) => turn.oomKilled),
    },
    tokens: turns.reduce<UsageTokenTotals | null>((sum, turn) => addTokens(sum, turn.tokens), null),
    estimatedCostUsd: turns.reduce((sum, turn) => sum + turn.estimatedCostUsd, 0),
    unpricedTurns: count(unpriced),
    incompleteTurns: count((turn) => !turn.usageComplete),
    topModels: [...models.values()]
      .toSorted(
        (left, right) =>
          right.estimatedCostUsd - left.estimatedCostUsd ||
          totalTokens(right.tokens ?? EMPTY_TOTALS) - totalTokens(left.tokens ?? EMPTY_TOTALS),
      )
      .slice(0, MAX_MODELS),
  };
}

/**
 * Dates readings back from the newest by uptime, so that a wall clock that was set does not move
 * them to another time, such as the future. Without a comparable uptime they keep their order.
 */
function redated(samples: ReadonlyArray<LoadSample>, now: number): ReadonlyArray<LoadSample> {
  const dated: Array<LoadSample> = [];
  let next: LoadSample | undefined;
  for (const sample of samples.toReversed()) {
    const elapsedMs =
      next?.bootId === sample.bootId && next.uptimeMs !== null && sample.uptimeMs !== null
        ? next.uptimeMs - sample.uptimeMs
        : -1;
    next = {
      ...sample,
      at:
        next !== undefined && elapsedMs >= 0
          ? Math.max(0, next.at - elapsedMs)
          : Math.min(sample.at, next?.at ?? now),
    };
    dated.push(next);
  }
  return dated.toReversed();
}

export function summarize(
  records: {
    /** In the order they were taken; the wall clock may have been set back. */
    readonly samples: ReadonlyArray<LoadSample>;
    readonly turns: ReadonlyArray<WorkloadTurn>;
  },
  now: number,
  windowMs: number,
): WorkloadSummary {
  const windowStartedAt = Math.max(0, now - windowMs);
  const readings = redated(records.samples, now);
  const samples = readings.filter((sample) => sample.at >= windowStartedAt);
  // A turn that ended before the clock was set back has a date to come.
  const turns = records.turns.filter((turn) => turn.completedAt <= now);
  const intervals = readings.flatMap((to, index) => {
    const from = readings[index - 1];
    if (from === undefined || to.at <= windowStartedAt) return [];
    return intervalBetween(from, to) ?? [];
  });
  const recorded = intervals.filter((interval) => !interval.gap);
  const duration = (interval: Interval) =>
    interval.endedAt - Math.max(windowStartedAt, interval.startedAt);
  const minutes = (of: ReadonlyArray<Interval>) => {
    const milliseconds = of.reduce((sum, interval) => sum + duration(interval), 0);
    return milliseconds === 0 ? 0 : Math.max(1, Math.round(milliseconds / 60_000));
  };

  const runs: Array<Array<Interval>> = [];
  let previous: Interval | undefined;
  for (const interval of intervals) {
    if (interval.causes.length > 0) {
      if (!interval.gap && previous?.gap === false && previous.causes.length > 0)
        runs.at(-1)!.push(interval);
      else runs.push([interval]);
    }
    previous = interval;
  }
  const episodes = runs
    .map((run) => toEpisode(run, turns, windowStartedAt))
    .toSorted(
      (left, right) =>
        Number(wasKilled(right)) - Number(wasKilled(left)) ||
        right.endedAt - right.startedAt - (left.endedAt - left.startedAt) ||
        right.endedAt - left.endedAt,
    );
  const kills = intervals
    .filter((interval) => wasKilled(interval.kill))
    .map((interval) => ({
      startedAt: Math.max(windowStartedAt, interval.startedAt),
      endedAt: interval.endedAt,
      ...interval.kill,
    }))
    .toReversed();

  const judged = (kind: keyof Interval["judged"]) =>
    intervals.some((interval) => interval.judged[kind]);
  const measures = { memory: judged("memory"), cpu: judged("cpu"), io: judged("io") };
  const oomKills = totalOomKills(intervals);
  const withCpu = recorded.filter((interval) => interval.to.cpuUtilization !== null);
  const cpuDuration = withCpu.reduce((sum, interval) => sum + duration(interval), 0);
  const latest = samples.at(-1);
  return {
    generatedAt: now,
    windowStartedAt,
    recordedSince: samples[0]?.at ?? null,
    recordedMinutes: minutes(recorded),
    starvedMinutes:
      measures.memory || measures.cpu || measures.io
        ? minutes(recorded.filter((interval) => interval.causes.length > 0))
        : null,
    starvedCauses: [...new Set(recorded.flatMap((interval) => interval.causes))],
    averageCpuUtilization:
      cpuDuration === 0
        ? null
        : withCpu.reduce(
            (sum, interval) => sum + (interval.to.cpuUtilization ?? 0) * duration(interval),
            0,
          ) / cpuDuration,
    lowestAvailableMemoryBytes: extreme(
      Math.min,
      samples.map((sample) => sample.availableMemoryBytes),
    ),
    totalMemoryBytes: latest?.totalMemoryBytes ?? null,
    totalSwapBytes: latest?.swapTotalBytes ?? null,
    measures: { ...measures, oomKills: oomKills.machine !== null || oomKills.agents !== null },
    oomKills,
    kills: kills.slice(0, MAX_KILLS),
    moreKills: Math.max(0, kills.length - MAX_KILLS),
    episodes: episodes
      .slice(0, MAX_EPISODES)
      .toSorted((left, right) => right.endedAt - left.endedAt),
    moreEpisodes: Math.max(0, episodes.length - MAX_EPISODES),
    usage: summarizeUsage(turns.filter((turn) => turn.completedAt >= windowStartedAt)),
  };
}

function mergeTurn(known: TurnRecord, turn: TurnRecord): TurnRecord {
  return {
    ...turn,
    // A provider can report usage after the turn ended, with a new end time.
    completedAt: known.completedAt,
    recovered: known.recovered,
    oomKilled: known.oomKilled || turn.oomKilled,
    model: turn.model ?? known.model,
    tokens: turn.tokens ?? known.tokens,
    usageComplete: turn.tokens === null ? known.usageComplete : turn.usageComplete,
  };
}

const make = Effect.gen(function* () {
  const hostResources = yield* HostResources.HostResources;
  const settings = yield* ServerSettings.ServerSettingsService;
  const usage = yield* UsageService.UsageService;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const filePath = path.join(stateDir, LOG_FILE);

  let samples: ReadonlyArray<LoadSample> = [];
  let turns = new Map<string, TurnRecord>();
  let lastTurnSequence: number | null = null;
  const remember = (record: LoadSample | TurnRecord) => {
    if (record.kind === "sample") {
      samples = [...samples, record];
      return;
    }
    turns.set(record.id, record);
    lastTurnSequence = Math.max(lastTurnSequence ?? 0, record.sequence);
  };
  const forgetOld = (now: number) => {
    const oldest = now - WORKLOAD_WINDOW_MAX_MS;
    samples = redated(samples, now).filter((sample) => sample.at >= oldest);
    turns = new Map([...turns].filter(([, turn]) => turn.completedAt >= oldest));
  };

  const load = yield* Effect.cached(
    Effect.gen(function* () {
      const loaded: Array<LoadSample> = [];
      for (const file of toRotatedTracePaths(filePath, LOG_MAX_FILES)) {
        const text = yield* fs.readFileString(file).pipe(Effect.orElseSucceed(() => ""));
        for (const line of text.split("\n")) {
          const record = line === "" ? undefined : Option.getOrUndefined(decodeLogLine(line));
          if (record?.kind === "sample") loaded.push(record);
          else if (record !== undefined) remember(record);
        }
      }
      samples = loaded;
      forgetOld(yield* Clock.currentTimeMillis);
    }),
  );

  const sink = yield* makeAsyncRotatingFileSink({
    filePath,
    maxBytes: LOG_MAX_BYTES,
    maxFiles: LOG_MAX_FILES,
  }).pipe(
    Effect.catch((cause) =>
      Effect.logWarning("Could not open the load history, so it will not survive a restart", {
        cause,
      }).pipe(Effect.as({ write: () => Effect.void })),
    ),
  );
  // A crash can cut the last line short; the newline keeps it from spoiling the next one.
  let separator = "\n";
  let writeFailed = false;
  const append = Effect.fnUntraced(function* (record: LoadSample | TurnRecord) {
    remember(record);
    yield* sink.write(`${separator}${encodeLogLine(record)}\n`).pipe(
      Effect.tap(() =>
        Effect.sync(() => {
          separator = "";
          writeFailed = false;
        }),
      ),
      Effect.catch((cause) => {
        separator = "\n";
        if (writeFailed) return Effect.void;
        writeFailed = true;
        return Effect.logWarning("Could not save the load history", { cause });
      }),
    );
  });

  const sampleIntervalMs = settings.getSettings.pipe(
    Effect.map((current) =>
      resolveServerBackgroundActivitySettings(current).profile === "battery-saver"
        ? BATTERY_SAVER_SAMPLE_INTERVAL_MS
        : SAMPLE_INTERVAL_MS,
    ),
    Effect.orElseSucceed(() => SAMPLE_INTERVAL_MS),
  );
  const sample = Effect.fn("WorkloadHistory.sample")(function* () {
    const intervalMs = yield* sampleIntervalMs;
    const reading = yield* hostResources.readLoad;
    forgetOld(reading.at);
    yield* append({ kind: "sample", intervalMs, ...reading });
    return intervalMs;
  });
  yield* forkParked(
    load.pipe(
      Effect.andThen(
        sample().pipe(
          Effect.flatMap((intervalMs) => Effect.sleep(intervalMs)),
          Effect.forever,
        ),
      ),
    ),
  );

  const read = Effect.fn("WorkloadHistory.read")(function* (input: WorkloadSummaryInput) {
    yield* load;
    const now = yield* Clock.currentTimeMillis;
    const recorded = [...turns.values()].filter((turn) => turn.completedAt >= now - input.windowMs);
    const costs = yield* usage.priceRecords(
      recorded.map((turn) => ({
        model: turn.model ?? "",
        totals: turn.tokens ?? EMPTY_TOTALS,
        speed: turn.speed,
        reportedCostUsd: null,
        // Turns do not say how many calls they made, and only a single call can reach a long-context
        // rate. An endless count selects the base rate.
        modelCalls: Number.POSITIVE_INFINITY,
      })),
    );
    return summarize(
      {
        samples,
        turns: recorded.map(({ kind: _, id: __, sequence: ___, speed: ____, ...turn }, index) => ({
          ...turn,
          estimatedCostUsd: costs[index]!.costUsd,
          costSource: costs[index]!.costSource,
        })),
      },
      now,
      input.windowMs,
    );
  });

  const recordTurn = Effect.fn("WorkloadHistory.recordTurn")(function* (turn: TurnRecord) {
    yield* load;
    const known = turns.get(turn.id);
    const next = known === undefined ? turn : mergeTurn(known, turn);
    if (known !== undefined) {
      const unchanged = { ...next, sequence: known.sequence };
      if (encodeLogLine(unchanged) === encodeLogLine(known)) return;
    }
    yield* append(next);
  });

  return WorkloadHistory.of({
    read,
    recordTurn,
    markOomKilled: Effect.fn("WorkloadHistory.markOomKilled")(function* (turnId) {
      yield* load;
      const known = turns.get(turnId);
      if (known !== undefined && !known.oomKilled) yield* append({ ...known, oomKilled: true });
    }),
    lastTurnSequence: load.pipe(Effect.andThen(Effect.sync(() => lastTurnSequence))),
  });
});

export const layer = Layer.effect(WorkloadHistory, make);

/** A history without readings. */
export const layerTest = Layer.succeed(WorkloadHistory, {
  read: Effect.fn("WorkloadHistory.read")(function* ({ windowMs }) {
    return summarize({ samples: [], turns: [] }, yield* Clock.currentTimeMillis, windowMs);
  }),
  recordTurn: Effect.fn("WorkloadHistory.recordTurn")(() => Effect.void),
  markOomKilled: Effect.fn("WorkloadHistory.markOomKilled")(() => Effect.void),
  lastTurnSequence: Effect.succeed(null),
});

const ENDED_STATUSES = ["completed", "interrupted", "failed", "cancelled"] as const;
const OOM_KILL_CODE = "oom_kill";

function turnTokens(
  usage: TurnTokenUsage | undefined,
): Pick<TurnRecord, "tokens" | "usageComplete"> {
  if (usage?.localCommand === true) return { tokens: null, usageComplete: true };
  if (usage?.inputTokens === undefined || usage.outputTokens === undefined)
    return { tokens: null, usageComplete: false };
  const cachedInputTokens = usage.cachedInputTokens ?? 0;
  const cacheCreationTokens = usage.cacheCreationTokens ?? 0;
  return {
    tokens: {
      uncachedInputTokens: Math.max(0, usage.inputTokens - cachedInputTokens - cacheCreationTokens),
      cachedInputTokens,
      cacheCreationTokens,
      outputTokens: usage.outputTokens,
      reasoningTokens: usage.reasoningTokens ?? 0,
    },
    usageComplete: usage.usageStatus === "complete" && usage.otherUsage === undefined,
  };
}

function selectedSpeed(selection: ModelSelection): TurnRecord["speed"] {
  const tier = getModelSelectionStringOptionValue(selection, "serviceTier");
  if (tier === "ultrafast") return "ultrafast";
  // Codex saves its fast mode as "priority".
  return tier === "fast" ||
    tier === "priority" ||
    getModelSelectionBooleanOptionValue(selection, "fastMode") === true
    ? "fast"
    : "standard";
}

/** Records every committed turn end, including those found by recovery after a crash. */
export const layerTurnRecorder = Layer.effectDiscard(
  Effect.gen(function* () {
    const history = yield* WorkloadHistory;
    const eventSink = yield* EventSink.EventSinkV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;

    // Runs for every update of every turn item, so it opens no span.
    const record = Effect.fnUntraced(function* ({
      sequence,
      commandId,
      event,
    }: OrchestrationV2StoredEvent) {
      if (event.type === "turn-item.updated") {
        const item = event.payload;
        if (
          item.type === "error" &&
          item.failure.code === OOM_KILL_CODE &&
          item.providerTurnId !== null
        )
          yield* history.markOomKilled(item.providerTurnId);
        return;
      }
      if (event.type !== "provider-turn.updated") return;
      const turn = event.payload;
      const status = ENDED_STATUSES.find((ended) => ended === turn.status);
      if (
        status === undefined ||
        turn.startedAt === null ||
        turn.completedAt === null ||
        turn.promptDropped === true
      )
        return;
      const records = yield* projections
        .getThreadRecords(event.threadId, ["runs", "providerThreads", "turnItems"], {
          runIds: event.runId === undefined ? [] : [event.runId],
          providerThreadIds: [turn.providerThreadId],
          // The error can be stored before the turn's end, when it had no record to mark.
          turnItemRunIds: status === "failed" ? [event.runId ?? null] : [],
          turnItemTypes: ["error"],
        })
        .pipe(Effect.orElseSucceed(() => undefined));
      const driver = event.driver ?? records?.providerThreads[0]?.driver;
      if (driver === undefined) return;
      const run = records?.runs[0];
      const selection = run?.modelSelection ?? records?.thread.modelSelection;
      const completedAt = DateTime.toEpochMillis(turn.completedAt);
      yield* history.recordTurn({
        kind: "turn",
        id: turn.id,
        sequence,
        threadId: event.threadId,
        driver,
        model: turn.model ?? turn.turnTokenUsage?.models?.[0] ?? selection?.model ?? null,
        speed: selection === undefined ? "standard" : selectedSpeed(selection),
        startedAt: DateTime.toEpochMillis(turn.startedAt),
        completedAt,
        status,
        recovered:
          event.cleanup === true ||
          commandId?.startsWith("command:runtime-reconcile:") === true ||
          // A later run found this turn still open. The provider's own events name the driver.
          (event.driver === undefined &&
            run?.completedAt != null &&
            DateTime.toEpochMillis(run.completedAt) < completedAt),
        oomKilled:
          records?.turnItems.some(
            (item) =>
              item.type === "error" &&
              item.providerTurnId === turn.id &&
              item.failure.code === OOM_KILL_CODE,
          ) ?? false,
        ...turnTokens(turn.turnTokenUsage),
      });
    });

    // A log without turns starts here, before crash recovery ends the turns it finds open.
    const startSequence = yield* eventSink
      .latestSequence()
      .pipe(Effect.orElseSucceed(() => undefined));
    yield* forkParked(
      Effect.gen(function* () {
        const latest = yield* eventSink.latestSequence();
        const lastRecorded = (yield* history.lastTurnSequence) ?? startSequence ?? latest;
        // A restored database can end before the last recorded turn.
        const afterSequence = Math.min(lastRecorded, latest);
        yield* Stream.merge(
          eventSink.stream({ eventType: "provider-turn.updated", afterSequence }),
          eventSink.stream({ eventType: "turn-item.updated", afterSequence: latest }),
        ).pipe(Stream.runForEach(record));
      }).pipe(
        Effect.tapError((cause) => Effect.logWarning("Turn load recording stopped", { cause })),
        // oxlint-disable-next-line t3code/no-unbounded-retry -- background supervisor: turns must be recorded again once storage recovers; spaced until the layer's fiber is interrupted
        Effect.retry(Schedule.spaced(TURN_STREAM_RETRY_DELAY)),
      ),
    );
  }),
);
