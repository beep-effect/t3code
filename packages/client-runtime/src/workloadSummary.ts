import {
  WORKLOAD_WINDOW_MAX_MS,
  type WorkloadCause,
  type WorkloadEpisode,
  type WorkloadKill,
  type WorkloadSummary,
  type WorkloadTurnStatus,
  type WorkloadUsage,
} from "@t3tools/contracts/resourceTelemetry";
import type { UsageTokenTotals } from "@t3tools/contracts/usage";
import { formatTokens, formatUsd } from "@t3tools/shared/usageFormat";
import { formatDuration } from "@t3tools/shared/usageLimitsCopy";
import { mSource, msg, part as gtPart, plural, select } from "gt-i18n";
import type { M } from "gt-i18n";

import type { EnvironmentConnectionPhase } from "./connection/presentation.ts";
import type { resolveUsageAccess } from "./state/usageAccess.ts";

const HOUR_MS = 3_600_000;
/** A recording that misses no more than this covers all of the window. */
const MISSED_MS = 10 * 60_000;

export const WORKLOAD_WINDOWS_MS = [HOUR_MS, 6 * HOUR_MS, WORKLOAD_WINDOW_MAX_MS];

export function workloadWindowLabel(windowMs: number, resolve: M = mSource): string {
  return resolve(
    msg({
      context: "diagnostics history period in hours",
    })`${{ value: Math.round(windowMs / HOUR_MS) }}h`,
  );
}

/** Whether to ask an environment for its machine load, and what to say when not. */
export function workloadAccess(
  /** The environment's `workloadHistory` capability. */
  supported: boolean | undefined,
  access: ReturnType<typeof resolveUsageAccess>,
  resolve: M = mSource,
): { readonly canRead: boolean; readonly isPending: boolean; readonly message: string | null } {
  if (!access.canReadDiagnostics)
    return { canRead: false, isPending: access.isPending, message: access.error };
  if (supported !== true)
    return {
      canRead: false,
      isPending: false,
      message: resolve(msg("Update this environment to record machine load.")),
    };
  return { canRead: true, isPending: false, message: null };
}

/**
 * What to say instead of loading, or null. A connection that keeps retrying counts as pending, but
 * may never answer. An answer that arrived before the connection dropped stays.
 */
export function workloadUnavailable(
  access: ReturnType<typeof workloadAccess>,
  connectionPhase: EnvironmentConnectionPhase,
  hasSummary: boolean,
  resolve: M = mSource,
): string | null {
  if (access.message !== null) return access.message;
  if (hasSummary || connectionPhase === "connected" || connectionPhase === "connecting")
    return null;
  return resolve(msg("This environment is not connected."));
}

export interface WorkloadFormat {
  readonly bytes: (bytes: number) => string;
  readonly time: (epochMs: number) => string;
}

export interface WorkloadReport {
  /** `empty` has nothing else to show about the machine; `unmeasured` cannot say it was calm. */
  readonly state: "empty" | "starved" | "calm" | "unmeasured";
  readonly headline: string;
  /** What limits the answer, one line each. */
  readonly notes: ReadonlyArray<string>;
}

/** The answer in words. */
export function workloadReport(
  summary: WorkloadSummary,
  format: WorkloadFormat,
  resolve: M = mSource,
): WorkloadReport {
  const { measures, recordedSince, starvedMinutes, windowStartedAt } = summary;
  const noTurns =
    summary.usage.turns === 0 ? [resolve(msg("No turns finished in this window."))] : [];
  if (summary.recordedMinutes === 0 && summary.kills.length + summary.episodes.length === 0) {
    return {
      state: "empty",
      headline:
        recordedSince === null
          ? resolve(msg("The first figures appear after a few minutes."))
          : resolve(
              msg`Recording started at ${{ time: format.time(recordedSince) }}. The first figures appear after a few minutes.`,
            ),
      notes: noTurns,
    };
  }

  const hours = Math.max(1, Math.round((summary.generatedAt - windowStartedAt) / HOUR_MS));
  const state =
    starvedMinutes !== null && starvedMinutes > 0
      ? "starved"
      : starvedMinutes === 0 &&
          summary.recordedMinutes > 0 &&
          measures.memory &&
          !summary.episodes.some((episode) => episode.spansGap && episode.causes.length > 0)
        ? "calm"
        : "unmeasured";
  const startedLate = recordedSince !== null && recordedSince - windowStartedAt > MISSED_MS;
  const missedMs =
    summary.generatedAt -
    Math.max(windowStartedAt, recordedSince ?? windowStartedAt) -
    summary.recordedMinutes * 60_000;
  const wholeWindow = !startedLate && missedMs <= MISSED_MS;
  const headline =
    state === "starved"
      ? starvedText(starvedMinutes!, mainCause(summary), hours, resolve)
      : state === "unmeasured"
        ? figuresText(summary, format, resolve)
        : calmText(measures.cpu && measures.io, wholeWindow ? hours : null, resolve);
  const kills = killsText(summary, resolve);
  const missing = [
    ...(measures.memory ? [] : [resolve(msg("memory shortage"))]),
    ...(measures.cpu ? [] : [resolve(msg("waiting for a CPU"))]),
    ...(measures.io ? [] : [resolve(msg("waiting for storage"))]),
    ...(measures.oomKills ? [] : [resolve(msg("out-of-memory kills"))]),
  ];
  return {
    state,
    headline: kills === null ? headline : `${headline} ${kills}`,
    notes: [
      ...(startedLate
        ? [resolve(msg`Recorded since ${{ time: format.time(recordedSince) }}.`)]
        : []),
      ...(missedMs > MISSED_MS
        ? [
            resolve(
              msg`Recorded ${{ duration: formatDuration(summary.recordedMinutes * 60_000, resolve) }} of the last ${plural({ hours }, { "=1": "hour", other: gtPart`${{ hours }} hours` })}.`,
            ),
          ]
        : []),
      ...(missing.length === 0
        ? []
        : [resolve(msg`Not measured on this system: ${{ missing: missing.join(", ") }}.`)]),
      ...noTurns,
    ],
  };
}

/** `hours` is null when only part of the window was recorded. */
function calmText(everyResource: boolean, hours: number | null, resolve: M): string {
  if (hours === null)
    return everyResource
      ? resolve(msg("The machine was not starved in the recorded time."))
      : resolve(msg("The machine was not short of memory in the recorded time."));
  return everyResource
    ? resolve(
        msg`The machine was not starved in the last ${plural({ hours }, { "=1": "hour", other: gtPart`${{ hours }} hours` })}.`,
      )
    : resolve(
        msg`The machine was not short of memory in the last ${plural({ hours }, { "=1": "hour", other: gtPart`${{ hours }} hours` })}.`,
      );
}

/** The one resource that ran short, or null when there were several. */
function mainCause(summary: WorkloadSummary): "memory" | "cpu" | "io" | null {
  const causes = summary.starvedCauses.map((cause) =>
    cause === "agentsMemory" ? "memory" : cause,
  );
  return causes.length > 0 && causes.every((cause) => cause === causes[0]) ? causes[0]! : null;
}

function starvedText(
  minutes: number,
  cause: "memory" | "cpu" | "io" | null,
  hours: number,
  resolve: M,
): string {
  return resolve(
    msg`${select(
      { cause: cause ?? "other" },
      {
        memory: "Short of memory",
        cpu: "Short of CPU",
        io: "Waiting for storage",
        other: "Short of resources",
      },
    )} for ${plural(
      { minutes },
      { one: gtPart`${{ minutes }} minute`, other: gtPart`${{ minutes }} minutes` },
    )} in the last ${plural({ hours }, { "=1": "hour", other: gtPart`${{ hours }} hours` })}.`,
  );
}

function figuresText(summary: WorkloadSummary, format: WorkloadFormat, resolve: M): string {
  const cpu =
    summary.averageCpuUtilization === null ? null : Math.round(summary.averageCpuUtilization * 100);
  const memory =
    summary.lowestAvailableMemoryBytes === null
      ? null
      : format.bytes(summary.lowestAvailableMemoryBytes);
  if (cpu !== null && memory !== null)
    return resolve(msg`CPU averaged ${{ cpu }}% and free memory fell to ${{ memory }}.`);
  if (cpu !== null) return resolve(msg`CPU averaged ${{ cpu }}%.`);
  if (memory !== null) return resolve(msg`Free memory fell to ${{ memory }}.`);
  return resolve(msg("Not enough readings in this window."));
}

function killsText({ oomKills }: WorkloadSummary, resolve: M): string | null {
  const count = oomKills.machine ?? oomKills.agents ?? 0;
  const agents = oomKills.agents ?? 0;
  if (count === 0) return null;
  if (agents === 0)
    return resolve(
      msg`${plural(
        { count },
        {
          one: gtPart`${{ count }} process was killed for lack of memory.`,
          other: gtPart`${{ count }} processes were killed for lack of memory.`,
        },
      )}`,
    );
  if (agents >= count)
    return resolve(
      msg`${plural(
        { count },
        {
          one: gtPart`${{ count }} process from an agent was killed for lack of memory.`,
          other: gtPart`${{ count }} processes from agents were killed for lack of memory.`,
        },
      )}`,
    );
  return resolve(
    msg`${{ count }} processes were killed for lack of memory, ${plural(
      { agents },
      {
        one: gtPart`${{ agents }} of them from an agent`,
        other: gtPart`${{ agents }} from agents`,
      },
    )}.`,
  );
}

export function workloadCauseLabel(cause: WorkloadCause, resolve: M = mSource): string {
  switch (cause) {
    case "memory":
      return resolve(msg("Memory"));
    case "agentsMemory":
      return resolve(msg("Agents' memory"));
    case "cpu":
      return resolve(msg("CPU"));
    case "io":
      return resolve(msg("Storage"));
  }
}

/** When a period or kill happened. Across a gap the exact time is unknown. */
export function workloadPeriodLabel(
  period: Pick<WorkloadEpisode | WorkloadKill, "startedAt" | "endedAt" | "spansGap">,
  time: WorkloadFormat["time"],
  resolve: M = mSource,
): string {
  const from = time(period.startedAt);
  const to = time(period.endedAt);
  if (period.spansGap)
    return resolve(msg`Between ${{ from }} and ${{ to }}, while T3 Code was not recording`);
  // A period can start and end within the minute that is shown.
  return from === to ? from : `${from} – ${to}`;
}

/** Says what happened to an agent's process, never which turn caused it. */
export function workloadKilledAgentLabel(
  agent: WorkloadKill["agents"][number],
  resolve: M = mSource,
): string {
  const count = agent.oomKills;
  const killed = resolve(
    msg`${plural(
      { count },
      {
        "=1": "A process in this agent was killed",
        other: gtPart`${{ count }} processes in this agent were killed`,
      },
    )}`,
  );
  return agent.threadId === null ? resolve(msg`${{ killed }} (shared by several threads)`) : killed;
}

/** Null unless the kill came from one agent's own limit rather than from the machine. */
export function workloadKillReason(kill: WorkloadKill, resolve: M = mSource): string | null {
  return kill.ownLimit
    ? resolve(msg("The agent reached its own memory limit. The machine still had free memory."))
    : null;
}

export function workloadTokenTotal(tokens: UsageTokenTotals): number {
  return (
    tokens.uncachedInputTokens +
    tokens.cachedInputTokens +
    tokens.cacheCreationTokens +
    tokens.outputTokens
  );
}

export function workloadTokens(
  tokens: UsageTokenTotals | null,
  locale: string | undefined,
  resolve: M = mSource,
): string {
  return tokens === null
    ? resolve(msg("Not measured"))
    : formatTokens(workloadTokenTotal(tokens), locale);
}

/** Zero only when nothing was spent, never when the tokens or their price are unknown. */
export function workloadCost(
  usage: Pick<WorkloadUsage, "tokens" | "estimatedCostUsd" | "unpricedTurns">,
  locale: string | undefined,
  resolve: M = mSource,
): string {
  if (usage.estimatedCostUsd === 0) {
    if (usage.unpricedTurns > 0)
      return resolve(msg({ context: "model with no known price" })`Unpriced`);
    if (usage.tokens === null) return resolve(msg("Not measured"));
  }
  return formatUsd(usage.estimatedCostUsd, locale);
}

export function workloadTurnStatusLabel(status: WorkloadTurnStatus, resolve: M = mSource): string {
  switch (status) {
    case "completed":
      return resolve(msg({ context: "how an agent turn ended" })`Completed`);
    case "interrupted":
      return resolve(msg({ context: "how an agent turn ended" })`Interrupted`);
    case "failed":
      return resolve(msg({ context: "how an agent turn ended" })`Failed`);
    case "cancelled":
      return resolve(msg({ context: "how an agent turn ended" })`Cancelled`);
  }
}

/**
 * How many turns ended each way, without the ways none did. Turns stopped by an
 * out-of-memory kill come last: they are already counted under one of the endings.
 */
export function workloadEndings(
  { outcomes }: Pick<WorkloadUsage, "outcomes">,
  resolve: M = mSource,
): ReadonlyArray<{ readonly label: string; readonly count: number }> {
  return [
    ...(["completed", "interrupted", "failed", "cancelled"] as const).map((status) => ({
      label: workloadTurnStatusLabel(status, resolve),
      count: outcomes[status],
    })),
    { label: resolve(msg("Of these, out of memory")), count: outcomes.oomKilled },
  ].filter(({ count }) => count > 0);
}
