import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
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
import * as Atom from "effect/reactivity/Atom";
import { msg, part, plural } from "gt-i18n";
import { Text, View } from "nitro-ui-renderer";
import { type ReactNode, useState } from "react";

import { type MessageResolver, useFormattingLocale, useMessages } from "../../i18n/messages.ts";
import { openAppLink } from "../../navigation/rootNavigation.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { formatQueryError } from "../../state/forge.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { environmentSession, serverEnvironment } from "../../state/server.ts";
import { environmentThreadShells } from "../../state/threads.ts";
import { ActivityIndicator } from "../../ui/ActivityIndicator.tsx";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { SegmentedControl } from "../../ui/SegmentedControl.tsx";
import { useTheme } from "../../ui/theme.ts";
import { hostPressureAgentUsage } from "../home/hostPressureAgentUsage.ts";
import { ActionRow, TextBlock } from "./controls.tsx";
import { ProblemRow } from "./ProblemRow.tsx";

const NO_SUMMARY = Atom.make(AsyncResult.initial<never, never>(false)).pipe(
  Atom.withLabel("nitro:environment-machine-load:none"),
);
const NO_THREAD = Atom.make(null).pipe(Atom.withLabel("nitro:environment-machine-load:no-thread"));
/** An atom, because on iOS the page's list reuses this section's cell once it is scrolled away. */
const windowAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make<number>(WORKLOAD_WINDOW_MAX_MS).pipe(
    Atom.keepAlive,
    Atom.withLabel(`nitro:environment-machine-load:window:${environmentId}`),
  ),
);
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
  const m = useMessages();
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
      m,
    ),
    m,
  );
  const windowMs = useAtomValue(windowAtom(environmentId));
  const summaryAtom = access.canRead
    ? serverEnvironment.workloadSummary({
        environmentId,
        input: { windowMs },
      })
    : NO_SUMMARY;
  const result = useAtomValue(summaryAtom);
  const refresh = useAtomRefresh(summaryAtom);
  // A failed refresh keeps the last good answer.
  const data = AsyncResult.getOrElse(result, () => null);
  // Each window is its own query, so keep the last answer until the next one arrives.
  const [latest, setLatest] = useState(data);
  if (data !== null && data !== latest) setLatest(data);
  const summary = access.canRead ? latest : null;
  const unavailable = workloadUnavailable(access, connectionPhase, summary !== null, m);
  const error = result._tag === "Failure" ? formatQueryError(result.cause, m) : null;
  const time = (epochMs: number) => periodTime(epochMs, summary?.generatedAt ?? epochMs, locale);

  return (
    <>
      <GroupedSection
        title={m(msg("Machine load"))}
        footer={m(
          msg`Covers turns run by ${{ product: "T3 Code" }}. The Usage page also counts work outside it, so the totals differ.`,
        )}
      >
        {unavailable !== null ? (
          <TextBlock lines={[unavailable]} />
        ) : (
          <View layout={{ paddingLeft: 14, paddingRight: 14, paddingTop: 12, paddingBottom: 12 }}>
            <SegmentedControl
              compact
              options={WORKLOAD_WINDOWS_MS.map((value) => ({
                value,
                label: workloadWindowLabel(value, m),
              }))}
              selected={windowMs}
              onSelect={(value) => appAtomRegistry.set(windowAtom(environmentId), value)}
            />
          </View>
        )}
        {unavailable === null && error !== null ? (
          <ProblemRow
            title={m(msg("Could not read the machine load"))}
            reason={error}
            retry={refresh}
          />
        ) : null}
        {summary !== null ? (
          <Overview summary={summary} time={time} />
        ) : unavailable === null && error === null ? (
          <Row title={m(msg("Loading…"))} accessory={<ActivityIndicator />} />
        ) : null}
      </GroupedSection>
      {summary !== null ? (
        <>
          <PeriodSection title={m(msg("Starved periods"))} unlisted={summary.moreEpisodes}>
            {summary.episodes.map((episode) => (
              <EpisodeRow
                key={episode.startedAt}
                environmentId={environmentId}
                episode={episode}
                time={time}
              />
            ))}
          </PeriodSection>
          <PeriodSection title={m(msg("Out-of-memory kills"))} unlisted={summary.moreKills}>
            {summary.kills.map((kill) => (
              <KillRow key={kill.startedAt} environmentId={environmentId} kill={kill} time={time} />
            ))}
          </PeriodSection>
          {summary.usage.topModels.length > 0 ? (
            <GroupedSection title={m(msg("Top models"))}>
              {summary.usage.topModels.map((model) => (
                <ModelRow key={`${model.driver}:${model.model}`} usage={model} />
              ))}
            </GroupedSection>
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
  const m = useMessages();
  const locale = useFormattingLocale();
  const {
    averageCpuUtilization,
    lowestAvailableMemoryBytes,
    oomKills,
    starvedMinutes,
    totalMemoryBytes,
    usage,
  } = summary;
  const report = workloadReport(summary, { bytes: formatBytes, time }, m);
  const measured = (value: number | null) =>
    value === null ? m(msg("Not measured")) : formatCount(value, locale);
  return (
    <>
      <TextBlock title={report.headline} lines={report.notes} />
      {report.state !== "empty" ? (
        <>
          <Row
            title={m(msg("Starved minutes"))}
            line={m(msg("Time when work waited because memory, CPU or storage ran short."))}
            detail={measured(starvedMinutes)}
          />
          <Row
            title={m(msg("Lowest free memory"))}
            {...(lowestAvailableMemoryBytes === null || totalMemoryBytes === null
              ? {}
              : { line: m(msg`Of ${{ total: formatBytes(totalMemoryBytes) }} in this machine.`) })}
            detail={
              lowestAvailableMemoryBytes === null
                ? m(msg("Not measured"))
                : formatBytes(lowestAvailableMemoryBytes)
            }
          />
          <Row
            title={m(msg("Average CPU"))}
            detail={
              averageCpuUtilization === null
                ? m(msg("Not measured"))
                : formatPercent(averageCpuUtilization, 0, locale)
            }
          />
          <Row
            title={m(msg("Out-of-memory kills"))}
            {...(oomKills.agents === null
              ? {}
              : { line: m(msg`${{ count: formatCount(oomKills.agents, locale) }} from agents`) })}
            detail={measured(oomKills.machine)}
          />
        </>
      ) : null}
      {usage.turns > 0 ? (
        <>
          <Row
            title={m(msg("Agent turns"))}
            line={m(msg("Turns that ended in this window."))}
            detail={formatCount(usage.turns, locale)}
          />
          <Row
            title={m(msg("Not completed"))}
            detail={formatCount(usage.turns - usage.outcomes.completed, locale)}
          />
          <Row
            title={m(msg("How turns ended"))}
            line={workloadEndings(usage, m)
              .map(({ label, count }) => `${label} ${formatCount(count, locale)}`)
              .join(" · ")}
          />
          <Row
            title={m(msg({ context: "usage view tab" })`Tokens`)}
            detail={workloadTokens(usage.tokens, locale, m)}
          />
          <Row
            title={m(msg("Estimated API cost"))}
            line={[
              m(msg("Approximate, not a bill.")),
              ...(usage.unpricedTurns > 0
                ? [
                    m(
                      msg`${plural(
                        { count: usage.unpricedTurns },
                        {
                          one: part`${{ count: usage.unpricedTurns }} turn has no known price.`,
                          other: part`${{ count: usage.unpricedTurns }} turns have no known price.`,
                        },
                      )}`,
                    ),
                  ]
                : []),
              ...(usage.incompleteTurns > 0
                ? [
                    m(
                      msg`${plural(
                        { count: usage.incompleteTurns },
                        {
                          one: part`${{ count: usage.incompleteTurns }} turn has an incomplete token count.`,
                          other: part`${{ count: usage.incompleteTurns }} turns have an incomplete token count.`,
                        },
                      )}`,
                    ),
                  ]
                : []),
            ].join(" ")}
            detail={workloadCost(usage, locale, m)}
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
  const m = useMessages();
  const [showAll, setShowAll] = useState(false);
  if (children.length === 0) return null;
  const count = showAll ? 0 : children.length - FIRST_ROWS;
  return (
    <GroupedSection
      title={title}
      separated
      {...(unlisted > 0
        ? {
            footer: m(
              msg`${plural({ count: unlisted }, { one: part`${{ count: unlisted }} more is not listed.`, other: part`${{ count: unlisted }} more are not listed.` })}`,
            ),
          }
        : {})}
    >
      {count > 0 ? children.slice(0, FIRST_ROWS) : children}
      {count > 0 ? (
        <ActionRow
          icon="chevron.down"
          title={m(
            msg`${plural({ count }, { one: part`Show ${{ count }} more`, other: part`Show ${{ count }} more` })}`,
          )}
          onPress={() => setShowAll(true)}
        />
      ) : null}
    </GroupedSection>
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
  const m = useMessages();
  const locale = useFormattingLocale();
  const theme = useTheme();
  const [expanded, setExpanded] = useState(false);
  const kills = killCount(episode.oomKills, m);
  const stalls = STALLS.flatMap((resource) => {
    const share = episode.worstStall[resource];
    return share === null
      ? []
      : [`${workloadCauseLabel(resource, m)} ${formatPercent(share, 0, locale)}`];
  });
  return (
    <View>
      <Pressable onPress={() => setExpanded((value) => !value)}>
        <Row
          title={workloadPeriodLabel(episode, time, m)}
          line={[
            ...episode.causes.map((cause) => workloadCauseLabel(cause, m)),
            ...(kills === null ? [] : [kills]),
          ].join(" · ")}
          accessory={
            <Icon
              name={expanded ? "chevron.up" : "chevron.down"}
              size={12}
              color={theme.iconMuted}
            />
          }
        />
      </Pressable>
      {expanded ? (
        <View layout={{ gap: 12, paddingLeft: 18, paddingRight: 18, paddingBottom: 14 }}>
          {stalls.length > 0 ? (
            <Fact
              label={
                episode.spansGap
                  ? m(msg("Average share of time stalled"))
                  : m(msg("Worst share of time stalled"))
              }
              value={stalls.join(" · ")}
            />
          ) : null}
          {episode.lowestAvailableMemoryBytes !== null ? (
            <Fact
              label={m(msg("Lowest free memory"))}
              value={formatBytes(episode.lowestAvailableMemoryBytes)}
            />
          ) : null}
          {episode.highestSwapUsedBytes !== null ? (
            <Fact
              label={m(msg("Highest swap use"))}
              value={formatBytes(episode.highestSwapUsedBytes)}
            />
          ) : null}
          {episode.heaviestAgents.length > 0 || episode.otherAgentsMemoryBytes !== null ? (
            <Details title={m(msg("Largest agents"))}>
              {episode.heaviestAgents.map((agent, index) => (
                <ThreadFact
                  // oxlint-disable-next-line react/no-array-index-key -- one thread can run two processes of one agent
                  key={`${agent.threadId}:${agent.agent}:${index}`}
                  environmentId={environmentId}
                  threadId={agent.threadId}
                  agent={agent.agent}
                  {...(agent.threadId === null
                    ? { description: m(msg("Shared by several threads")) }
                    : {})}
                  value={[
                    formatBytes(agent.memoryBytes),
                    ...(agent.cpuCores === null ? [] : [hostPressureAgentUsage(m, agent, "cpu")]),
                  ].join(" · ")}
                />
              ))}
              {episode.otherAgentsMemoryBytes !== null ? (
                <Fact
                  label={m(msg("Other work started by agents"))}
                  value={formatBytes(episode.otherAgentsMemoryBytes)}
                />
              ) : null}
            </Details>
          ) : null}
          {episode.turns.length > 0 ? (
            <Details
              title={m(msg("Turns running at the time"))}
              note={m(msg("Tokens and cost are for the whole turn, not only for this period."))}
            >
              {episode.turns.map((turn) => (
                <ThreadFact
                  key={`${turn.threadId}:${turn.startedAt}`}
                  environmentId={environmentId}
                  threadId={turn.threadId}
                  agent={PROVIDER_DISPLAY_NAMES[turn.driver] ?? turn.driver}
                  description={turnDescription(turn, locale, m)}
                />
              ))}
              {episode.moreTurns > 0 ? (
                <Text fontSize={14} color={theme.muted} numberOfLines={0}>
                  {m(
                    msg`${plural({ count: episode.moreTurns }, { one: part`${{ count: episode.moreTurns }} more turn is not listed.`, other: part`${{ count: episode.moreTurns }} more turns are not listed.` })}`,
                  )}
                </Text>
              ) : null}
            </Details>
          ) : episode.spansGap ? null : (
            <Text fontSize={14} color={theme.muted} numberOfLines={0}>
              {m(msg("No turns that have ended were running at the time."))}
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
  const m = useMessages();
  return (
    <View>
      <TextBlock
        title={workloadPeriodLabel(kill, time, m)}
        lines={[
          killCount(kill.oomKills, m),
          workloadKillReason(kill, m),
          kill.oomKills.agents === 0 ? m(msg("Not from an agent.")) : null,
        ]}
      />
      {kill.agents.length > 0 ? (
        <View layout={{ gap: 12, paddingLeft: 18, paddingRight: 18, paddingBottom: 14 }}>
          {kill.agents.map((agent, index) => (
            <ThreadFact
              // oxlint-disable-next-line react/no-array-index-key -- one thread can run two processes of one agent
              key={`${agent.threadId}:${agent.agent}:${index}`}
              environmentId={environmentId}
              threadId={agent.threadId}
              agent={agent.agent}
              description={workloadKilledAgentLabel(agent, m)}
            />
          ))}
        </View>
      ) : null}
    </View>
  );
}

function ModelRow({ usage }: { readonly usage: WorkloadModelUsage }) {
  const m = useMessages();
  const locale = useFormattingLocale();
  return (
    <Row
      title={usage.model ?? PROVIDER_DISPLAY_NAMES[usage.driver] ?? usage.driver}
      line={[
        m(
          msg`${plural({ count: usage.turns }, { one: part`${{ count: usage.turns }} turn`, other: part`${{ count: usage.turns }} turns` })}`,
        ),
        ...(usage.tokens === null ? [] : [tokenLabel(usage.tokens, locale, m)]),
        // Without a cost, "Unpriced" stands in its place.
        ...(usage.unpricedTurns > 0 && usage.estimatedCostUsd > 0
          ? [m(msg`${{ count: usage.unpricedTurns }} unpriced`)]
          : []),
      ].join(" · ")}
      detail={workloadCost(usage, locale, m)}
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
  const theme = useTheme();
  return (
    <View layout={{ gap: 8 }}>
      <View>
        <Text fontSize={14} fontWeight="medium" color={theme.foreground} numberOfLines={0}>
          {title}
        </Text>
        {note === undefined ? null : (
          <Text fontSize={14} color={theme.muted} numberOfLines={0}>
            {note}
          </Text>
        )}
      </View>
      {children}
    </View>
  );
}

function Row({
  title,
  line,
  detail,
  accessory,
}: {
  readonly title: string;
  readonly line?: string;
  readonly detail?: string;
  readonly accessory?: ReactNode;
}) {
  const theme = useTheme();
  return (
    <View layout={{ flexDirection: "row", alignItems: "center", paddingRight: 18 }}>
      <View layout={{ flex: 1 }}>
        <TextBlock title={title} lines={[line]} />
      </View>
      {detail === undefined ? null : (
        <Text fontSize={15} color={theme.secondary} numberOfLines={1}>
          {detail}
        </Text>
      )}
      {accessory}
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
  const thread = useAtomValue(
    threadId === null
      ? NO_THREAD
      : environmentThreadShells.quietThreadShellAtom(scopeThreadRef(environmentId, threadId)),
  );
  if (thread === null) return <Fact label={agent} {...fact} />;
  return (
    <Pressable onPress={() => openAppLink({ kind: "thread", environmentId, threadId: thread.id })}>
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
  const theme = useTheme();
  return (
    <View layout={{ flexDirection: "row", gap: 12 }}>
      <View layout={{ flex: 1 }}>
        <Text fontSize={14} color={link ? theme.primaryText : theme.foreground} numberOfLines={0}>
          {label}
        </Text>
        {description === undefined ? null : (
          <Text fontSize={14} color={theme.muted} numberOfLines={0}>
            {description}
          </Text>
        )}
      </View>
      {value === undefined ? null : (
        <Text
          fontSize={14}
          color={theme.muted}
          numberOfLines={0}
          textAlign="end"
          layout={{ maxWidth: "60%", flexShrink: 1 }}
        >
          {value}
        </Text>
      )}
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
