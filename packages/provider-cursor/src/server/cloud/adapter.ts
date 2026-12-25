import type {
  OrchestrationV2ProviderFailureClass,
  OrchestrationV2ProviderSession,
  OrchestrationV2ProviderThread,
  OrchestrationV2ProviderTurn,
} from "@t3tools/contracts/orchestrationV2";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import { derive } from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import { turnScopedSelectionTransition } from "@t3tools/provider-core/server/selectionTransition";
import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as HashMap from "effect/HashMap";
import * as MutableHashMap from "effect/MutableHashMap";
import * as Option from "effect/Option";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Queue from "effect/Queue";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import { CursorCloudCapabilities } from "./capabilities.ts";
import { CursorCloudClient, type CursorCloudPrompt } from "./CursorCloudClient.ts";
import {
  deliverCursorCloudMessage,
  outcomeUnknown,
  type CursorCloudDelivery,
  type CursorCloudStartedRun,
} from "./delivery.ts";
import { CursorCloudError, cursorCloudErrorFromSdk, cursorCloudFailureClass } from "./errors.ts";
import {
  CURSOR_CLOUD_PROVIDER,
  CursorCloudAgentId,
  CursorCloudRunId,
  type CursorCloudRun,
} from "./model.ts";
import {
  changedCursorCloudRows,
  emptyCursorCloudRunView,
  finishCursorCloudRunView,
  type CursorCloudRow,
  type CursorCloudRunView,
} from "./projection.ts";
import { makeCursorCloudMessage } from "./prompt.ts";
import { pushedBranch } from "./pushedBranch.ts";
import { followCursorCloudRun } from "./reading.ts";
import { isTransientCursorCloudError, readBriefly, readPatiently } from "./retry.ts";
import {
  cursorCloudNoticeEvent,
  cursorCloudRowEvents,
  type CursorCloudRowTarget,
} from "./rowEvents.ts";
import { resolveCursorCloudStartingPoint } from "./workspace.ts";

const driver = CURSOR_CLOUD_PROVIDER;

const INTERRUPT_TIMEOUT_MS = 20_000;

export interface CursorCloudAdapterOptions {
  readonly instanceId: ProviderInstanceId;
}

interface Turn {
  readonly input: ProviderAdapter.ProviderAdapterTurnInput;
  readonly agentId: CursorCloudAgentId;
  readonly target: CursorCloudRowTarget;
  providerTurn: OrchestrationV2ProviderTurn;
  providerThread: OrchestrationV2ProviderThread;
  /** The cloud runs that answer this turn, in order. Runs before `read` were read to their end. */
  runs: ReadonlyArray<CursorCloudRunId>;
  read: number;
  /** Cursor may have started another run for this turn without saying so. */
  mayHaveLaterRun: boolean;
  view: CursorCloudRunView;
  written: HashMap.HashMap<string, CursorCloudRow>;
  readonly places: MutableHashMap.MutableHashMap<
    string,
    { readonly ordinal: number; readonly startedAt: DateTime.Utc }
  >;
  nextOrdinal: number;
  branch: string | null;
  follower: Fiber.Fiber<void> | null;
}

type Outcome =
  | { readonly status: "completed" | "interrupted" }
  | {
      readonly status: "failed";
      readonly message: string;
      readonly class: OrchestrationV2ProviderFailureClass;
      /** The run goes on, so the thread keeps it and the next turn reads it to its end. */
      readonly keepRun?: true;
    };

const decodeAgentId = Schema.decodeUnknownOption(CursorCloudAgentId);
const decodeRunId = Schema.decodeUnknownOption(CursorCloudRunId);

const agentIdOf = (thread: OrchestrationV2ProviderThread) =>
  Option.getOrNull(decodeAgentId(thread.nativeThreadRef?.nativeId));
const unreadRunOf = (thread: OrchestrationV2ProviderThread) =>
  Option.getOrNull(decodeRunId(thread.nativeConversationHeadRef?.nativeId));
/** The reference turns strong with the first run that Cursor accepted. */
const agentExists = (thread: OrchestrationV2ProviderThread) =>
  thread.nativeThreadRef?.strength === "strong";

const nativeRef = (nativeId: string, strength: "strong" | "weak" = "strong") => ({
  driver,
  nativeId,
  strength,
});

const providerThreadEvent = (
  providerThread: OrchestrationV2ProviderThread,
): ProviderAdapter.ProviderAdapterEvent => ({
  type: "provider_thread.updated",
  driver,
  providerThread,
});

const protocolError = (detail: string) =>
  new ProviderAdapter.ProviderAdapterProtocolError({ driver, detail });

const unsupported = (what: string) => protocolError(`Cursor Cloud does not support ${what}.`);

/** Only these: a context captured whole also carries the scope and the span it was captured in. */
const services = Effect.context<
  | CursorCloudClient
  | FileSystem.FileSystem
  | ProviderHost.ProviderHost
  | ChildProcessSpawner.ChildProcessSpawner
  | SecureRandom.SecureRandom
>().pipe(
  Effect.map(
    Context.pick(
      CursorCloudClient,
      FileSystem.FileSystem,
      ProviderHost.ProviderHost,
      ChildProcessSpawner.ChildProcessSpawner,
      SecureRandom.SecureRandom,
    ),
  ),
);

const openSession = Effect.fnUntraced(function* (
  options: CursorCloudAdapterOptions,
  input: ProviderAdapter.ProviderAdapterOpenSessionInput,
) {
  const client = yield* CursorCloudClient;
  const host = yield* ProviderHost.ProviderHost;
  const random = yield* SecureRandom.SecureRandom;
  const platform = yield* services;
  const createdAt = yield* DateTime.now;
  const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
  yield* Effect.addFinalizer(() => Queue.shutdown(events));
  const emit = (event: ProviderAdapter.ProviderAdapterEvent) =>
    Queue.offer(events, event).pipe(Effect.asVoid);

  // Closing the session stops reading and never stops the cloud run. `closed` has to be set before
  // `work` ends, because ending a fiber looks the same as a stopped turn.
  const work = yield* Scope.fork(yield* Effect.scope);
  let closed = false;
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      closed = true;
    }),
  );

  /** Held while a turn is steered, stopped or ended, so that only one of them decides. */
  const lock = yield* Semaphore.make(1);
  let active: Turn | null = null;
  let abandoned: {
    readonly now: Deferred.Deferred<void>;
    readonly done: Fiber.Fiber<void>;
  } | null = null;
  /** Stops what a request begins when Cursor takes very long to answer it. */
  let lateStop: Fiber.Fiber<void> | null = null;

  const providerSession: OrchestrationV2ProviderSession = {
    id: input.providerSessionId,
    driver,
    providerInstanceId: options.instanceId,
    status: "ready",
    cwd: input.runtimePolicy.cwd ?? host.paths.cwd,
    model: input.modelSelection.model,
    capabilities: CursorCloudCapabilities,
    createdAt,
    updatedAt: createdAt,
    lastError: null,
  };

  const place = (turn: Turn, key: string, now: DateTime.Utc) =>
    Option.getOrElse(MutableHashMap.get(turn.places, key), () => {
      const next = { ordinal: turn.nextOrdinal, startedAt: now };
      turn.nextOrdinal += 1;
      MutableHashMap.set(turn.places, key, next);
      return next;
    });

  const notice = Effect.fnUntraced(function* (
    turn: Turn,
    key: string,
    level: "info" | "warning",
    message: string,
  ) {
    const now = yield* DateTime.now;
    const { ordinal } = place(turn, key, now);
    yield* emit(cursorCloudNoticeEvent({ target: turn.target, key, level, message, ordinal, now }));
  });

  const connectionNotices = (turn: Turn) => {
    const key = `${turn.input.attemptId}:connection`;
    return {
      lost: notice(
        turn,
        key,
        "warning",
        "Connection to Cursor lost. Retrying. The cloud agent keeps working.",
      ),
      back: notice(turn, key, "info", "Reconnected to Cursor."),
    };
  };

  const writeRows = Effect.fnUntraced(function* (
    turn: Turn,
    runId: CursorCloudRunId,
    view: CursorCloudRunView,
  ) {
    turn.view = view;
    const now = yield* DateTime.now;
    for (const row of changedCursorCloudRows(turn.written, view)) {
      turn.written = HashMap.set(turn.written, row.key, row);
      yield* Effect.forEach(
        cursorCloudRowEvents({
          target: turn.target,
          run: { agentId: turn.agentId, runId },
          row,
          ...place(turn, `${runId}:${row.key}`, now),
          now,
        }),
        emit,
        { discard: true },
      );
    }
  });

  const updateProviderThread = Effect.fnUntraced(function* (
    turn: Turn,
    change: Partial<OrchestrationV2ProviderThread>,
  ) {
    turn.providerThread = {
      ...turn.providerThread,
      ...change,
      updatedAt: yield* DateTime.now,
    };
    yield* emit(providerThreadEvent(turn.providerThread));
  });

  /** The run being read is what a restarted T3 Code goes on with. */
  const announceRun = Effect.fnUntraced(function* (turn: Turn, runId: CursorCloudRunId) {
    turn.providerTurn = { ...turn.providerTurn, nativeTurnRef: nativeRef(runId) };
    yield* emit({
      type: "provider_turn.updated",
      driver,
      threadId: turn.input.threadId,
      providerTurn: turn.providerTurn,
    });
    yield* updateProviderThread(turn, {
      status: "active",
      nativeConversationHeadRef: nativeRef(runId),
    });
  });

  const settle = Effect.fnUntraced(function* (turn: Turn, outcome: Outcome) {
    const { providerThread, providerTurn } = turn;
    if (turn.branch !== null && turn.branch !== turn.input.appThread.branch) {
      yield* notice(
        turn,
        `${turn.agentId}:branch:${turn.branch}`,
        "info",
        `Cursor pushed the branch ${turn.branch}`,
      );
      yield* emit({
        type: "thread_branch.updated",
        driver,
        threadId: turn.input.threadId,
        branch: turn.branch,
      });
    }
    const keepRun = outcome.status === "failed" && outcome.keepRun === true;
    yield* updateProviderThread(turn, {
      status: "idle",
      ...(keepRun ? {} : { nativeConversationHeadRef: null }),
    });
    const ended = {
      type: "turn.terminal" as const,
      driver,
      providerThreadId: providerThread.id,
      providerTurnId: providerTurn.id,
      runOrdinal: turn.input.runOrdinal,
      threadDisposition: "reusable" as const,
    };
    yield* emit(
      outcome.status === "failed"
        ? {
            ...ended,
            status: outcome.status,
            failureItemOrdinal: turn.nextOrdinal,
            failure: makeProviderFailure({ message: outcome.message, class: outcome.class }),
          }
        : { ...ended, status: outcome.status, failure: null },
    );
    active = null;
  });

  const outcomeOf = (run: CursorCloudRun | null): Outcome => {
    switch (run?.status) {
      case "finished":
        return { status: "completed" };
      case "cancelled":
        return { status: "interrupted" };
      case "error": {
        const { message, reason } = cursorCloudErrorFromSdk(
          run.error ?? { message: "Cursor's cloud agent stopped with an error." },
        );
        return { status: "failed", message, class: cursorCloudFailureClass(reason) };
      }
      default:
        return {
          status: "failed",
          message: "Cursor no longer has this answer. Send the message again.",
          class: "provider_error",
        };
    }
  };

  const follow = Effect.fnUntraced(function* (turn: Turn) {
    const { agentId } = turn;
    const read = <A>(effect: Effect.Effect<A, CursorCloudError>) =>
      readPatiently(effect, connectionNotices(turn));
    let last: CursorCloudRun | null = null;

    while (active === turn) {
      const runId = turn.runs[turn.read];
      if (runId !== undefined) {
        if (turn.read > 0) {
          turn.view = emptyCursorCloudRunView;
          turn.written = HashMap.empty();
          yield* announceRun(turn, runId);
        }
        last = yield* followCursorCloudRun({
          run: { agentId, runId },
          read,
          write: (view) => writeRows(turn, runId, view),
        }).pipe(
          Effect.catchIf(
            (error) => error.reason === "not_found",
            () => Effect.succeed(null),
          ),
        );
        turn.branch = (last && pushedBranch(last, turn.view)) ?? turn.branch;
        turn.read += 1;
      } else if (turn.mayHaveLaterRun) {
        turn.mayHaveLaterRun = false;
        const latest = yield* read(client.latestRun(agentId));
        if (latest !== null) turn.runs = Arr.dedupe([...turn.runs, latest]);
      } else {
        yield* lock.withPermit(
          Effect.suspend(() =>
            active !== turn || turn.read < turn.runs.length || turn.mayHaveLaterRun
              ? Effect.void
              : settle(turn, outcomeOf(last)),
          ),
        );
      }
    }
  });

  const followToEnd = (turn: Turn) =>
    follow(turn).pipe(
      Effect.catch((error) =>
        lock.withPermit(
          Effect.suspend(() =>
            active === turn
              ? settle(turn, {
                  status: "failed",
                  message: error.message,
                  class: cursorCloudFailureClass(error.reason),
                  keepRun: true,
                })
              : Effect.void,
          ),
        ),
      ),
      Effect.provideContext(platform),
    );

  const makeTurn = Effect.fnUntraced(function* (
    turnInput: ProviderAdapter.ProviderAdapterTurnInput,
    agentId: CursorCloudAgentId,
    runs: ReadonlyArray<CursorCloudRunId>,
    mayHaveLaterRun: boolean,
  ) {
    const startedAt = yield* DateTime.now;
    const { providerThread, threadId, runId, runOrdinal, rootNodeId } = turnInput;
    const providerTurnId = derive.providerTurn({ driver, nativeTurnId: turnInput.attemptId });
    const turn: Turn = {
      input: turnInput,
      agentId,
      target: { threadId, runId, rootNodeId, providerThreadId: providerThread.id, providerTurnId },
      providerTurn: {
        id: providerTurnId,
        providerThreadId: providerThread.id,
        nodeId: rootNodeId,
        runAttemptId: turnInput.attemptId,
        nativeTurnRef: null,
        ordinal: turnInput.providerTurnOrdinal,
        status: "running",
        startedAt,
        completedAt: null,
        model: turnInput.modelSelection.model,
      },
      providerThread: {
        ...providerThread,
        providerSessionId: input.providerSessionId,
        firstRunOrdinal: providerThread.firstRunOrdinal ?? runOrdinal,
        lastRunOrdinal: runOrdinal,
      },
      runs,
      read: 0,
      mayHaveLaterRun,
      view: emptyCursorCloudRunView,
      written: HashMap.empty(),
      places: MutableHashMap.empty(),
      nextOrdinal: turnInput.providerTurnOrdinal * 100 + 1,
      branch: null,
      follower: null,
    };
    return turn;
  });

  const announce = Effect.fnUntraced(function* (
    turnInput: ProviderAdapter.ProviderAdapterTurnInput,
    agentId: CursorCloudAgentId,
    delivery: CursorCloudDelivery,
  ) {
    const turn = yield* makeTurn(turnInput, agentId, delivery.runs, delivery.mayHaveLaterRun);
    active = turn;
    turn.providerThread = { ...turn.providerThread, nativeThreadRef: nativeRef(agentId) };
    yield* announceRun(turn, delivery.runs[0]);
    if (delivery.startedFrom !== null) {
      const { label, hasLocalChanges } = delivery.startedFrom;
      const local = hasLocalChanges ? " Changes you have not committed are not included." : "";
      yield* notice(
        turn,
        `${agentId}:started`,
        "info",
        `Working in Cursor's cloud from ${label}.${local} https://cursor.com/agents/${agentId}`,
      );
    }
    turn.follower = yield* Effect.forkIn(followToEnd(turn), work);
  });

  /** Ends a turn whose message Cursor did not take, with a sentence that says what to do. */
  const refuse = Effect.fnUntraced(function* (
    turnInput: ProviderAdapter.ProviderAdapterTurnInput,
    agentId: CursorCloudAgentId,
    error: CursorCloudError,
    sending: boolean,
  ) {
    const agentGone = error.reason === "not_found" && agentExists(turnInput.providerThread);
    const { providerTurn, providerThread, nextOrdinal } = yield* makeTurn(
      turnInput,
      agentId,
      [],
      false,
    );
    yield* emit({
      type: "provider_turn.updated",
      driver,
      threadId: turnInput.threadId,
      providerTurn,
    });
    yield* emit(
      providerThreadEvent({
        ...providerThread,
        status: agentGone ? "error" : "idle",
        updatedAt: yield* DateTime.now,
      }),
    );
    yield* emit({
      type: "turn.terminal",
      driver,
      providerThreadId: providerThread.id,
      providerTurnId: providerTurn.id,
      runOrdinal: turnInput.runOrdinal,
      status: "failed",
      failureItemOrdinal: nextOrdinal,
      failure: makeProviderFailure({
        message: agentGone
          ? "Cursor no longer has this thread's cloud agent. Send the message again to start a new one."
          : error.message,
        class: cursorCloudFailureClass(error.reason),
      }),
      threadDisposition: agentGone ? "broken" : "reusable",
      ...(sending ? { promptDropped: true as const } : {}),
    });
  });

  const makePrompt = Effect.fnUntraced(function* (
    turnInput: ProviderAdapter.ProviderAdapterTurnInput,
    agentId: CursorCloudAgentId,
    text: string,
  ): Effect.fn.Return<
    CursorCloudPrompt,
    CursorCloudError,
    FileSystem.FileSystem | ProviderHost.ProviderHost
  > {
    if (turnInput.runtimePolicy.runtimeMode !== "full-access") {
      return yield* new CursorCloudError({
        reason: "invalid_request",
        message:
          "A cloud agent cannot stop and ask for approval. Switch this thread to Full access to use Cursor Cloud.",
      });
    }
    return {
      agentId,
      ...(yield* makeCursorCloudMessage({ ...turnInput.message, text })),
      model: turnInput.modelSelection,
      mode: turnInput.runtimePolicy.interactionMode === "plan" ? "plan" : "agent",
    };
  });

  const startTurn = Effect.fn("CursorCloudAdapter.startTurn")(function* (
    turnInput: ProviderAdapter.ProviderAdapterTurnInput,
  ) {
    const { providerThread, message } = turnInput;
    const agentId = agentIdOf(providerThread);
    if (agentId === null) return yield* protocolError("This thread has no Cursor cloud agent.");
    if (active !== null) {
      return yield* new ProviderAdapter.ProviderAdapterProtocolError({
        driver,
        detail: "The previous Cursor Cloud turn is still running.",
        reason: "previous_turn_active",
      });
    }
    if (abandoned !== null) {
      yield* Deferred.succeed(abandoned.now, undefined);
      yield* Fiber.await(abandoned.done);
      abandoned = null;
      // This message may join the run that a late request begins, so nothing may stop it any more.
      if (lateStop !== null) yield* Fiber.interrupt(lateStop);
      lateStop = null;
    }

    const unreadRun = unreadRunOf(providerThread);
    const onlyFollow =
      (turnInput.restartContinuationOfRunId !== undefined || turnInput.resume === true) &&
      agentExists(providerThread) &&
      message.attachments.length === 0 &&
      !turnInput.inlineContextLength;
    const offer = yield* Effect.cached(turnInput.onPromptOffer ?? Effect.void);

    /**
     * What the requests of this turn's start, which can outlive it, began in the cloud. A run that
     * Cursor did not name is newer than `after`. That one may be someone else's.
     */
    type Begun = CursorCloudRunId | { readonly after: CursorCloudRunId | null } | null;
    let started: Effect.Effect<Begun> = Effect.succeed(null);
    let latestBeforeRequest: CursorCloudRunId | null = null;
    const request = <A>(
      effect: Effect.Effect<A, CursorCloudError>,
      startedRun: (answer: A) => CursorCloudStartedRun,
      latestBefore: CursorCloudRunId | null,
    ) =>
      Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const earlier = started;
          latestBeforeRequest = latestBefore;
          const fiber = yield* Effect.forkIn(effect, work);
          started = Fiber.join(fiber).pipe(
            Effect.map(startedRun),
            Effect.catch((error) =>
              Effect.succeed(
                outcomeUnknown(error) || error.reason === "message_already_sent"
                  ? ("unknown" as const)
                  : null,
              ),
            ),
            Effect.filterOrElse(
              (run): run is CursorCloudRunId => run !== null && run !== "unknown",
              (run) =>
                Effect.map(
                  earlier,
                  (begun) => begun ?? (run === null ? null : { after: latestBefore }),
                ),
            ),
          );
          return yield* restore(Fiber.join(fiber));
        }),
      );

    const stopRuns = Effect.fnUntraced(function* (run: Begun, unread: CursorCloudRunId | null) {
      const begun =
        run === null || typeof run === "string"
          ? run
          : yield* readBriefly(client.latestRun(agentId)).pipe(
              Effect.map((latest) => (latest === run.after ? null : latest)),
              Effect.orElseSucceed(() => null),
            );
      yield* Effect.forEach(
        Arr.dedupe([unread, begun].filter((id) => id !== null)),
        (runId) => readBriefly(client.cancelRun({ agentId, runId })).pipe(Effect.ignore),
        { discard: true },
      );
    });

    // A server that shuts down interrupts this as well, moments before it closes the session. The
    // pause tells the two apart: only a session that stays open belongs to a user who pressed Stop.
    const abandon = Effect.gen(function* () {
      const now = yield* Deferred.make<void>();
      const done = yield* Effect.gen(function* () {
        const [run] = yield* Effect.all(
          [
            started.pipe(Effect.timeoutOption("60 seconds")),
            Deferred.await(now).pipe(Effect.timeoutOption("5 seconds")),
          ],
          { concurrency: 2 },
        );
        if (closed) return;
        yield* stopRuns(
          Option.getOrElse(run, () => ({ after: latestBeforeRequest })),
          unreadRun,
        );
        // Cursor may still begin a run. The next message need not wait for that.
        if (Option.isNone(run)) {
          lateStop = yield* started.pipe(
            Effect.flatMap((begun) => stopRuns(begun, null)),
            Effect.forkIn(work),
          );
        }
      }).pipe(Effect.forkIn(work));
      abandoned = { now, done };
    });

    const deliver = Effect.gen(function* () {
      if (onlyFollow && unreadRun !== null) {
        return { runs: [unreadRun], mayHaveLaterRun: true, startedFrom: null } as const;
      }
      return yield* deliverCursorCloudMessage({
        prompt: yield* makePrompt(
          turnInput,
          agentId,
          onlyFollow && message.text.trim().length === 0
            ? "Continue where you left off."
            : message.text,
        ),
        agentExists: agentExists(providerThread),
        idempotencyKey: `${agentId}:${message.messageId}`,
        startingPoint: resolveCursorCloudStartingPoint({
          cwd: turnInput.runtimePolicy.cwd ?? providerSession.cwd,
          branch: turnInput.appThread.worktreePath === null ? turnInput.appThread.branch : null,
        }).pipe(Effect.provideContext(platform)),
        unreadRun,
        offer,
        request,
      });
    });

    yield* Effect.uninterruptibleMask((restore) =>
      restore(deliver).pipe(
        Effect.onInterrupt(() => abandon),
        Effect.flatMap((delivery) => announce(turnInput, agentId, delivery)),
        Effect.catchTags({
          CursorCloudError: (error) => refuse(turnInput, agentId, error, !onlyFollow),
        }),
      ),
    ).pipe(Effect.provideContext(platform));
  });

  const steerTurn = Effect.fn("CursorCloudAdapter.steerTurn")(function* (
    steer: ProviderAdapter.ProviderAdapterSteerInput,
  ) {
    const declined = new ProviderAdapter.ProviderAdapterSteerDeclinedError({
      driver,
      providerThreadId: steer.providerThread.id,
      providerTurnId: steer.providerTurnId,
    });
    const { text, attachments } = steer.message;
    const turn = active;
    const runId = turn?.runs.at(-1);
    if (
      turn === null ||
      runId === undefined ||
      turn.providerTurn.id !== steer.providerTurnId ||
      turn.input.runtimePolicy.interactionMode === "plan" ||
      attachments.length > 0 ||
      text.trim().length === 0
    ) {
      return yield* declined;
    }
    const answer = yield* client.steerRun({ agentId: turn.agentId, runId }, text).pipe(
      // Whatever Cursor did not say for certain is looked up before the turn ends.
      Effect.onExit((exit) =>
        Effect.sync(() => {
          const certain = Exit.isSuccess(exit)
            ? exit.value._tag === "NotDelivered" ||
              (exit.value._tag === "Queued" && exit.value.runId !== null)
            : Option.exists(
                Exit.findErrorOption(exit),
                (error) => error.reason !== "network" && error.reason !== "unknown",
              );
          if (!certain) turn.mayHaveLaterRun = true;
        }),
      ),
      Effect.timeoutOption("15 seconds"),
      Effect.orElseSucceed(() => Option.none()),
    );
    if (Option.isNone(answer) || answer.value._tag === "NotDelivered") return yield* declined;
    if (answer.value._tag === "Queued" && answer.value.runId !== null) {
      turn.runs = Arr.dedupe([...turn.runs, answer.value.runId]);
    }
  }, lock.withPermit);

  const cancelRuns = Effect.fnUntraced(function* (turn: Turn) {
    const { agentId } = turn;
    // With every run read, the follower may be looking up a later one right now.
    if (turn.mayHaveLaterRun || turn.read >= turn.runs.length) {
      const latest = yield* client.latestRun(agentId);
      if (latest !== null) turn.runs = Arr.dedupe([...turn.runs, latest]);
      turn.mayHaveLaterRun = false;
    }
    yield* Effect.forEach(
      turn.runs.slice(turn.read),
      (runId) => client.cancelRun({ agentId, runId }),
      { discard: true },
    );
  });

  const interruptTurn = Effect.fn("CursorCloudAdapter.interruptTurn")(function* (
    interrupt: ProviderAdapter.ProviderAdapterInterruptInput,
  ) {
    const turn = active;
    if (closed || turn === null || turn.providerTurn.id !== interrupt.providerTurnId) return;
    const cancelled = yield* cancelRuns(turn).pipe(
      Effect.retry({ while: isTransientCursorCloudError, schedule: Schedule.spaced("1 second") }),
      Effect.timeoutOption(INTERRUPT_TIMEOUT_MS),
      Effect.result,
    );
    if (Result.isFailure(cancelled) || Option.isNone(cancelled.success)) {
      return yield* new ProviderAdapter.ProviderAdapterInterruptTimeoutError({
        driver,
        providerThreadId: interrupt.providerThread.id,
        providerTurnId: interrupt.providerTurnId,
        timeoutMs: INTERRUPT_TIMEOUT_MS,
      });
    }
    const stopped = turn.runs[turn.read];
    if (stopped !== undefined) {
      // It may have pushed its branch before it was stopped.
      yield* client.getRun({ agentId: turn.agentId, runId: stopped }).pipe(
        Effect.timeout("5 seconds"),
        Effect.tap((run) =>
          Effect.sync(() => {
            turn.branch = pushedBranch(run, turn.view) ?? turn.branch;
          }),
        ),
        Effect.ignore,
      );
    }
    yield* Effect.uninterruptible(
      Effect.gen(function* () {
        if (turn.follower !== null) yield* Fiber.interrupt(turn.follower);
        const runId = turn.runs[turn.read];
        if (runId !== undefined) {
          yield* writeRows(turn, runId, finishCursorCloudRunView(turn.view, null, "interrupted"));
        }
        yield* settle(turn, { status: "interrupted" });
      }),
    );
  }, lock.withPermit);

  const ensureThread = Effect.fn("CursorCloudAdapter.ensureThread")(function* (
    ensure: ProviderAdapter.ProviderAdapterEnsureThreadInput,
  ) {
    const existing = ensure.existingProviderThread;
    if (
      existing &&
      (existing.driver !== driver || existing.providerInstanceId !== options.instanceId)
    ) {
      return yield* protocolError("This thread belongs to another provider.");
    }
    const now = yield* DateTime.now;
    let providerThread: OrchestrationV2ProviderThread;
    if (existing && !ensure.forceNewNativeThread && agentIdOf(existing) !== null) {
      providerThread = {
        ...existing,
        providerSessionId: input.providerSessionId,
        status: "idle",
        updatedAt: now,
      };
    } else {
      const agentId = `bc-${yield* random.uuidV4()}`;
      providerThread = {
        id:
          existing?.id ??
          derive.providerThread({
            driver,
            providerInstanceId: options.instanceId,
            nativeThreadId: agentId,
          }),
        driver,
        providerInstanceId: options.instanceId,
        providerSessionId: input.providerSessionId,
        appThreadId: ensure.threadId,
        ownerNodeId: null,
        nativeThreadRef: nativeRef(agentId, "weak"),
        nativeConversationHeadRef: null,
        status: "idle",
        firstRunOrdinal: null,
        lastRunOrdinal: null,
        handoffIds: [],
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
      };
    }
    yield* emit(providerThreadEvent(providerThread));
    return providerThread;
  });

  const runtime: ProviderAdapter.ProviderAdapterSessionRuntime = {
    instanceId: options.instanceId,
    driver,
    providerSessionId: input.providerSessionId,
    providerSession,
    events: Stream.fromQueue(events),
    ensureThread,
    resumeThread: Effect.fn("CursorCloudAdapter.resumeThread")(function* ({ providerThread }) {
      const agentId = agentIdOf(providerThread);
      const failed = (cause: unknown) =>
        new ProviderAdapter.ProviderAdapterResumeThreadError({
          driver,
          providerSessionId: input.providerSessionId,
          providerThreadId: providerThread.id,
          cause,
        });
      if (agentId === null) return yield* failed(protocolError("This thread has no cloud agent."));
      if (agentExists(providerThread)) {
        // Only a missing agent needs a new one. Anything else is reported when the turn starts.
        yield* client.latestRun(agentId).pipe(
          Effect.timeoutOption("15 seconds"),
          Effect.catchIf(
            (error) => error.reason !== "not_found",
            () => Effect.void,
          ),
          Effect.mapError(failed),
        );
      }
      const resumed: OrchestrationV2ProviderThread = {
        ...providerThread,
        providerSessionId: input.providerSessionId,
        status: "idle",
        updatedAt: yield* DateTime.now,
      };
      yield* emit(providerThreadEvent(resumed));
      return resumed;
    }),
    startTurn,
    resumeTurn: (resume) => startTurn(ProviderAdapter.resumeTurnInput(resume)),
    steerTurn,
    interruptTurn,
    respondToRuntimeRequest: (args) =>
      Effect.fail(
        new ProviderAdapter.ProviderAdapterRuntimeRequestResponseError({
          driver,
          requestId: args.requestId,
          cause: unsupported("answering requests"),
        }),
      ),
    readThreadSnapshot: (args) =>
      Effect.fail(
        new ProviderAdapter.ProviderAdapterReadThreadSnapshotError({
          driver,
          providerThreadId: args.providerThread.id,
          cause: unsupported("reading a thread's history"),
        }),
      ),
    rollbackThread: (args) =>
      Effect.fail(
        new ProviderAdapter.ProviderAdapterRollbackThreadError({
          driver,
          providerThreadId: args.providerThread.id,
          checkpointId: args.target.checkpointId,
          cause: unsupported("going back to an earlier message"),
        }),
      ),
    forkThread: (args) =>
      Effect.fail(
        new ProviderAdapter.ProviderAdapterForkThreadError({
          driver,
          providerThreadId: args.sourceProviderThread.id,
          cause: unsupported("forking a thread"),
        }),
      ),
  };
  return runtime;
});

export const makeCursorCloudAdapter = Effect.fn("makeCursorCloudAdapter")(function* (
  options: CursorCloudAdapterOptions,
) {
  const platform = yield* services;
  return ProviderAdapter.ProviderAdapter.of({
    instanceId: options.instanceId,
    driver,
    getCapabilities: Effect.fn("CursorCloudAdapter.getCapabilities")(function () {
      return Effect.succeed(CursorCloudCapabilities);
    }),
    planSelectionTransition: Effect.fn("CursorCloudAdapter.planSelectionTransition")(function () {
      return Effect.succeed(turnScopedSelectionTransition());
    }),
    openSession: Effect.fn("CursorCloudAdapter.openSession")(function* (input) {
      return yield* openSession(options, input).pipe(Effect.provideContext(platform));
    }),
  });
});
