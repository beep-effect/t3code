import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  workloadCauseLabel,
  workloadKilledAgentLabel,
  workloadKillReason,
  workloadPeriodLabel,
  workloadReport,
} from "@t3tools/client-runtime/workload-summary";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { PROVIDER_DISPLAY_NAMES } from "@t3tools/contracts/model";
import type { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import {
  WORKLOAD_WINDOW_MAX_MS,
  type WorkloadEpisode,
  type WorkloadKill,
  type WorkloadOomKills,
  type WorkloadSummary,
  type WorkloadTurn,
  type WorkloadTurnStatus,
  type WorkloadUsage,
} from "@t3tools/contracts/resourceTelemetry";
import type { UsageTokenTotals } from "@t3tools/contracts/usage";
import { formatCount, formatTokens, formatUsd } from "@t3tools/shared/usageFormat";
import { formatDuration } from "@t3tools/shared/usageLimitsCopy";
import { useNavigate } from "@tanstack/react-router";
import * as DateTime from "effect/DateTime";
import { msg, part, plural, T, useGT, useMessages } from "gt-react";
import { AlertTriangleIcon, ChevronRightIcon, GaugeIcon } from "lucide-react";
import { useState } from "react";

import { useClientSettings } from "../../hooks/useSettings";
import { useFormattingLocale } from "../../i18n/I18nProvider";
import type { MessageResolver } from "../../i18n/messages";
import { formatBytes } from "../../lib/formatBytes";
import { formatProviderDriverKindLabel } from "../../providerModels";
import { useQuietThreadShell } from "../../state/entities";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { textDirection } from "../../textDirection";
import { buildThreadRouteParams } from "../../threadRoutes";
import { formatDayAwareTimestamp, formatShortTimestamp } from "../../timestampFormat";
import { hostPressureAgentUsage } from "../sidebar/SidebarHostPressureWarning";
import { Badge } from "../ui/badge";
import { InlineButton } from "../ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import {
  DiagnosticsLastChecked,
  DiagnosticsRefreshButton,
  DiagnosticsTable,
  EmptyRows,
  StatBlock,
  StatsGrid,
} from "./DiagnosticsSettings";
import { formatHistoryWindowLabel } from "./ResourceTelemetryDiagnostics.logic";
import { SettingsSection } from "./settingsLayout";

const HOUR_MS = 3_600_000;
const WINDOWS_MS = [HOUR_MS, 6 * HOUR_MS, WORKLOAD_WINDOW_MAX_MS];

export function useMachineLoad(environmentId: EnvironmentId | null, canRead: boolean) {
  const m = useMessages();
  const [windowMs, setWindowMs] = useState(WORKLOAD_WINDOW_MAX_MS);
  const { data, error, isPending, refresh } = useEnvironmentQuery(
    environmentId === null || !canRead
      ? null
      : serverEnvironment.workloadSummary({ environmentId, input: { windowMs } }),
    m,
  );
  // Each window is its own query, so keep the last answer until the next one arrives.
  const [summary, setSummary] = useState(data);
  if (data !== null && data !== summary) setSummary(data);
  return { summary, error, isPending, refresh, windowMs, setWindowMs };
}

export function MachineLoadSection({
  environmentId,
  load: { summary, error, isPending, refresh, windowMs, setWindowMs },
  unavailable,
}: {
  environmentId: EnvironmentId;
  load: ReturnType<typeof useMachineLoad>;
  /** Why this environment cannot answer, or null. */
  unavailable: string | null;
}) {
  const gt = useGT();
  const m = useMessages();
  return (
    <SettingsSection
      id="machine-load"
      title={gt`Machine load`}
      icon={<GaugeIcon className="size-4 text-muted-foreground" />}
      headerAction={
        unavailable === null ? (
          <div className="flex items-center gap-1.5">
            <ToggleGroup
              aria-label={gt`Machine load period`}
              variant="segmented"
              value={[String(windowMs)]}
              onValueChange={(next) => {
                const selected = WINDOWS_MS.find((option) => String(option) === next[0]);
                if (selected !== undefined) setWindowMs(selected);
              }}
            >
              {WINDOWS_MS.map((option) => (
                <Toggle key={option} value={String(option)}>
                  {formatHistoryWindowLabel(option, m)}
                </Toggle>
              ))}
            </ToggleGroup>
            {summary === null && error !== null ? null : (
              <DiagnosticsLastChecked
                checkedAt={summary === null ? null : DateTime.makeUnsafe(summary.generatedAt)}
              />
            )}
            <DiagnosticsRefreshButton
              isPending={isPending}
              label={gt`Refresh machine load`}
              onClick={refresh}
            />
          </div>
        ) : null
      }
    >
      {unavailable !== null ? (
        <EmptyRows label={unavailable} />
      ) : (
        <>
          {error !== null ? (
            <div className="flex items-start gap-2 px-4 py-3 text-xs text-destructive sm:px-5">
              <AlertTriangleIcon className="size-3.5 h-lh shrink-0" />
              <span>{error}</span>
            </div>
          ) : null}
          {summary !== null ? (
            <MachineLoadReport environmentId={environmentId} summary={summary} />
          ) : error === null ? (
            <EmptyRows label={gt`Loading machine load...`} />
          ) : null}
        </>
      )}
    </SettingsSection>
  );
}

function MachineLoadReport({
  environmentId,
  summary,
}: {
  environmentId: EnvironmentId;
  summary: WorkloadSummary;
}) {
  const gt = useGT();
  const m = useMessages();
  const time = useDayTime();
  const report = workloadReport(summary, { bytes: formatBytes, time }, m);
  const { usage } = summary;
  return (
    <div className="divide-y divide-border/60">
      <div className="space-y-1 px-4 py-3 sm:px-5">
        <p className="text-sm font-medium text-foreground">{report.headline}</p>
        {report.notes.map((note) => (
          <p key={note} className="text-xs text-muted-foreground">
            {note}
          </p>
        ))}
      </div>
      {report.state === "empty" ? null : <MachineFigures summary={summary} />}
      {usage.turns === 0 ? null : <TurnFigures usage={usage} />}
      {summary.episodes.length === 0 ? null : (
        <div className="py-3">
          <ListHeading>{gt`Starved periods`}</ListHeading>
          <ul>
            {summary.episodes.map((episode) => (
              <StarvedPeriod
                key={episode.startedAt}
                environmentId={environmentId}
                episode={episode}
              />
            ))}
          </ul>
          {summary.moreEpisodes === 0 ? null : (
            <p className="px-4 pt-1 text-xs text-muted-foreground sm:px-5">
              {gt`${plural(
                { count: summary.moreEpisodes },
                {
                  one: part`${{ count: summary.moreEpisodes }} more period is not listed.`,
                  other: part`${{ count: summary.moreEpisodes }} more periods are not listed.`,
                },
              )}`}
            </p>
          )}
        </div>
      )}
      {summary.kills.length === 0 ? null : (
        <div className="py-3">
          <ListHeading>{gt`Processes killed for lack of memory`}</ListHeading>
          <ul>
            {summary.kills.map((kill) => (
              <KillRow key={kill.startedAt} environmentId={environmentId} kill={kill} />
            ))}
          </ul>
          {summary.moreKills === 0 ? null : (
            <p className="px-4 pt-1 text-xs text-muted-foreground sm:px-5">
              {gt`${plural(
                { count: summary.moreKills },
                {
                  one: part`${{ count: summary.moreKills }} earlier entry is not listed.`,
                  other: part`${{ count: summary.moreKills }} earlier entries are not listed.`,
                },
              )}`}
            </p>
          )}
        </div>
      )}
      {usage.turns === 0 ? null : <TurnUsage usage={usage} />}
    </div>
  );
}

function ListHeading({ children }: { children: string }) {
  return <h3 className="px-4 pb-1 text-xs font-medium text-foreground sm:px-5">{children}</h3>;
}

function MachineFigures({ summary }: { summary: WorkloadSummary }) {
  const gt = useGT();
  const m = useMessages();
  const locale = useFormattingLocale();
  const { averageCpuUtilization, lowestAvailableMemoryBytes, oomKills, starvedMinutes } = summary;
  const kills = killCount(oomKills);
  const notMeasured = gt`Not measured`;
  return (
    <StatsGrid>
      <StatBlock
        label={gt`Starved`}
        value={starvedMinutes === null ? notMeasured : formatDuration(starvedMinutes * 60_000, m)}
        tone={starvedMinutes !== null && starvedMinutes > 0 ? "warning" : "default"}
        tooltip={gt`Time when work stood still because memory, CPU or storage ran short. A busy machine is not starved.`}
      />
      <StatBlock
        label={gt`Lowest free memory`}
        value={
          lowestAvailableMemoryBytes === null
            ? notMeasured
            : formatBytes(lowestAvailableMemoryBytes)
        }
        tooltip={
          lowestAvailableMemoryBytes === null || summary.totalMemoryBytes === null
            ? undefined
            : gt`Of ${{ total: formatBytes(summary.totalMemoryBytes) }} in this machine.`
        }
      />
      <StatBlock
        label={gt`Average CPU`}
        value={
          averageCpuUtilization === null
            ? notMeasured
            : `${formatCount(averageCpuUtilization * 100, locale)}%`
        }
      />
      <StatBlock
        label={gt`Killed processes`}
        value={kills === null ? notMeasured : formatCount(kills, locale)}
        tone={kills !== null && kills > 0 ? "danger" : "default"}
        tooltip={
          kills === null
            ? undefined
            : oomKills.agents === null
              ? gt`Killed for lack of memory. How many came from agents was not measured.`
              : gt`Killed for lack of memory. ${{ count: oomKills.agents }} from agents.`
        }
      />
    </StatsGrid>
  );
}

function TurnFigures({ usage }: { usage: WorkloadUsage }) {
  const gt = useGT();
  const locale = useFormattingLocale();
  const cost = useCost();
  return (
    <StatsGrid>
      <StatBlock
        label={gt`Agent turns`}
        value={formatCount(usage.turns, locale)}
        tooltip={gt`Turns that ended in this window.`}
      />
      <StatBlock
        label={gt`Not completed`}
        value={formatCount(usage.turns - usage.outcomes.completed, locale)}
      />
      <StatBlock
        label={gt({ context: "language model tokens" })`Tokens`}
        value={formatTokens(totalTokens(usage.tokens), locale)}
      />
      <StatBlock
        label={gt`Estimated API cost`}
        value={cost(usage)}
        tooltip={gt`Approximately what these tokens cost at API prices. It is not a bill.`}
      />
    </StatsGrid>
  );
}

function StarvedPeriod({
  environmentId,
  episode,
}: {
  environmentId: EnvironmentId;
  episode: WorkloadEpisode;
}) {
  const gt = useGT();
  const m = useMessages();
  const periodLabel = usePeriodLabel();
  const stall = worstStall(episode);
  const kills = killCount(episode.oomKills) ?? 0;
  const facts = [
    ...(stall === null
      ? []
      : [
          episode.spansGap
            ? gt`Work waited ${{ percent: stall }}% of the time on average`
            : gt`Work waited up to ${{ percent: stall }}% of the time`,
        ]),
    ...(episode.lowestAvailableMemoryBytes === null
      ? []
      : [
          gt`${{ memory: formatBytes(episode.lowestAvailableMemoryBytes) }} memory free at the lowest`,
        ]),
    ...(episode.highestSwapUsedBytes === null || episode.highestSwapUsedBytes === 0
      ? []
      : [gt`${{ swap: formatBytes(episode.highestSwapUsedBytes) }} swap used at the highest`]),
  ];
  const summaryLine = (
    <span className="min-w-0 flex-1 space-y-0.5">
      <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <span className="text-xs font-medium text-foreground tabular-nums">
          {periodLabel(episode)}
        </span>
        {episode.spansGap ? null : (
          <span className="text-xs text-muted-foreground tabular-nums">
            {formatDuration(episode.endedAt - episode.startedAt, m)}
          </span>
        )}
        {episode.causes.map((cause) => (
          <Badge key={cause} variant="warning" size="sm">
            {workloadCauseLabel(cause, m)}
          </Badge>
        ))}
        {kills === 0 ? null : (
          <Badge variant="error" size="sm">
            {gt`${{ count: kills }} killed`}
          </Badge>
        )}
      </span>
      <span className="block text-xs text-muted-foreground">{facts.join(" · ")}</span>
    </span>
  );
  if (episode.spansGap)
    return (
      <li className="flex gap-2 px-4 py-2 sm:px-5">
        <span aria-hidden className="size-3.5 shrink-0" />
        {summaryLine}
      </li>
    );
  return (
    <Collapsible render={<li />}>
      <CollapsibleTrigger className="group flex w-full items-start gap-2 px-4 py-2 text-left outline-none hover:bg-muted/30 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring sm:px-5">
        <ChevronRightIcon
          aria-hidden
          className="mt-px size-3.5 shrink-0 text-muted-foreground transition-transform duration-150 group-data-panel-open:rotate-90 motion-reduce:transition-none"
        />
        {summaryLine}
      </CollapsibleTrigger>
      <CollapsiblePanel>
        <div className="space-y-3 pt-1 pb-3 ps-9.5 pe-4 text-xs sm:ps-10.5 sm:pe-5">
          <PeriodAgents environmentId={environmentId} episode={episode} />
          <PeriodTurns environmentId={environmentId} episode={episode} />
        </div>
      </CollapsiblePanel>
    </Collapsible>
  );
}

function PeriodAgents({
  environmentId,
  episode: { heaviestAgents, otherAgentsMemoryBytes },
}: {
  environmentId: EnvironmentId;
  episode: WorkloadEpisode;
}) {
  const gt = useGT();
  if (heaviestAgents.length === 0 && otherAgentsMemoryBytes === null)
    return (
      <p className="text-muted-foreground">
        <T>No running agents were recorded.</T>
      </p>
    );
  return (
    <div>
      <h4 className="font-medium text-foreground">
        <T>Largest agents, at their peak</T>
      </h4>
      <ul className="mt-1 space-y-1">
        {heaviestAgents.map((agent, index) => (
          <li
            key={agent.threadId ?? `${agent.agent}:${index}`}
            className="flex min-w-0 items-baseline gap-3"
          >
            <span className="min-w-0 flex-1 truncate *:max-w-full">
              <ThreadName
                environmentId={environmentId}
                threadId={agent.threadId}
                agent={agent.agent}
              />
            </span>
            <span className="shrink-0 text-muted-foreground tabular-nums">
              {[
                hostPressureAgentUsage(gt, agent, "memory"),
                ...(agent.cpuCores === null ? [] : [hostPressureAgentUsage(gt, agent, "cpu")]),
              ].join(" · ")}
            </span>
          </li>
        ))}
        {otherAgentsMemoryBytes === null ? null : (
          <li className="flex min-w-0 items-baseline gap-3 text-muted-foreground">
            <span className="min-w-0 flex-1">
              <T>Other work started by agents</T>
            </span>
            <span className="shrink-0 tabular-nums">{formatBytes(otherAgentsMemoryBytes)}</span>
          </li>
        )}
      </ul>
    </div>
  );
}

function PeriodTurns({
  environmentId,
  episode: { turns, moreTurns },
}: {
  environmentId: EnvironmentId;
  episode: WorkloadEpisode;
}) {
  const gt = useGT();
  if (turns.length === 0)
    return (
      <p className="text-muted-foreground">
        <T>No turns that have ended were running at the time.</T>
      </p>
    );
  return (
    <div>
      <h4 className="font-medium text-foreground">
        <T>Turns running at the time</T>
      </h4>
      <p className="text-muted-foreground">
        <T>Tokens and cost are for the whole turn, not only for this period.</T>
      </p>
      <ul className="mt-1 space-y-2">
        {turns.map((turn) => (
          <TurnRow
            key={`${turn.threadId}:${turn.startedAt}`}
            environmentId={environmentId}
            turn={turn}
          />
        ))}
      </ul>
      {moreTurns === 0 ? null : (
        <p className="mt-2 text-muted-foreground">
          {gt`${plural(
            { count: moreTurns },
            {
              one: part`${{ count: moreTurns }} more turn is not listed.`,
              other: part`${{ count: moreTurns }} more turns are not listed.`,
            },
          )}`}
        </p>
      )}
    </div>
  );
}

function TurnRow({ environmentId, turn }: { environmentId: EnvironmentId; turn: WorkloadTurn }) {
  const gt = useGT();
  const m = useMessages();
  const locale = useFormattingLocale();
  const time = useDayTime();
  const periodLabel = usePeriodLabel();
  const cost = useCost();
  const agent = driverLabel(turn.driver);
  const tokens =
    turn.tokens === null
      ? turn.usageComplete
        ? null
        : gt`tokens not reported`
      : turn.usageComplete
        ? gt`${{ tokens: formatTokens(totalTokens(turn.tokens), locale) }} tokens`
        : gt`${{ tokens: formatTokens(totalTokens(turn.tokens), locale) }} tokens reported, some missing`;
  return (
    <li className="min-w-0">
      <div className="flex min-w-0 items-center gap-2">
        <span className="min-w-0 truncate *:max-w-full">
          <ThreadName environmentId={environmentId} threadId={turn.threadId} agent={agent} />
        </span>
        <Badge variant={turn.status === "completed" ? "secondary" : "error"} size="sm">
          {statusLabel(turn.status, m)}
        </Badge>
        {turn.oomKilled ? (
          <Badge variant="error" size="sm">
            <T>Out of memory</T>
          </Badge>
        ) : null}
      </div>
      <p className="text-muted-foreground tabular-nums">
        {[
          turn.model ?? agent,
          turn.recovered
            ? gt`started ${{ start: time(turn.startedAt) }}, found unfinished ${{ end: time(turn.completedAt) }}`
            : periodLabel({
                startedAt: turn.startedAt,
                endedAt: turn.completedAt,
                spansGap: false,
              }),
          ...(tokens === null ? [] : [tokens]),
          ...(turn.tokens === null
            ? []
            : [
                cost({
                  estimatedCostUsd: turn.estimatedCostUsd,
                  unpricedTurns: turn.costSource === "unpriced" ? 1 : 0,
                }),
              ]),
        ].join(" · ")}
      </p>
    </li>
  );
}

function KillRow({ environmentId, kill }: { environmentId: EnvironmentId; kill: WorkloadKill }) {
  const gt = useGT();
  const m = useMessages();
  const periodLabel = usePeriodLabel();
  const reason = workloadKillReason(kill, m);
  return (
    <li className="space-y-0.5 px-4 py-2 text-xs sm:px-5">
      <p className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <span className="font-medium text-foreground tabular-nums">{periodLabel(kill)}</span>
        <Badge variant="error" size="sm">
          {gt`${{ count: killCount(kill.oomKills) ?? 0 }} killed`}
        </Badge>
      </p>
      {kill.agents.map((agent, index) => (
        <p
          key={agent.threadId ?? `${agent.agent}:${index}`}
          className="flex min-w-0 flex-wrap gap-x-2 text-muted-foreground"
        >
          <span className="max-w-full min-w-0 truncate *:max-w-full">
            <ThreadName
              environmentId={environmentId}
              threadId={agent.threadId}
              agent={agent.agent}
              shared={false}
            />
          </span>
          <span>{workloadKilledAgentLabel(agent, m)}</span>
        </p>
      ))}
      {kill.oomKills.agents === 0 ? (
        <p className="text-muted-foreground">
          <T>Not from an agent.</T>
        </p>
      ) : null}
      {reason === null ? null : <p className="text-muted-foreground">{reason}</p>}
    </li>
  );
}

function TurnUsage({ usage }: { usage: WorkloadUsage }) {
  const gt = useGT();
  const m = useMessages();
  const locale = useFormattingLocale();
  const cost = useCost();
  const { outcomes } = usage;
  const endings = [
    ...(["completed", "interrupted", "failed", "cancelled"] as const).map((status) => ({
      label: statusLabel(status, m),
      count: outcomes[status],
    })),
    { label: gt`Out of memory`, count: outcomes.oomKilled },
  ].filter(({ count }) => count > 0);
  return (
    <div className="py-3">
      <ListHeading>{gt`How turns ended`}</ListHeading>
      <ul className="flex flex-wrap gap-x-4 gap-y-1 px-4 text-xs text-muted-foreground sm:px-5">
        {endings.map(({ label, count }) => (
          <li key={label}>
            {label}{" "}
            <span className="font-medium text-foreground tabular-nums">
              {formatCount(count, locale)}
            </span>
          </li>
        ))}
      </ul>
      {usage.topModels.length === 0 ? null : (
        <div className="mt-3 border-y border-border/60">
          <DiagnosticsTable
            headers={[
              gt({ context: "language model" })`Model`,
              gt`Agent turns`,
              gt({ context: "language model tokens" })`Tokens`,
              gt`Estimated API cost`,
            ]}
            minTableWidth="min-w-[480px]"
          >
            {usage.topModels.map((entry) => (
              <tr key={`${entry.driver}:${entry.model}`}>
                <td className="px-4 py-2 sm:pl-5">
                  <span className="text-foreground">
                    {entry.model ?? <T context="language model">Unknown model</T>}
                  </span>{" "}
                  <span className="text-muted-foreground">{driverLabel(entry.driver)}</span>
                </td>
                <td className="px-4 py-2 font-mono tabular-nums">
                  {formatCount(entry.turns, locale)}
                </td>
                <td className="px-4 py-2 font-mono tabular-nums">
                  {formatTokens(totalTokens(entry.tokens), locale)}
                </td>
                <td className="px-4 py-2 font-mono tabular-nums whitespace-nowrap sm:pr-5">
                  {cost(entry)}
                </td>
              </tr>
            ))}
          </DiagnosticsTable>
        </div>
      )}
      <div className="space-y-0.5 px-4 pt-3 text-xs text-muted-foreground sm:px-5">
        {usage.unpricedTurns === 0 ? null : (
          <p>
            {gt`${plural(
              { count: usage.unpricedTurns },
              {
                one: part`${{ count: usage.unpricedTurns }} turn has no known price and is not in the cost.`,
                other: part`${{ count: usage.unpricedTurns }} turns have no known price and are not in the cost.`,
              },
            )}`}
          </p>
        )}
        {usage.incompleteTurns === 0 ? null : (
          <p>
            {gt`${plural(
              { count: usage.incompleteTurns },
              {
                one: part`${{ count: usage.incompleteTurns }} turn did not report all of its tokens.`,
                other: part`${{ count: usage.incompleteTurns }} turns did not report all of their tokens.`,
              },
            )}`}
          </p>
        )}
        <p>
          <T>
            Covers turns run by T3 Code. Usage also counts work done outside it, so its totals
            differ.
          </T>
        </p>
      </div>
    </div>
  );
}

/** A link to the thread, or what ran there when the thread is shared, deleted or unknown. */
function ThreadName({
  environmentId,
  threadId,
  agent,
  shared = true,
}: {
  environmentId: EnvironmentId;
  threadId: ThreadId | null;
  agent: string;
  /** Whether to say that several threads share the process. */
  shared?: boolean;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const threadRef = threadId === null ? null : scopeThreadRef(environmentId, threadId);
  const thread = useQuietThreadShell(threadRef);
  if (threadRef === null || thread === null)
    return <bdi>{threadRef === null && shared ? gt`${{ agent }} (shared)` : agent}</bdi>;
  return (
    <InlineButton
      onClick={() =>
        void navigate({
          to: "/$environmentId/$threadId",
          params: buildThreadRouteParams(threadRef),
        })
      }
    >
      <span dir={textDirection(thread.title)} className="truncate">
        {thread.title}
      </span>
    </InlineButton>
  );
}

function useDayTime() {
  const m = useMessages();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  return (epochMs: number) =>
    formatDayAwareTimestamp(
      new Date(epochMs).toISOString(),
      timestampFormat,
      undefined,
      undefined,
      m,
    );
}

/** Names the day once: a period starts at most a day before it ends. */
function usePeriodLabel() {
  const m = useMessages();
  const dayTime = useDayTime();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  return (period: Parameters<typeof workloadPeriodLabel>[0]) =>
    workloadPeriodLabel(
      period,
      (epochMs) =>
        epochMs === period.startedAt
          ? dayTime(epochMs)
          : formatShortTimestamp(new Date(epochMs).toISOString(), timestampFormat),
      m,
    );
}

function useCost() {
  const gt = useGT();
  const locale = useFormattingLocale();
  return (usage: Pick<WorkloadUsage, "estimatedCostUsd" | "unpricedTurns">) =>
    usage.estimatedCostUsd === 0 && usage.unpricedTurns > 0
      ? gt({ context: "no price is known for a language model" })`unpriced`
      : formatUsd(usage.estimatedCostUsd, locale);
}

/** The whole machine, or only the agents where that is all there is; null when not measured. */
function killCount({ machine, agents }: WorkloadOomKills): number | null {
  return machine ?? agents;
}

function worstStall({ causes, worstStall: stalls }: WorkloadEpisode): number | null {
  const measured = causes.flatMap((cause) => stalls[cause] ?? []);
  return measured.length === 0 ? null : Math.round(Math.max(...measured) * 100);
}

function totalTokens(tokens: UsageTokenTotals): number {
  return (
    tokens.uncachedInputTokens +
    tokens.cachedInputTokens +
    tokens.cacheCreationTokens +
    tokens.outputTokens
  );
}

function driverLabel(driver: ProviderDriverKind): string {
  return PROVIDER_DISPLAY_NAMES[driver] ?? formatProviderDriverKindLabel(driver);
}

function statusLabel(status: WorkloadTurnStatus, resolve: MessageResolver): string {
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
