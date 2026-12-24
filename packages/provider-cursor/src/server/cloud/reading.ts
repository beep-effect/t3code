import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import { CursorCloudClient } from "./CursorCloudClient.ts";
import type { CursorCloudError } from "./errors.ts";
import type { CursorCloudRun, CursorCloudRunRef } from "./model.ts";
import {
  emptyCursorCloudRunView,
  finishCursorCloudRunView,
  foldCursorCloudRunEvent,
  type CursorCloudRunView,
} from "./projection.ts";

const UNFINISHED_ROWS = {
  finished: "completed",
  error: "failed",
  cancelled: "interrupted",
} as const;

/** Reads after the run ended that may still come up short before its final answer fills the gap. */
const READS_AFTER_END = 3;

/**
 * Follows one run until Cursor says it is over and its rows are complete. Every read starts at the
 * run's first event, so a read that is behind an earlier one is not written until it catches up.
 */
export const followCursorCloudRun = Effect.fnUntraced(function* (input: {
  readonly run: CursorCloudRunRef;
  readonly write: (view: CursorCloudRunView) => Effect.Effect<void>;
  readonly read: <A>(
    effect: Effect.Effect<A, CursorCloudError>,
  ) => Effect.Effect<A, CursorCloudError>;
}): Effect.fn.Return<CursorCloudRun, CursorCloudError, CursorCloudClient> {
  const client = yield* CursorCloudClient;
  let best = emptyCursorCloudRunView;
  let readsAfterEnd = 0;
  let readsWithoutNews = 0;

  while (true) {
    const known = best.eventCount;
    if (!best.complete) {
      let view = emptyCursorCloudRunView;
      yield* client.streamRun(input.run).pipe(
        // A connection that died while this machine slept never reports an error.
        Stream.timeout("2 minutes"),
        Stream.groupedWithin(512, "100 millis"),
        Stream.runForEach((events) => {
          view = events.reduce(foldCursorCloudRunEvent, view);
          if (!view.complete && view.eventCount <= best.eventCount) return Effect.void;
          best = view;
          return input.write(view);
        }),
        Effect.ignore,
      );
    }

    const run = yield* input.read(client.getRun(input.run));
    if (run.status !== "running") {
      readsAfterEnd += 1;
      if (best.complete || readsAfterEnd >= READS_AFTER_END) {
        yield* input.write(finishCursorCloudRunView(best, run.text, UNFINISHED_ROWS[run.status]));
        return run;
      }
    }
    readsWithoutNews = best.eventCount > known ? 0 : readsWithoutNews + 1;
    yield* Effect.sleep(Math.min(1000 * 2 ** readsWithoutNews, 30_000));
  }
});
