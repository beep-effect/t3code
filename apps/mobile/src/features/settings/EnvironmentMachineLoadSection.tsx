import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { resolveUsageAccess } from "@t3tools/client-runtime/state/usage-access";
import {
  WORKLOAD_WINDOWS_MS,
  workloadAccess,
  workloadCauseLabel,
  workloadCost,
  workloadEndings,
  workloadKilledAgentLabel,
  workloadKillReason,
  workloadPeriodLabel,
  workloadReport,
  workloadTokens,
  workloadTokenTotal,
  workloadTurnStatusLabel,
  workloadUnavailable,
  workloadWindowLabel,
} from "@t3tools/client-runtime/workload-summary";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { PROVIDER_DISPLAY_NAMES } from "@t3tools/contracts/model";
import {
  WORKLOAD_WINDOW_MAX_MS,
  type WorkloadCause,
  type WorkloadEpisode,
  type WorkloadKill,
  type WorkloadModelUsage,
  type WorkloadOomKills,
  type WorkloadSummary,
  type WorkloadTurn,
} from "@t3tools/contracts/resourceTelemetry";
import type { UsageTokenTotals } from "@t3tools/contracts/usage";
import { formatBytes } from "@t3tools/shared/formatBytes";
import { formatCount, formatPercent, formatTokens } from "@t3tools/shared/usageFormat";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg, part, plural, useGT, useMessages } from "gt-react-native";
import { type ReactNode, useState } from "react";
import { Pressable, View } from "react-native";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListRowLayout } from "../../components/ui/ListRowLayout";
import { RowPressable } from "../../components/ui/RowPressable";
import { SegmentedControl } from "../../components/ui/SegmentedControl";
import { useFormattingLocale } from "../../i18n/formattingLocale";
import type { MessageResolver } from "../../i18n/messages";
import { useQuietThreadShell } from "../../state/entities";
import { environmentPresentations } from "../../state/presentation";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { environmentSession } from "../../state/session";
import { hostPressureAgentUsage } from "../home/hostPressureAgentUsage";
import { useOpenWorkspaceDetail } from "../layout/useOpenWorkspaceDetail";
import { ProblemRow } from "./components/ProblemRow";
import { SettingsSection } from "./components/SettingsSection";

const FIRST_ROWS = 5;
const STALLS: ReadonlyArray<WorkloadCause> = ["memory", "agentsMemory", "cpu", "io"];

/** When the machine ran short, and what T3 Code was running at the time. */
export function EnvironmentMachineLoadSection({
  environmentId,
  supported,
}: {
  readonly environmentId: EnvironmentId;
  /** The environment's `workloadHistory` capability. */
  readonly supported: boolean | undefined;
}) {
  const gt = useGT();
  const messages = useMessages();
  const locale = useFormattingLocale();
  const presentation = useAtomValue(environmentPresentations.presentationAtom(environmentId));
  const sessionResult = useAtomValue(environmentSession.sessionStateAtom(environmentId));
  const connectionPhase = presentation?.connection.phase ?? "offline";
  const access = workloadAccess(
    supported,
    resolveUsageAccess(
      {
        connectionPhase,
        session: AsyncResult.getOrElse(sessionResult, () => null),
        hasSessionError: sessionResult._tag === "Failure",
      },
      messages,
    ),
    messages,
  );
  const [windowMs, setWindowMs] = useState(WORKLOAD_WINDOW_MAX_MS);
  const query = useEnvironmentQuery(
    access.canRead
      ? serverEnvironment.workloadSummary({
          environmentId,
          input: { windowMs },
        })
      : null,
  );
  // Each window is its own query, so keep the last answer until the next one arrives.
  const [latest, setLatest] = useState(query.data);
  if (query.data !== null && query.data !== latest) setLatest(query.data);
  const summary = access.canRead ? latest : null;
  const unavailable = workloadUnavailable(access, connectionPhase, summary !== null, messages);
  const time = (epochMs: number) => periodTime(epochMs, summary?.generatedAt ?? epochMs, locale);

  return (
    <>
      <SettingsSection
        title={gt`Machine load`}
        footer={gt`Covers turns run by ${{ product: "T3 Code" }}. The Usage page also counts work outside it, so the totals differ.`}
      >
        {unavailable !== null ? (
          <Text textRole="footnote" className="p-4 text-foreground-muted">
            {unavailable}
          </Text>
        ) : (
          <View className="px-4 py-3">
            <SegmentedControl
              variant="card"
              options={WORKLOAD_WINDOWS_MS.map((value) => ({
                value,
                label: workloadWindowLabel(value, messages),
              }))}
              selected={windowMs}
              onSelect={setWindowMs}
            />
          </View>
        )}
        {unavailable === null && query.error !== null ? (
          <ProblemRow
            title={gt`Could not read the machine load`}
            reason={query.error}
            retry={query.refresh}
          />
        ) : null}
        {summary !== null ? (
          <Overview summary={summary} time={time} />
        ) : unavailable === null && query.error === null ? (
          <ListRowLayout label={gt`Loading…`} accessory={<AppActivityIndicator />} />
        ) : null}
      </SettingsSection>
      {summary !== null ? (
        <>
          <PeriodSection title={gt`Starved periods`} unlisted={summary.moreEpisodes}>
            {summary.episodes.map((episode) => (
              <EpisodeRow
                key={episode.startedAt}
                environmentId={environmentId}
                episode={episode}
                time={time}
              />
            ))}
          </PeriodSection>
          <PeriodSection title={gt`Out-of-memory kills`} unlisted={summary.moreKills}>
            {summary.kills.map((kill) => (
              <KillRow key={kill.startedAt} environmentId={environmentId} kill={kill} time={time} />
            ))}
          </PeriodSection>
          {summary.usage.topModels.length > 0 ? (
            <SettingsSection title={gt`Top models`}>
              {summary.usage.topModels.map((model) => (
                <ModelRow key={`${model.driver}:${model.model}`} usage={model} />
              ))}
            </SettingsSection>
          ) : null}
        </>
      ) : null}
    </>
  );
}

function Overview({
  summary,
  time,
}: {
  readonly summary: WorkloadSummary;
  readonly time: (epochMs: number) => string;
}) {
  const gt = useGT();
  const messages = useMessages();
  const locale = useFormattingLocale();
  const {
    averageCpuUtilization,
    lowestAvailableMemoryBytes,
    oomKills,
    starvedMinutes,
    totalMemoryBytes,
    usage,
  } = summary;
  const report = workloadReport(summary, { bytes: formatBytes, time }, messages);
  const measured = (value: number | null) =>
    value === null ? gt`Not measured` : formatCount(value, locale);
  return (
    <>
      <View className="gap-1 p-4">
        <Text textRole="body">{report.headline}</Text>
        {report.notes.map((note) => (
          <Text key={note} textRole="footnote" className="text-foreground-muted">
            {note}
          </Text>
        ))}
      </View>
      {report.state !== "empty" ? (
        <>
          <ListRowLayout
            label={gt`Starved minutes`}
            description={gt`Time when work waited because memory, CPU or storage ran short.`}
            detail={measured(starvedMinutes)}
          />
          <ListRowLayout
            label={gt`Lowest free memory`}
            {...(lowestAvailableMemoryBytes === null || totalMemoryBytes === null
              ? {}
              : {
                  description: gt`Of ${{ total: formatBytes(totalMemoryBytes) }} in this machine.`,
                })}
            detail={
              lowestAvailableMemoryBytes === null
                ? gt`Not measured`
                : formatBytes(lowestAvailableMemoryBytes)
            }
          />
          <ListRowLayout
            label={gt`Average CPU`}
            detail={
              averageCpuUtilization === null
                ? gt`Not measured`
                : formatPercent(averageCpuUtilization, 0, locale)
            }
          />
          <ListRowLayout
            label={gt`Out-of-memory kills`}
            {...(oomKills.agents === null
              ? {}
              : {
                  description: gt`${{ count: formatCount(oomKills.agents, locale) }} from agents`,
                })}
            detail={measured(oomKills.machine)}
          />
        </>
      ) : null}
      {usage.turns > 0 ? (
        <>
          <ListRowLayout
            label={gt`Agent turns`}
            description={gt`Turns that ended in this window.`}
            detail={formatCount(usage.turns, locale)}
          />
          <ListRowLayout
            label={gt`Not completed`}
            detail={formatCount(usage.turns - usage.outcomes.completed, locale)}
          />
          <ListRowLayout
            label={gt`How turns ended`}
            description={workloadEndings(usage, messages)
              .map(({ label, count }) => `${label} ${formatCount(count, locale)}`)
              .join(" · ")}
          />
          <ListRowLayout
            label={gt({ context: "usage view tab" })`Tokens`}
            detail={workloadTokens(usage.tokens, locale, messages)}
          />
          <ListRowLayout
            label={gt`Estimated API cost`}
            description={[
              gt`Approximate, not a bill.`,
              ...(usage.unpricedTurns > 0
                ? [
                    gt`${plural(
                      { count: usage.unpricedTurns },
                      {
                        one: part`${{ count: usage.unpricedTurns }} turn has no known price.`,
                        other: part`${{ count: usage.unpricedTurns }} turns have no known price.`,
                      },
                    )}`,
                  ]
                : []),
              ...(usage.incompleteTurns > 0
                ? [
                    gt`${plural(
                      { count: usage.incompleteTurns },
                      {
                        one: part`${{ count: usage.incompleteTurns }} turn has an incomplete token count.`,
                        other: part`${{ count: usage.incompleteTurns }} turns have an incomplete token count.`,
                      },
                    )}`,
                  ]
                : []),
            ].join(" ")}
            detail={workloadCost(usage, locale, messages)}
          />
        </>
      ) : null}
    </>
  );
}

function PeriodSection({
  title,
  unlisted,
  children,
}: {
  readonly title: string;
  /** Periods the server left out. */
  readonly unlisted: number;
  readonly children: ReadonlyArray<ReactNode>;
}) {
  const gt = useGT();
  const [showAll, setShowAll] = useState(false);
  if (children.length === 0) return null;
  const count = showAll ? 0 : children.length - FIRST_ROWS;
  return (
    <SettingsSection
      title={title}
      separated
      {...(unlisted > 0
        ? {
            footer: gt`${plural({ count: unlisted }, { one: part`${{ count: unlisted }} more is not listed.`, other: part`${{ count: unlisted }} more are not listed.` })}`,
          }
        : {})}
    >
      {count > 0 ? children.slice(0, FIRST_ROWS) : children}
      {count > 0 ? (
        <ListActionRow
          icon="chevron.down"
          label={gt`${plural({ count }, { one: part`Show ${{ count }} more`, other: part`Show ${{ count }} more` })}`}
          onPress={() => setShowAll(true)}
        />
      ) : null}
    </SettingsSection>
  );
}

function EpisodeRow({
  environmentId,
  episode,
  time,
}: {
  readonly environmentId: EnvironmentId;
  readonly episode: WorkloadEpisode;
  readonly time: (epochMs: number) => string;
}) {
  const gt = useGT();
  const messages = useMessages();
  const locale = useFormattingLocale();
  const [expanded, setExpanded] = useState(false);
  const kills = killCount(episode.oomKills, messages);
  const stalls = STALLS.flatMap((resource) => {
    const share = episode.worstStall[resource];
    return share === null
      ? []
      : [`${workloadCauseLabel(resource, messages)} ${formatPercent(share, 0, locale)}`];
  });
  return (
    <View>
      <RowPressable
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        onPress={() => setExpanded((value) => !value)}
        className="bg-grouped-card"
      >
        <ListRowLayout
          label={workloadPeriodLabel(episode, time, messages)}
          description={[
            ...episode.causes.map((cause) => workloadCauseLabel(cause, messages)),
            ...(kills === null ? [] : [kills]),
          ].join(" · ")}
          accessory={
            <SymbolView
              name="chevron.down"
              size={12}
              tintColorClassName="accent-icon-subtle"
              type="monochrome"
              style={{ transform: [{ rotate: expanded ? "180deg" : "0deg" }] }}
            />
          }
        />
      </RowPressable>
      {expanded ? (
        <View className="gap-3 px-4 pb-4">
          {stalls.length > 0 ? (
            <Fact
              label={
                episode.spansGap
                  ? gt`Average share of time stalled`
                  : gt`Worst share of time stalled`
              }
              value={stalls.join(" · ")}
            />
          ) : null}
          {episode.lowestAvailableMemoryBytes !== null ? (
            <Fact
              label={gt`Lowest free memory`}
              value={formatBytes(episode.lowestAvailableMemoryBytes)}
            />
          ) : null}
          {episode.highestSwapUsedBytes !== null ? (
            <Fact label={gt`Highest swap use`} value={formatBytes(episode.highestSwapUsedBytes)} />
          ) : null}
          {episode.heaviestAgents.length > 0 || episode.otherAgentsMemoryBytes !== null ? (
            <Details title={gt`Largest agents`}>
              {episode.heaviestAgents.map((agent, index) => (
                <ThreadFact
                  // oxlint-disable-next-line react/no-array-index-key -- one thread can run two processes of one agent
                  key={`${agent.threadId}:${agent.agent}:${index}`}
                  environmentId={environmentId}
                  threadId={agent.threadId}
                  agent={agent.agent}
                  {...(agent.threadId === null
                    ? { description: gt`Shared by several threads` }
                    : {})}
                  value={[
                    formatBytes(agent.memoryBytes),
                    ...(agent.cpuCores === null ? [] : [hostPressureAgentUsage(gt, agent, "cpu")]),
                  ].join(" · ")}
                />
              ))}
              {episode.otherAgentsMemoryBytes !== null ? (
                <Fact
                  label={gt`Other work started by agents`}
                  value={formatBytes(episode.otherAgentsMemoryBytes)}
                />
              ) : null}
            </Details>
          ) : null}
          {episode.turns.length > 0 ? (
            <Details
              title={gt`Turns running at the time`}
              note={gt`Tokens and cost are for the whole turn, not only for this period.`}
            >
              {episode.turns.map((turn) => (
                <ThreadFact
                  key={`${turn.threadId}:${turn.startedAt}`}
                  environmentId={environmentId}
                  threadId={turn.threadId}
                  agent={PROVIDER_DISPLAY_NAMES[turn.driver] ?? turn.driver}
                  description={turnDescription(turn, locale, messages)}
                />
              ))}
              {episode.moreTurns > 0 ? (
                <Text textRole="footnote" className="text-foreground-muted">
                  {gt`${plural({ count: episode.moreTurns }, { one: part`${{ count: episode.moreTurns }} more turn is not listed.`, other: part`${{ count: episode.moreTurns }} more turns are not listed.` })}`}
                </Text>
              ) : null}
            </Details>
          ) : episode.spansGap ? null : (
            <Text textRole="footnote" className="text-foreground-muted">
              {gt`No turns that have ended were running at the time.`}
            </Text>
          )}
        </View>
      ) : null}
    </View>
  );
}

function KillRow({
  environmentId,
  kill,
  time,
}: {
  readonly environmentId: EnvironmentId;
  readonly kill: WorkloadKill;
  readonly time: (epochMs: number) => string;
}) {
  const gt = useGT();
  const messages = useMessages();
  const lines = [
    killCount(kill.oomKills, messages),
    workloadKillReason(kill, messages),
    kill.oomKills.agents === 0 ? gt`Not from an agent.` : null,
  ];
  return (
    <View className="gap-3 p-4">
      <View className="gap-1">
        <Text textRole="body">{workloadPeriodLabel(kill, time, messages)}</Text>
        {lines.map((line) =>
          line === null ? null : (
            <Text key={line} textRole="footnote" className="text-foreground-muted">
              {line}
            </Text>
          ),
        )}
      </View>
      {kill.agents.map((agent, index) => (
        <ThreadFact
          // oxlint-disable-next-line react/no-array-index-key -- one thread can run two processes of one agent
          key={`${agent.threadId}:${agent.agent}:${index}`}
          environmentId={environmentId}
          threadId={agent.threadId}
          agent={agent.agent}
          description={workloadKilledAgentLabel(agent, messages)}
        />
      ))}
    </View>
  );
}

function ModelRow({ usage }: { readonly usage: WorkloadModelUsage }) {
  const gt = useGT();
  const messages = useMessages();
  const locale = useFormattingLocale();
  return (
    <ListRowLayout
      label={usage.model ?? PROVIDER_DISPLAY_NAMES[usage.driver] ?? usage.driver}
      description={[
        gt`${plural({ count: usage.turns }, { one: part`${{ count: usage.turns }} turn`, other: part`${{ count: usage.turns }} turns` })}`,
        ...(usage.tokens === null ? [] : [tokenLabel(usage.tokens, locale, messages)]),
        // Without a cost, "Unpriced" stands in its place.
        ...(usage.unpricedTurns > 0 && usage.estimatedCostUsd > 0
          ? [gt`${{ count: usage.unpricedTurns }} unpriced`]
          : []),
      ].join(" · ")}
      detail={workloadCost(usage, locale, messages)}
    />
  );
}

function Details({
  title,
  note,
  children,
}: {
  readonly title: string;
  readonly note?: string;
  readonly children: ReactNode;
}) {
  return (
    <View className="gap-2">
      <View>
        <Text textRole="footnote" className="font-t3-medium">
          {title}
        </Text>
        {note ? (
          <Text textRole="footnote" className="text-foreground-muted">
            {note}
          </Text>
        ) : null}
      </View>
      {children}
    </View>
  );
}

/** Opens the thread. One this device no longer knows goes by its agent's name. */
function ThreadFact({
  environmentId,
  threadId,
  agent,
  ...fact
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId | null;
  readonly agent: string;
  readonly description?: string;
  readonly value?: string;
}) {
  const thread = useQuietThreadShell(
    threadId === null ? null : scopeThreadRef(environmentId, threadId),
  );
  const openDetail = useOpenWorkspaceDetail();
  if (thread === null) return <Fact label={agent} {...fact} />;
  return (
    <Pressable
      accessibilityRole="link"
      hitSlop={6}
      className="active:opacity-60"
      onPress={() =>
        openDetail({
          name: "Thread",
          params: { environmentId: String(environmentId), threadId: String(thread.id) },
        })
      }
    >
      <Fact link label={thread.title} {...fact} />
    </Pressable>
  );
}

function Fact({
  label,
  link = false,
  description,
  value,
}: {
  readonly label: string;
  readonly link?: boolean;
  readonly description?: string;
  readonly value?: string;
}) {
  return (
    <View className="flex-row gap-3">
      <View className="min-w-0 flex-1">
        <Text textRole="footnote" className={link ? "text-primary-text" : undefined}>
          {label}
        </Text>
        {description ? (
          <Text textRole="footnote" className="text-foreground-muted">
            {description}
          </Text>
        ) : null}
      </View>
      {value ? (
        <Text textRole="footnote" className="max-w-[60%] text-right text-foreground-muted">
          {value}
        </Text>
      ) : null}
    </View>
  );
}

function killCount(kills: WorkloadOomKills, resolve: MessageResolver): string | null {
  const count = kills.machine ?? kills.agents ?? 0;
  return count === 0
    ? null
    : resolve(
        msg`${plural(
          { count },
          {
            one: part`${{ count }} process was killed for lack of memory.`,
            other: part`${{ count }} processes were killed for lack of memory.`,
          },
        )}`,
      );
}

function turnDescription(turn: WorkloadTurn, locale: string, resolve: MessageResolver): string {
  return [
    ...(turn.model === null ? [] : [turn.model]),
    turn.oomKilled
      ? resolve(msg("Stopped after an out-of-memory kill"))
      : workloadTurnStatusLabel(turn.status, resolve),
    // Its end time is when it was found, which can be long after it stopped.
    ...(turn.recovered ? [resolve(msg("Found unfinished after a restart"))] : []),
    ...(turn.tokens === null
      ? []
      : [
          tokenLabel(turn.tokens, locale, resolve),
          workloadCost(
            { ...turn, unpricedTurns: turn.costSource === "unpriced" ? 1 : 0 },
            locale,
            resolve,
          ),
        ]),
    ...(turn.usageComplete ? [] : [resolve(msg("Incomplete token count"))]),
  ].join(" · ");
}

function tokenLabel(totals: UsageTokenTotals, locale: string, resolve: MessageResolver): string {
  const count = workloadTokenTotal(totals);
  const tokens = formatTokens(count, locale);
  return resolve(
    msg`${plural({ count }, { one: part`${{ tokens }} token`, other: part`${{ tokens }} tokens` })}`,
  );
}

/** A window of 24 hours reaches into yesterday, whose times carry their weekday. */
function periodTime(epochMs: number, now: number, locale: string): string {
  const date = new Date(epochMs);
  return date.toLocaleString(locale, {
    hour: "numeric",
    minute: "2-digit",
    ...(date.toDateString() === new Date(now).toDateString() ? {} : { weekday: "short" }),
  });
}
