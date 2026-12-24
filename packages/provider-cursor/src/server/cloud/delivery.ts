import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";

import { CursorCloudClient, type CursorCloudPrompt } from "./CursorCloudClient.ts";
import { CursorCloudError } from "./errors.ts";
import type { CursorCloudRunId, CursorCloudRunRef, CursorCloudStartingPoint } from "./model.ts";
import { isTransientCursorCloudError, readBriefly } from "./retry.ts";

/** Cursor has the message, and these are the runs that answer it. */
export interface CursorCloudDelivery {
  /** In the order to show them. Starts with runs that T3 Code had not finished reading. */
  readonly runs: Arr.NonEmptyReadonlyArray<CursorCloudRunId>;
  /** Cursor may have put the message in a run whose id it did not say. */
  readonly mayHaveLaterRun: boolean;
  /** Set when this message created the agent. */
  readonly startedFrom: CursorCloudStartingPoint | null;
}

/** `unknown`: the request may have begun a run, or reached one, that Cursor did not name. */
export type CursorCloudStartedRun = CursorCloudRunId | "unknown" | null;

const ATTEMPTS = 3;
const PAUSE = "2 seconds";

/** Cursor did not answer, so the request may have taken effect. */
export const outcomeUnknown = (error: CursorCloudError): boolean =>
  error.reason === "network" || error.reason === "unknown";

/**
 * Gets one message to the thread's agent exactly once, creating the agent if there is none. Returns
 * only when Cursor accepted it, and waits for a run that is in the way.
 */
export const deliverCursorCloudMessage = Effect.fn("CursorCloud.deliverMessage")(function* <
  E,
>(input: {
  readonly prompt: CursorCloudPrompt;
  readonly agentExists: boolean;
  /** Names this agent and this message, so repeating the request cannot start a second agent. */
  readonly idempotencyKey: string;
  readonly startingPoint: Effect.Effect<CursorCloudStartingPoint, CursorCloudError>;
  /** The run T3 Code was still reading when it last followed this agent. */
  readonly unreadRun: CursorCloudRunId | null;
  /** Runs right before a request that carries the message. */
  readonly offer: Effect.Effect<void, E>;
  /** Lets a request that carries the message finish even when the turn is stopped meanwhile. */
  readonly request: <A>(
    effect: Effect.Effect<A, CursorCloudError>,
    startedRun: (answer: A) => CursorCloudStartedRun,
    /** The agent's newest run right before the request, which the request cannot have started. */
    latestBefore: CursorCloudRunId | null,
  ) => Effect.Effect<A, CursorCloudError>;
}): Effect.fn.Return<CursorCloudDelivery, CursorCloudError | E, CursorCloudClient> {
  const client = yield* CursorCloudClient;
  const { prompt } = input;
  const { agentId } = prompt;
  const latestRun = readBriefly(client.latestRun(agentId));

  const waitForEnd = (run: CursorCloudRunRef) =>
    client
      .streamRun(run)
      .pipe(
        Stream.timeout("2 minutes"),
        Stream.runDrain,
        Effect.ignore,
        Effect.andThen(Effect.sleep(PAUSE)),
      );

  const followUp = Effect.fnUntraced(function* (unread: CursorCloudRunId | null) {
    let runs: ReadonlyArray<CursorCloudRunId> = unread === null ? [] : [unread];
    let busy = false;
    let failures = 0;
    /** The newest run before the first request whose outcome is unknown. */
    let before: { readonly latest: CursorCloudRunId | null } | undefined;
    let gaveUp: CursorCloudError | undefined;

    while (true) {
      // What lost the answer to a request is probably still going on, and giving up here would make
      // T3 Code send a message again that Cursor already has.
      const latest = yield* before === undefined
        ? latestRun
        : latestRun.pipe(Effect.retry({ while: isTransientCursorCloudError, times: 3 }));
      if (before !== undefined && latest !== null && latest !== before.latest) {
        return { runs: Arr.append(runs, latest), mayHaveLaterRun: true };
      }
      if (gaveUp !== undefined) return yield* gaveUp;

      const open: ReadonlyArray<CursorCloudRunId> =
        latest !== null && (runs.length > 0 || busy) ? Arr.dedupe([...runs, latest]) : runs;
      if (Arr.isReadonlyArrayNonEmpty(open)) {
        runs = open;
        const last = Arr.lastNonEmpty(open);
        const run = { agentId, runId: last };
        const status = yield* readBriefly(client.getRun(run)).pipe(
          Effect.map((read) => read.status),
          Effect.catchIf(
            (error) => error.reason === "not_found",
            () => Effect.succeed("gone" as const),
          ),
        );
        if (status === "running") {
          if (prompt.images.length > 0 || prompt.mode === "plan") {
            yield* waitForEnd(run);
            continue;
          }
          yield* input.offer;
          const steered = yield* Effect.result(
            input.request(
              client.steerRun(run, prompt.text),
              (answer) => {
                if (answer._tag === "NotDelivered") return null;
                return answer._tag === "Queued" ? (answer.runId ?? "unknown") : last;
              },
              latest,
            ),
          );
          if (Result.isSuccess(steered)) {
            const outcome = steered.success;
            if (outcome._tag === "Queued" && outcome.runId !== null) {
              return { runs: Arr.append(open, outcome.runId), mayHaveLaterRun: false };
            }
            if (outcome._tag !== "NotDelivered") return { runs: open, mayHaveLaterRun: true };
          } else if (outcomeUnknown(steered.failure)) {
            before ??= { latest };
          }
          yield* waitForEnd(run);
          continue;
        }
        // Nothing to show: it is gone, or it was stopped by someone else before T3 Code read it.
        const drop = status === "gone" || (status === "cancelled" && last !== input.unreadRun);
        if (drop) runs = Arr.dropRight(open, 1);
      }

      yield* input.offer;
      const sent = yield* Effect.result(
        input.request(client.sendMessage(prompt), (runId) => runId, latest),
      );
      if (Result.isSuccess(sent)) {
        return { runs: Arr.append(runs, sent.success), mayHaveLaterRun: false };
      }
      const error = sent.failure;
      if (error.reason === "agent_busy") {
        busy = true;
      } else {
        if (!outcomeUnknown(error)) return yield* error;
        before ??= { latest };
        failures += 1;
        if (failures >= ATTEMPTS) gaveUp = error;
      }
      yield* Effect.sleep(PAUSE);
    }
  });

  if (input.agentExists) {
    return { ...(yield* followUp(input.unreadRun)), startedFrom: null };
  }

  const startedFrom = yield* input.startingPoint;
  yield* input.offer;
  const created = yield* input
    .request(
      client.createAgent({
        ...prompt,
        startingPoint: startedFrom,
        idempotencyKey: input.idempotencyKey,
      }),
      (runId) => runId,
      null,
    )
    .pipe(
      Effect.retry({
        while: outcomeUnknown,
        times: ATTEMPTS - 1,
        schedule: Schedule.spaced(PAUSE),
      }),
      Effect.result,
    );
  if (Result.isSuccess(created)) {
    return { runs: [created.success], mayHaveLaterRun: false, startedFrom };
  }
  // The answer to an earlier try was lost, but that try did create the agent.
  if (created.failure.reason === "message_already_sent") {
    const runId = yield* latestRun;
    if (runId !== null) return { runs: [runId], mayHaveLaterRun: false, startedFrom };
  }
  if (created.failure.reason === "agent_exists") {
    return { ...(yield* followUp(yield* latestRun)), startedFrom };
  }
  return yield* created.failure;
});
