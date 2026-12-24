import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { spawnAndCollect } from "@t3tools/provider-core/server/snapshotProbe";
import * as Effect from "effect/Effect";
import * as MutableHashMap from "effect/MutableHashMap";
import * as Option from "effect/Option";
import * as ChildProcess from "effect/process/ChildProcess";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import { makeCursorCloudAdapter } from "./adapter.ts";
import { CursorCloudClient, type CursorCloudSteerOutcome } from "./CursorCloudClient.ts";
import { CursorCloudError, type CursorCloudErrorReason } from "./errors.ts";
import {
  CursorCloudRunId,
  type CursorCloudAgentId,
  type CursorCloudRun,
  type CursorCloudRunEvent,
  type CursorCloudRunRef,
} from "./model.ts";

type Service = CursorCloudClient["Service"];

interface RunState {
  readonly events: ReadonlyArray<CursorCloudRunEvent>;
  readonly run: CursorCloudRun;
}

export interface FakeRun {
  readonly id: CursorCloudRunId;
  readonly prompt: string;
  readonly say: (...events: ReadonlyArray<CursorCloudRunEvent>) => Effect.Effect<void>;
  readonly end: (run?: Partial<CursorCloudRun>) => Effect.Effect<void>;
  readonly state: SubscriptionRef.SubscriptionRef<RunState>;
}

export const text = (value: string): CursorCloudRunEvent => ({ _tag: "Text", text: value });

/** A finished shell command. */
export const shell = (command: string, output: string): CursorCloudRunEvent => ({
  _tag: "Tool",
  callId: `call ${command}`,
  name: "run_terminal_cmd",
  status: "completed",
  args: { command },
  result: { success: { interleavedOutput: output } },
});

export const cloudError = (reason: CursorCloudErrorReason) =>
  new CursorCloudError({ reason, message: `Cursor said ${reason}.` });

/** Cursor's cloud as the live probes showed it: one agent has many runs, and only one at a time. */
export const makeFakeCursorCloud = Effect.fnUntraced(function* (
  options: {
    /** What the agent does with a new run. By default it answers "Done." and finishes. */
    readonly onRun?: (run: FakeRun) => Effect.Effect<void>;
    readonly override?: (cloud: Service, started: Queue.Dequeue<FakeRun>) => Partial<Service>;
  } = {},
) {
  const agents = MutableHashMap.empty<CursorCloudAgentId, { key: string; runs: Array<FakeRun> }>();
  /** Every request that changes something, in order. */
  const requests: Array<string> = [];
  const started = yield* Queue.unbounded<FakeRun>();
  let nextRun = 1;

  const agentOf = (agentId: CursorCloudAgentId) =>
    Effect.suspend(() => {
      const agent = Option.getOrUndefined(MutableHashMap.get(agents, agentId));
      return agent ? Effect.succeed(agent) : Effect.fail(cloudError("not_found"));
    });
  const runOf = ({ agentId, runId }: CursorCloudRunRef) =>
    agentOf(agentId).pipe(
      Effect.map((agent) => agent.runs.find((run) => run.id === runId)),
      Effect.filterOrFail(
        (run): run is FakeRun => run !== undefined,
        () => cloudError("not_found"),
      ),
    );
  const statusOf = (run: FakeRun) =>
    SubscriptionRef.get(run.state).pipe(Effect.map((state) => state.run.status));

  const startRun = Effect.fnUntraced(function* (agentId: CursorCloudAgentId, prompt: string) {
    const agent = yield* agentOf(agentId);
    const state = yield* SubscriptionRef.make<RunState>({
      events: [],
      run: { status: "running", text: null, error: null, branches: [] },
    });
    const run: FakeRun = {
      id: CursorCloudRunId.make(`run-${nextRun++}`),
      prompt,
      state,
      say: (...events) =>
        SubscriptionRef.update(state, (now) => ({ ...now, events: [...now.events, ...events] })),
      end: (end = {}) =>
        SubscriptionRef.update(state, (now) => ({
          events: [...now.events, { _tag: "Ended" as const }],
          run: { ...now.run, status: "finished" as const, ...end },
        })),
    };
    agent.runs.push(run);
    yield* options.onRun?.(run) ?? run.say(text("Done.")).pipe(Effect.andThen(run.end()));
    yield* Queue.offer(started, run);
    return run.id;
  });

  const cloud: Service = {
    latestRun: (agentId) =>
      agentOf(agentId).pipe(Effect.map((agent) => agent.runs.at(-1)?.id ?? null)),
    createAgent: Effect.fnUntraced(function* (prompt) {
      requests.push(`create ${prompt.text}`);
      const known = Option.getOrUndefined(MutableHashMap.get(agents, prompt.agentId));
      if (known) {
        return known.key === prompt.idempotencyKey
          ? known.runs[0]!.id
          : yield* cloudError("agent_exists");
      }
      MutableHashMap.set(agents, prompt.agentId, { key: prompt.idempotencyKey, runs: [] });
      return yield* startRun(prompt.agentId, prompt.text);
    }),
    sendMessage: Effect.fnUntraced(function* (prompt) {
      requests.push(`send ${prompt.text}`);
      const latest = (yield* agentOf(prompt.agentId)).runs.at(-1);
      if (latest && (yield* statusOf(latest)) === "running") return yield* cloudError("agent_busy");
      return yield* startRun(prompt.agentId, prompt.text);
    }),
    getRun: (ref) =>
      runOf(ref).pipe(
        Effect.flatMap((run) => SubscriptionRef.get(run.state)),
        Effect.map((state) => state.run),
      ),
    streamRun: (ref) =>
      Stream.unwrap(runOf(ref).pipe(Effect.map((run) => SubscriptionRef.changes(run.state)))).pipe(
        Stream.mapAccum(
          () => 0,
          (seen, state): readonly [number, ReadonlyArray<CursorCloudRunEvent>] => [
            state.events.length,
            state.events.slice(seen),
          ],
        ),
        Stream.takeUntil((event) => event._tag === "Ended"),
      ),
    steerRun: Effect.fnUntraced(function* (ref, message) {
      requests.push(`steer ${message}`);
      const run = yield* runOf(ref);
      if ((yield* statusOf(run)) === "running") {
        yield* run.say(text(`(read "${message}")`));
        return { _tag: "Delivered" } satisfies CursorCloudSteerOutcome;
      }
      const runId = yield* startRun(ref.agentId, message);
      return { _tag: "Queued", runId } satisfies CursorCloudSteerOutcome;
    }),
    cancelRun: Effect.fnUntraced(function* (ref) {
      requests.push(`cancel ${ref.runId}`);
      const run = yield* runOf(ref);
      if ((yield* statusOf(run)) === "running") yield* run.end({ status: "cancelled" });
    }),
  };

  const adapter = yield* makeCursorCloudAdapter({
    instanceId: ProviderInstanceId.make("cursor-cloud-test"),
  }).pipe(
    Effect.provideService(CursorCloudClient, { ...cloud, ...options.override?.(cloud, started) }),
  );
  return { adapter, requests, started, agents };
});

/** Makes `cwd` a checkout whose `main` is only known to be on GitHub. */
export const linkToGitHub = Effect.fnUntraced(function* (cwd: string) {
  for (const args of [
    ["init", "--quiet", "--initial-branch=main"],
    ["remote", "add", "origin", "https://github.com/acme/widgets.git"],
  ]) {
    yield* spawnAndCollect("git", ChildProcess.make("git", args, { cwd }));
  }
}, Effect.orDie);
