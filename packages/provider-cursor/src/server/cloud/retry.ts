import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";

import type { CursorCloudError } from "./errors.ts";

export const isTransientCursorCloudError = (error: CursorCloudError): boolean =>
  error.reason === "network" || error.reason === "usage_limit" || error.reason === "unknown";

/** For reads that something is waiting on. */
export const readBriefly = <A, R>(read: Effect.Effect<A, CursorCloudError, R>) =>
  read.pipe(
    Effect.retry({
      while: isTransientCursorCloudError,
      times: 3,
      schedule: Schedule.exponential("1 second"),
    }),
  );

const FAILURES_BEFORE_NOTICE = 4;

/**
 * For reads while following a run. The run goes on without T3 Code, so losing the connection never
 * ends the turn: this keeps trying until Cursor answers.
 */
export const readPatiently = Effect.fnUntraced(function* <A, R>(
  read: Effect.Effect<A, CursorCloudError, R>,
  connection: { readonly lost: Effect.Effect<void>; readonly back: Effect.Effect<void> },
) {
  for (let failures = 1; ; failures += 1) {
    const result = yield* Effect.result(read);
    if (Result.isSuccess(result)) {
      if (failures > FAILURES_BEFORE_NOTICE) yield* connection.back;
      return result.success;
    }
    const error = result.failure;
    const refused = error.reason === "unauthenticated" || error.reason === "forbidden";
    if (!isTransientCursorCloudError(error) && !(refused && failures < FAILURES_BEFORE_NOTICE)) {
      return yield* error;
    }
    if (failures === FAILURES_BEFORE_NOTICE) yield* connection.lost;
    const wait = Math.max(1000 * 2 ** (failures - 1), error.retryAfterMs ?? 0);
    yield* Effect.sleep(Math.min(wait, 30_000));
  }
});
