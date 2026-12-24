import { assert, describe, it } from "@effect/vitest";
import { RunId } from "@t3tools/contracts/baseSchemas";
import * as AdapterContract from "@t3tools/provider-testing/adapterContract";
import * as AdapterHarness from "@t3tools/provider-testing/adapterHarness";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as MutableHashMap from "effect/MutableHashMap";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import {
  cloudError,
  linkToGitHub,
  makeFakeCursorCloud,
  shell,
  text,
  type FakeRun,
} from "./fakeCursorCloud.ts";
import { CURSOR_CLOUD_PROVIDER } from "./model.ts";

const openOptions = { runtimeMode: "full-access" } as const;

const contractFixture = Effect.fnUntraced(function* (
  { cwd }: AdapterContract.ContractContext,
  options?: Parameters<typeof makeFakeCursorCloud>[0],
) {
  yield* linkToGitHub(cwd);
  const { adapter } = yield* makeFakeCursorCloud(options);
  return { adapter, openOptions };
});

const stayRunning = (run: FakeRun) => run.say(text("Working."));

AdapterContract.suite("CursorCloudAdapter", {
  driver: CURSOR_CLOUD_PROVIDER,
  defaultModel: "composer-2.5",
  idle: contractFixture,
  basicTurn: contractFixture,
  multiTurn: contractFixture,
  interruptTurn: (context) => contractFixture(context, { onRun: stayRunning }),
  runtimeRequest: { unsupported: "A cloud run ends instead of waiting for an answer." },
  turnFailure: (context) =>
    contractFixture(context, {
      onRun: (run) => run.end({ status: "error", error: { message: "It broke.", code: null } }),
    }),
  usageLimitFailure: (context) =>
    contractFixture(context, {
      override: () => ({ createAgent: () => Effect.fail(cloudError("usage_limit")) }),
    }),
  transportCrashMidTurn: { unsupported: "The run goes on without a connection to T3 Code." },
  hungOpen: { unsupported: "Opening a session sends nothing to Cursor." },
  steerTurn: (context) =>
    Effect.gen(function* () {
      const running = yield* Deferred.make<FakeRun>();
      const fixture = yield* contractFixture(context, {
        onRun: (run) => stayRunning(run).pipe(Effect.andThen(Deferred.succeed(running, run))),
      });
      return {
        ...fixture,
        afterSteer: Deferred.await(running).pipe(Effect.flatMap((run) => run.end())),
      };
    }),
});

const setup = Effect.fnUntraced(function* (options?: Parameters<typeof makeFakeCursorCloud>[0]) {
  const fileSystem = yield* FileSystem.FileSystem;
  const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-cursor-cloud-" });
  yield* linkToGitHub(cwd);
  const cloud = yield* makeFakeCursorCloud(options);
  return {
    ...cloud,
    /** A T3 Code server process: it can go away while the cloud run goes on. */
    open: Effect.fnUntraced(function* () {
      const scope = yield* Scope.fork(yield* Effect.scope);
      const harness = yield* AdapterHarness.open(cloud.adapter, {
        cwd,
        model: "composer-2.5",
        ...openOptions,
      }).pipe(Scope.provide(scope));
      return { harness, close: Scope.close(scope, Exit.void) };
    }),
  };
});

describe("CursorCloudAdapter", () => {
  it.effect("reads the run that went on while T3 Code was away, without sending anything", () =>
    Effect.gen(function* () {
      const cloud = yield* setup({ onRun: stayRunning });
      const first = yield* cloud.open();
      const before = yield* first.harness.ensureThread();
      const turn = yield* before.startTurn("Fix the bug");
      const run = yield* Queue.take(cloud.started);
      yield* turn.awaitStarted();
      yield* first.harness.awaitEventOf(
        "provider_thread.updated",
        (event) => event.providerThread.nativeConversationHeadRef !== null,
      );
      const providerThread = before.currentProviderThread();
      yield* first.close;

      yield* run.say(
        text(" Fixed."),
        shell(
          "git push -u origin cursor/fix",
          "To https://github.com/acme/widgets\n * [new branch]      cursor/fix -> cursor/fix\n",
        ),
        shell(
          "cd ../docs && git pull && git push",
          "From https://github.com/acme/docs\n   1a2b3c4..5d6e7f8  main -> origin/main\nTo https://github.com/acme/docs\n   5d6e7f8..9a8b7c6  main -> main\n",
        ),
      );
      yield* run.end({ branches: [{ repositoryUrl: "github.com/acme/widgets", branch: null }] });

      const second = yield* cloud.open();
      const after = yield* second.harness.ensureThread({ existingProviderThread: providerThread });
      yield* after.resume();
      const { turn: continued, terminal } = yield* after.turn("", {
        restartContinuationOfRunId: RunId.make("run:before-restart"),
      });

      assert.equal(terminal.status, "completed");
      assert.equal(second.harness.assistantText(continued), "Working. Fixed.");
      assert.deepEqual(cloud.requests, ["create Fix the bug"]);
      assert.deepEqual(
        second.harness.eventsOf("thread_branch.updated").map((event) => event.branch),
        ["cursor/fix"],
      );
      assert.isNull(after.currentProviderThread().nativeConversationHeadRef);
    }).pipe(Effect.scoped, Effect.provide(AdapterHarness.testLayer())),
  );

  it.effect("leaves the cloud run alone when the session closes during a turn", () =>
    Effect.gen(function* () {
      const closing = yield* Deferred.make<void>();
      const cloud = yield* setup({
        onRun: stayRunning,
        override: (service) => ({
          streamRun: (run) =>
            service
              .streamRun(run)
              .pipe(
                Stream.ensuring(
                  Deferred.succeed(closing, undefined).pipe(Effect.andThen(Effect.yieldNow)),
                ),
              ),
        }),
      });
      const { harness, close } = yield* cloud.open();
      const thread = yield* harness.ensureThread();
      const turn = yield* thread.startTurn("Long task");
      yield* turn.awaitStarted();
      yield* TestClock.adjust("1 second");
      const closed = yield* Effect.forkChild(close);
      yield* Deferred.await(closing);
      yield* Effect.exit(turn.interrupt());
      yield* Fiber.join(closed);
      assert.deepEqual(cloud.requests, ["create Long task"]);
    }).pipe(Effect.scoped, Effect.provide(AdapterHarness.testLayer())),
  );

  it.effect.each(["arrives", "is lost", "takes over a minute"])(
    "cancels a run that Cursor accepted only after Stop, when its answer %s",
    (answer) =>
      Effect.gen(function* () {
        const accepting = yield* Deferred.make<void>();
        const accept = yield* Deferred.make<void>();
        const cancelled = yield* Deferred.make<void>();
        const cloud = yield* setup({
          onRun: stayRunning,
          override: (service) => ({
            createAgent: (prompt) =>
              Deferred.succeed(accepting, undefined).pipe(
                Effect.andThen(Deferred.await(accept)),
                Effect.andThen(service.createAgent(prompt)),
                Effect.filterOrFail(
                  () => answer !== "is lost",
                  () => cloudError("network"),
                ),
              ),
            cancelRun: (run) =>
              service.cancelRun(run).pipe(Effect.tap(Deferred.succeed(cancelled, undefined))),
          }),
        });
        const { harness } = yield* cloud.open();
        const thread = yield* harness.ensureThread();
        const starting = yield* Effect.forkChild(thread.startTurn("Never mind"));
        yield* Deferred.await(accepting);
        yield* Fiber.interrupt(starting);
        if (answer === "takes over a minute") yield* TestClock.adjust("2 minutes");
        yield* Deferred.succeed(accept, undefined);
        yield* Queue.take(cloud.started);
        yield* TestClock.adjust("5 seconds");
        yield* Deferred.await(cancelled);
        assert.deepEqual(cloud.requests, ["create Never mind", "cancel run-1"]);
      }).pipe(Effect.scoped, Effect.provide(AdapterHarness.testLayer())),
  );

  it.effect("cancels no older run after Stop when the message never reached Cursor", () =>
    Effect.gen(function* () {
      const sending = yield* Deferred.make<void>();
      const lose = yield* Deferred.make<void>();
      const cloud = yield* setup({
        override: (service) => ({
          sendMessage: (prompt) =>
            prompt.text === "Never mind"
              ? Deferred.succeed(sending, undefined).pipe(
                  Effect.andThen(Deferred.await(lose)),
                  Effect.andThen(Effect.fail(cloudError("network"))),
                )
              : service.sendMessage(prompt),
        }),
      });
      const { harness } = yield* cloud.open();
      const thread = yield* harness.ensureThread();
      yield* thread.turn("Fix the bug");
      const starting = yield* Effect.forkChild(thread.startTurn("Never mind"));
      yield* Deferred.await(sending);
      yield* Fiber.interrupt(starting);
      yield* Deferred.succeed(lose, undefined);
      yield* thread.turn("And the docs");
      assert.deepEqual(cloud.requests, ["create Fix the bug", "send And the docs"]);
    }).pipe(Effect.scoped, Effect.provide(AdapterHarness.testLayer())),
  );

  it.effect("starts one agent when the answer to the first request is lost", () =>
    Effect.gen(function* () {
      const lost = yield* Deferred.make<void>();
      const cloud = yield* setup({
        override: (service) => ({
          createAgent: (prompt) =>
            service
              .createAgent(prompt)
              .pipe(
                Effect.tap((runId) =>
                  Deferred.isDoneUnsafe(lost)
                    ? Effect.succeed(runId)
                    : Deferred.succeed(lost, undefined).pipe(
                        Effect.andThen(Effect.fail(cloudError("network"))),
                      ),
                ),
              ),
        }),
      });
      const { harness } = yield* cloud.open();
      const thread = yield* harness.ensureThread();
      const turn = yield* Effect.forkChild(thread.turn("Add a test"));
      yield* Deferred.await(lost);
      yield* TestClock.adjust("2 seconds");
      const { terminal } = yield* Fiber.join(turn);
      assert.equal(terminal.status, "completed");
      assert.equal(MutableHashMap.size(cloud.agents), 1);
      assert.equal(yield* Queue.size(cloud.started), 1);
    }).pipe(Effect.scoped, Effect.provide(AdapterHarness.testLayer())),
  );

  it.effect("follows a message that Cursor accepted although no answer came back", () =>
    Effect.gen(function* () {
      const attempts = yield* Queue.unbounded<number>();
      let attempt = 0;
      const cloud = yield* setup({
        override: (service) => ({
          sendMessage: (prompt) =>
            Effect.gen(function* () {
              attempt += 1;
              if (attempt === 3) yield* service.sendMessage(prompt);
              yield* Queue.offer(attempts, attempt);
              return yield* cloudError("network");
            }),
        }),
      });
      const { harness } = yield* cloud.open();
      const thread = yield* harness.ensureThread();
      yield* thread.turn("Fix the bug");
      const turn = yield* Effect.forkChild(thread.turn("And the docs"));
      for (let sent = 0; sent < 3; sent += 1) {
        yield* Queue.take(attempts);
        yield* TestClock.adjust("2 seconds");
      }
      const { terminal } = yield* Fiber.join(turn);
      assert.equal(terminal.status, "completed");
      assert.isUndefined(terminal.promptDropped);
      assert.deepEqual(cloud.requests, ["create Fix the bug", "send And the docs"]);
    }).pipe(Effect.scoped, Effect.provide(AdapterHarness.testLayer())),
  );

  it.effect("shows a steer that came too late as the next answer of the same turn", () =>
    Effect.gen(function* () {
      const cloud = yield* setup({
        onRun: (run) =>
          run.prompt === "Fix the bug"
            ? stayRunning(run)
            : run.say(text("Also done.")).pipe(Effect.andThen(run.end())),
        override: (service, started) => ({
          steerRun: (ref, message) =>
            Queue.take(started).pipe(
              Effect.flatMap((run) => run.end()),
              Effect.andThen(service.steerRun(ref, message)),
            ),
        }),
      });
      const { harness } = yield* cloud.open();
      const thread = yield* harness.ensureThread();
      const turn = yield* thread.startTurn("Fix the bug");
      yield* turn.awaitStarted();
      yield* turn.steer("And the docs");
      const terminal = yield* turn.awaitTerminal();
      assert.equal(terminal.status, "completed");
      assert.equal(harness.assistantText(turn), "Working.\nAlso done.");
      assert.deepEqual(cloud.requests, ["create Fix the bug", "steer And the docs"]);
      yield* harness.assertCanonicalInvariants();
    }).pipe(Effect.scoped, Effect.provide(AdapterHarness.testLayer())),
  );
});
