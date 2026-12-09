import {
  CommandId,
  MessageId,
  type OrchestrationV2DomainEvent,
  type ProviderInstanceId,
  type RunId,
  type ServerProvider,
  type ThreadId,
} from "@t3tools/contracts";
import {
  latestExecutedRun,
  latestRootProviderFailure,
} from "@t3tools/shared/orchestrationV2ThreadError";
import { resolveUsageLimitFailover } from "@t3tools/shared/usageLimits";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as EventSink from "./EventSink.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as Orchestrator from "./Orchestrator.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";

export const DEFAULT_SPENT_COOLDOWN_MINUTES = 60;

function instanceLabel(
  instanceId: ProviderInstanceId,
  providers: readonly ServerProvider[],
): string {
  const displayName = providers
    .find((entry) => entry.instanceId === instanceId)
    ?.displayName?.trim();
  return displayName && displayName.length > 0 ? displayName : instanceId;
}

export const makeFailoverHandler = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const settings = yield* ServerSettings.ServerSettingsService;
  const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
  const eventSink = yield* EventSink.EventSinkV2;
  const ids = yield* IdAllocator.IdAllocatorV2;

  const spentInstances = new Map<ProviderInstanceId, string>();
  const handledRunIds = new Set<RunId>();
  const inFlightRunIds = new Set<RunId>();

  const recordNotice = Effect.fn("UsageLimitFailoverWorker.recordNotice")(function* (input: {
    readonly threadId: ThreadId;
    readonly runId: RunId;
    readonly nodeId: OrchestrationV2DomainEvent["nodeId"];
    readonly providerInstanceId: ProviderInstanceId;
    readonly title: string;
    readonly message: string;
    readonly existingItemIds: ReadonlySet<string>;
  }) {
    const itemId = ids.derive.runSignalTurnItem({
      runId: input.runId,
      signal: "usage-limit-failover",
    });
    if (input.existingItemIds.has(itemId)) return;
    const now = yield* DateTime.now;
    yield* eventSink
      .write({
        events: [
          {
            id: yield* ids.allocate.event({ threadId: input.threadId }),
            type: "turn-item.updated",
            threadId: input.threadId,
            runId: input.runId,
            ...(input.nodeId ? { nodeId: input.nodeId } : {}),
            providerInstanceId: input.providerInstanceId,
            occurredAt: now,
            payload: {
              id: itemId,
              threadId: input.threadId,
              runId: input.runId,
              nodeId: input.nodeId ?? null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 0,
              status: "completed",
              title: input.title,
              startedAt: now,
              completedAt: now,
              updatedAt: now,
              type: "system_notice",
              message: input.message,
            },
          },
        ],
      })
      .pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("orchestration-v2.limit-failover.notice-failed", {
            threadId: input.threadId,
            runId: input.runId,
            cause,
          }),
        ),
      );
  });

  const handleFailedRun = Effect.fn("UsageLimitFailoverWorker.handleFailedRun")(function* (
    threadId: ThreadId,
    runId: RunId,
  ) {
    if (handledRunIds.has(runId) || inFlightRunIds.has(runId)) return;
    const preferences = yield* settings.getSettings;
    const failover = preferences.usageLimitFailover;
    if (!failover.enabled || failover.pools.length === 0) return;

    inFlightRunIds.add(runId);
    yield* Effect.gen(function* () {
      const projection = yield* orchestrator.getThreadProjection(threadId);
      const { thread, runs, turnItems, runtimeRequests } = projection;
      if (
        thread.archivedAt !== null ||
        thread.deletedAt !== null ||
        thread.settledOverride === "settled" ||
        runtimeRequests.some((request) => request.status === "pending") ||
        runs.some(ThreadManagement.isActiveRun)
      ) {
        return;
      }

      const latest = latestExecutedRun(runs);
      if (latest === null || latest.id !== runId || latest.status !== "failed") return;
      if (
        runs.some(
          (candidate) =>
            candidate.manualContinuationOfRunId === runId ||
            candidate.usageLimitContinuationOfRunId === runId,
        )
      ) {
        handledRunIds.add(runId);
        return;
      }

      const failure = latestRootProviderFailure(latest, turnItems);
      if (failure?.class !== "usage_limit") return;

      const now = yield* DateTime.now;
      const nowMs = DateTime.toEpochMillis(now);
      const parsedReset = failure.resetAt ? Date.parse(failure.resetAt) : Number.NaN;
      const spentUntil =
        Number.isFinite(parsedReset) && parsedReset > nowMs && failure.resetAt
          ? failure.resetAt
          : DateTime.formatIso(
              DateTime.addDuration(now, Duration.minutes(DEFAULT_SPENT_COOLDOWN_MINUTES)),
            );
      spentInstances.set(latest.providerInstanceId, spentUntil);

      const providers = yield* providerRegistry.getProviders;
      const decision = resolveUsageLimitFailover({
        pools: failover.pools,
        failedInstanceId: latest.providerInstanceId,
        providers,
        now: nowMs,
        spentInstances,
        settings: preferences,
        projectId: thread.projectId,
      });

      const existingItemIds = new Set<string>(turnItems.map((item) => item.id));
      const fromLabel = instanceLabel(latest.providerInstanceId, providers);

      if (decision.kind === "switch") {
        const commandId = CommandId.make(`limit-failover:${threadId}:${runId}`);
        const messageId = MessageId.make(`limit-failover:${threadId}:${runId}`);
        yield* threads.dispatch({
          type: "message.dispatch",
          commandId,
          messageId,
          threadId,
          manualContinuationOfRunId: runId,
          modelSelection: decision.selection,
          text: "",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "system",
          creationSource: "server",
        });
        handledRunIds.add(runId);
        const toLabel = instanceLabel(decision.selection.instanceId, providers);
        yield* recordNotice({
          threadId,
          runId,
          nodeId: latest.rootNodeId ?? undefined,
          providerInstanceId: latest.providerInstanceId,
          title: "Switched account",
          message: `${fromLabel} hit its usage limit. Continuing on ${toLabel}.`,
          existingItemIds,
        });
        return;
      }

      if (decision.kind === "wait" && failover.waitForReset) {
        if (thread.limitRecovery?.runId === runId && thread.limitRecovery.autoResume) {
          handledRunIds.add(runId);
          return;
        }
        const commandId = CommandId.make(`limit-failover-wait:${threadId}:${runId}`);
        yield* orchestrator.autoArmLimitRecovery({
          commandId,
          threadId,
          limitRecovery: {
            runId,
            resetAt: decision.resetAt,
            autoResume: true,
            snooze: false,
            modelSelection: decision.selection,
          },
        });
        handledRunIds.add(runId);
        const toLabel = instanceLabel(decision.selection.instanceId, providers);
        yield* recordNotice({
          threadId,
          runId,
          nodeId: latest.rootNodeId ?? undefined,
          providerInstanceId: latest.providerInstanceId,
          title: "Account pool spent",
          message: `All failover accounts are spent. Scheduled to resume on ${toLabel} at ${decision.resetAt}.`,
          existingItemIds,
        });
      }
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          inFlightRunIds.delete(runId);
        }),
      ),
      Effect.catchCause((cause) =>
        Effect.logWarning("orchestration-v2.limit-failover.failed", {
          threadId,
          runId,
          cause,
        }),
      ),
    );
  });

  return { handleFailedRun, spentInstances };
});

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const { handleFailedRun } = yield* makeFailoverHandler;
    yield* forkParked(
      Stream.runForEach(orchestrator.streamDomainEvents, (event) =>
        event.type === "run.updated" && event.payload.status === "failed"
          ? handleFailedRun(event.threadId, event.payload.id)
          : Effect.void,
      ),
    );
  }),
);
