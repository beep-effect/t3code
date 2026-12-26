import { CommandId, MessageId, type RunId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { RESUMABLE_PROVIDER_FAILURE_CODES } from "@t3tools/provider-core/server/failure";
import { unsentManualContinuationSource } from "@t3tools/shared/orchestrationV2ManualContinuation";
import {
  latestExecutedRun,
  latestRootProviderFailure,
} from "@t3tools/shared/orchestrationV2ThreadError";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";

/** An immediate retry tends to meet the outage that ended the turn. */
const RETRY_DELAY = "1 minute";
const retryIdPrefix = (threadId: ThreadId) => `provider-error-retry:${threadId}:`;

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const settings = yield* ServerSettings.ServerSettingsService;
    const eventSink = yield* EventSink.EventSinkV2;
    const ids = yield* IdAllocator.IdAllocatorV2;

    const retryFailedRun = Effect.fn("ProviderErrorRetryWorker.retryFailedRun")(function* (
      threadId: ThreadId,
      runId: RunId,
    ) {
      const { providerErrorRetryInstances } = yield* settings.getSettings;
      const projection = yield* orchestrator.getThreadProjection(threadId);
      const { thread, runs, turnItems, runtimeRequests } = projection;
      const now = yield* DateTime.now;
      const run = latestExecutedRun(runs);
      if (
        run === null ||
        run.id !== runId ||
        run.status !== "failed" ||
        !providerErrorRetryInstances.includes(run.providerInstanceId) ||
        run.providerInstanceId !== thread.providerInstanceId ||
        run.userMessageId.startsWith(retryIdPrefix(threadId)) ||
        thread.archivedAt !== null ||
        thread.deletedAt !== null ||
        thread.settledOverride === "settled" ||
        (thread.snoozedUntil != null &&
          DateTime.toEpochMillis(thread.snoozedUntil) > DateTime.toEpochMillis(now)) ||
        // A subagent's continuation has to be recorded as its parent's follow-up.
        thread.lineage.relationshipToParent === "subagent" ||
        runtimeRequests.some((request) => request.status === "pending") ||
        runs.some(ThreadManagement.isActiveRun) ||
        turnItems.some((item) => item.type === "run_interrupt_request" && item.runId === runId)
      ) {
        return;
      }
      const failure = latestRootProviderFailure(run, turnItems);
      if (
        failure === null ||
        failure.class === "usage_limit" ||
        failure.retryable === false ||
        !RESUMABLE_PROVIDER_FAILURE_CODES.has(failure.code ?? "") ||
        // The provider never got this prompt, so continuing would send it again.
        unsentManualContinuationSource({ manualContinuationOfRunId: runId }, projection) !==
          undefined
      ) {
        return;
      }

      const retryId = `${retryIdPrefix(threadId)}${runId}`;
      yield* threads.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(retryId),
        messageId: MessageId.make(retryId),
        threadId,
        manualContinuationOfRunId: runId,
        modelSelection: run.modelSelection,
        text: "",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "system",
        creationSource: "server",
      });
      if (runs.some((queued) => queued.status === "queued" && queued.queueHeld === true)) {
        yield* threads.dispatch({
          type: "queue.resume",
          commandId: CommandId.make(`provider-error-retry-queue:${threadId}:${runId}`),
          threadId,
        });
      }
      yield* eventSink.write({
        events: [
          {
            id: yield* ids.allocate.event({ threadId }),
            type: "turn-item.updated",
            threadId,
            runId,
            ...(run.rootNodeId ? { nodeId: run.rootNodeId } : {}),
            providerInstanceId: run.providerInstanceId,
            occurredAt: now,
            payload: {
              id: ids.derive.runSignalTurnItem({ runId, signal: "provider-error-retry" }),
              threadId,
              runId,
              nodeId: run.rootNodeId ?? null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 0,
              status: "completed",
              title: "Retried after an error",
              startedAt: now,
              completedAt: now,
              updatedAt: now,
              type: "system_notice",
              message: "The provider dropped out during this turn. Resuming its session once.",
            },
          },
        ],
      });
    });

    yield* forkParked(
      Stream.runForEach(
        orchestrator.streamDomainEvents,
        Effect.fnUntraced(function* (event) {
          if (event.type !== "run.updated" || event.payload.status !== "failed") return;
          const { id: runId, providerInstanceId } = event.payload;
          const preferences = yield* settings.getSettings.pipe(Effect.option);
          if (
            preferences._tag === "None" ||
            !preferences.value.providerErrorRetryInstances.includes(providerInstanceId)
          ) {
            return;
          }
          yield* retryFailedRun(event.threadId, runId).pipe(
            Effect.delay(RETRY_DELAY),
            Effect.catchCause((cause) =>
              Effect.logWarning("orchestration-v2.provider-error-retry.failed", {
                threadId: event.threadId,
                runId,
                cause,
              }),
            ),
            Effect.forkChild,
          );
        }),
      ),
    );
  }),
);
