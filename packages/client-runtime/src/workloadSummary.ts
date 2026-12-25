import type {
  WorkloadCause,
  WorkloadEpisode,
  WorkloadKill,
  WorkloadSummary,
} from "@t3tools/contracts/resourceTelemetry";
import { mSource, msg, part as gtPart, plural, select } from "gt-i18n";
import type { M } from "gt-i18n";

import type { resolveUsageAccess } from "./state/usageAccess.ts";

const HOUR_MS = 3_600_000;
/** A recording that starts this soon after the window does covers all of it. */
const LATE_START_MS = 10 * 60_000;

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
          ? resolve(msg("The first reading takes about a minute."))
          : resolve(
              msg`Recording started at ${{ time: format.time(recordedSince) }}. The first reading takes about a minute.`,
            ),
      notes: noTurns,
    };
  }

  const hours = Math.max(1, Math.round((summary.generatedAt - windowStartedAt) / HOUR_MS));
  const state =
    starvedMinutes !== null && starvedMinutes > 0
      ? "starved"
      : starvedMinutes === 0 && measures.memory
        ? "calm"
        : "unmeasured";
  const headline =
    state === "starved"
      ? starvedText(starvedMinutes!, mainCause(summary), hours, resolve)
      : state === "unmeasured"
        ? figuresText(summary, format, resolve)
        : measures.cpu && measures.io
          ? resolve(
              msg`The machine was not starved in the last ${plural({ hours }, { "=1": "hour", other: gtPart`${{ hours }} hours` })}.`,
            )
          : resolve(
              msg`The machine was not short of memory in the last ${plural({ hours }, { "=1": "hour", other: gtPart`${{ hours }} hours` })}.`,
            );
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
      ...(recordedSince !== null && recordedSince - windowStartedAt > LATE_START_MS
        ? [resolve(msg`Recorded since ${{ time: format.time(recordedSince) }}.`)]
        : []),
      ...(missing.length === 0
        ? []
        : [resolve(msg`Not measured on this system: ${{ missing: missing.join(", ") }}.`)]),
      ...noTurns,
    ],
  };
}

/** The one resource that ran short, or null when there were several or not every period is listed. */
function mainCause(summary: WorkloadSummary): "memory" | "cpu" | "io" | null {
  if (summary.moreEpisodes > 0) return null;
  const causes = summary.episodes
    .filter((episode) => !episode.spansGap)
    .flatMap((episode) => episode.causes)
    .map((cause) => (cause === "agentsMemory" ? "memory" : cause));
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
  return period.spansGap
    ? resolve(msg`Between ${{ from }} and ${{ to }}, while T3 Code was not recording`)
    : `${from} – ${to}`;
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
