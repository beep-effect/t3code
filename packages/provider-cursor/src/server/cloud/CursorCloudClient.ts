import type { ModelSelection as CursorSdkModelSelection, Run, SDKMessage } from "@cursor/sdk";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { loadCursorSdk } from "../sdk.ts";
import { CursorCloudError, cursorCloudErrorFromSdk, explainRepository } from "./errors.ts";
import {
  CursorCloudRunId,
  type CursorCloudAgentId,
  type CursorCloudRun,
  type CursorCloudRunEvent,
  type CursorCloudRunRef,
  type CursorCloudStartingPoint,
} from "./model.ts";

export interface CursorCloudPrompt {
  readonly agentId: CursorCloudAgentId;
  readonly text: string;
  readonly images: ReadonlyArray<{ readonly data: string; readonly mimeType: string }>;
  readonly model: ModelSelection;
  readonly mode: "agent" | "plan";
}

export type CursorCloudSteerOutcome =
  | { readonly _tag: "Delivered" }
  /** The run had already ended. Cursor starts a new run with the message, or has queued it. */
  | { readonly _tag: "Queued"; readonly runId: CursorCloudRunId | null }
  | { readonly _tag: "NotDelivered" };

/** The only place that knows how Cursor's cloud API is called. */
export class CursorCloudClient extends Context.Service<
  CursorCloudClient,
  {
    /** `null` when the agent never had a run. Fails with `not_found` when there is no such agent. */
    readonly latestRun: (
      agentId: CursorCloudAgentId,
    ) => Effect.Effect<CursorCloudRunId | null, CursorCloudError>;
    /** Creates the agent with its first message. Safe to repeat with the same key and message. */
    readonly createAgent: (
      prompt: CursorCloudPrompt & {
        readonly startingPoint: CursorCloudStartingPoint;
        readonly idempotencyKey: string;
      },
    ) => Effect.Effect<CursorCloudRunId, CursorCloudError>;
    /** Not safe to repeat: every accepted call starts a run. */
    readonly sendMessage: (
      prompt: CursorCloudPrompt,
    ) => Effect.Effect<CursorCloudRunId, CursorCloudError>;
    readonly getRun: (run: CursorCloudRunRef) => Effect.Effect<CursorCloudRun, CursorCloudError>;
    /** Always from the run's first event. Only an `Ended` event proves that the read is complete. */
    readonly streamRun: (
      run: CursorCloudRunRef,
    ) => Stream.Stream<CursorCloudRunEvent, CursorCloudError>;
    readonly steerRun: (
      run: CursorCloudRunRef,
      text: string,
    ) => Effect.Effect<CursorCloudSteerOutcome, CursorCloudError>;
    /** Succeeds when the run has already ended. */
    readonly cancelRun: (run: CursorCloudRunRef) => Effect.Effect<void, CursorCloudError>;
  }
>()("@t3tools/provider-cursor/server/cloud/CursorCloudClient") {}

type CursorSdk = ReturnType<typeof loadCursorSdk>;
type OpenAgent = Awaited<ReturnType<CursorSdk["Agent"]["resume"]>>;

const decodeRunId = Schema.decodeUnknownEffect(CursorCloudRunId);

// `send` also opens the run's event stream. Closing the handle ends that stream, not the cloud run.
async function sendAndClose(
  agent: OpenAgent,
  prompt: CursorCloudPrompt,
  options: { readonly model: CursorSdkModelSelection; readonly idempotencyKey?: string },
): Promise<string> {
  try {
    const run = await agent.send(
      prompt.images.length === 0
        ? prompt.text
        : { text: prompt.text, images: prompt.images.map((image) => ({ ...image })) },
      { ...options, mode: prompt.mode },
    );
    return run.id;
  } finally {
    agent.close();
  }
}

// `getRun` handles have no public way to stop reading.
function stopReading(run: Run): void {
  const abort: unknown = Reflect.get(run, "abortClientStream");
  if (typeof abort === "function") Reflect.apply(abort, run, []);
}

function runFromSdk(run: Run): CursorCloudRun {
  return {
    status: run.status,
    text: run.result ?? null,
    error:
      run.error === undefined ? null : { message: run.error.message, code: run.error.code ?? null },
    branches: (run.git?.branches ?? []).map((entry) => ({
      repositoryUrl: entry.repoUrl,
      branch: entry.branch?.trim() || null,
    })),
  };
}

const RUN_END_STATUSES: ReadonlyArray<string> = ["FINISHED", "ERROR", "CANCELLED", "EXPIRED"];

function cursorCloudRunEvents(message: SDKMessage): ReadonlyArray<CursorCloudRunEvent> {
  switch (message.type) {
    case "assistant":
      return message.message.content.flatMap((block) =>
        block.type === "text" ? [{ _tag: "Text" as const, text: block.text }] : [],
      );
    case "thinking":
      return [{ _tag: "Thinking", text: message.text }];
    case "tool_call":
      return [
        {
          _tag: "Tool",
          callId: message.call_id,
          name: message.name,
          status: message.status,
          args: message.args,
          result: message.result,
        },
      ];
    case "summary":
      return [{ _tag: "Summary", status: message.status }];
    default:
      return [];
  }
}

interface ReadProgress {
  readonly hasContent: boolean;
  readonly atEnd: boolean;
}

// A failed or stopped read also just ends, but only Cursor's own stream delivers a final status.
const cursorCloudEventsFromSdk = <E, R>(
  messages: Stream.Stream<SDKMessage, E, R>,
): Stream.Stream<CursorCloudRunEvent, E, R> =>
  messages.pipe(
    Stream.mapAccum(
      (): ReadProgress => ({ hasContent: false, atEnd: false }),
      (progress, message): readonly [ReadProgress, ReadonlyArray<CursorCloudRunEvent>] => {
        const events = cursorCloudRunEvents(message);
        return [
          {
            hasContent: progress.hasContent || events.length > 0,
            atEnd: message.type === "status" && RUN_END_STATUSES.includes(message.status),
          },
          events,
        ];
      },
      {
        onHalt: (progress) =>
          progress.hasContent && progress.atEnd ? [{ _tag: "Ended" as const }] : [],
      },
    ),
  );

export const make = (input: {
  /** Read for every call, so signing out or replacing the key takes effect at once. */
  readonly apiKey: Effect.Effect<string, CursorCloudError>;
  readonly sdkModel: (selection: ModelSelection) => CursorSdkModelSelection;
}): CursorCloudClient["Service"] => {
  const call = <A>(operation: (sdk: CursorSdk, apiKey: string) => Promise<A>) =>
    input.apiKey.pipe(
      Effect.flatMap((apiKey) =>
        Effect.tryPromise({
          try: async () => operation(loadCursorSdk(), apiKey),
          catch: cursorCloudErrorFromSdk,
        }),
      ),
    );

  const openRun = (run: CursorCloudRunRef) =>
    call((sdk, apiKey) =>
      sdk.Agent.getRun(run.runId, { runtime: "cloud", agentId: run.agentId, apiKey }),
    );

  const acceptedRun = (id: string) =>
    decodeRunId(id).pipe(Effect.mapError(cursorCloudErrorFromSdk));

  const resumeAndSend = (prompt: CursorCloudPrompt) =>
    call(async (sdk, apiKey) => {
      const model = input.sdkModel(prompt.model);
      const agent = await sdk.Agent.resume(prompt.agentId, { apiKey, model, cloud: {} });
      return sendAndClose(agent, prompt, { model });
    });

  return CursorCloudClient.of({
    latestRun: Effect.fn("CursorCloudClient.latestRun")(function* (agentId) {
      const agent = yield* call((sdk, apiKey) => sdk.Agent.get(agentId, { apiKey }));
      const runId = agent.runtime === "cloud" ? agent.latestRunId : undefined;
      return runId === undefined ? null : yield* acceptedRun(runId);
    }),
    createAgent: Effect.fn("CursorCloudClient.createAgent")(function* (prompt) {
      const { startingPoint, idempotencyKey } = prompt;
      const runId = yield* call(async (sdk, apiKey) => {
        const model = input.sdkModel(prompt.model);
        const agent = await sdk.Agent.create({
          apiKey,
          agentId: prompt.agentId,
          model,
          mode: prompt.mode,
          cloud: {
            repos: [{ url: startingPoint.repositoryUrl, startingRef: startingPoint.ref }],
            autoCreatePR: false,
            skipReviewerRequest: true,
          },
        });
        return sendAndClose(agent, prompt, { model, idempotencyKey });
      }).pipe(Effect.mapError(explainRepository(startingPoint.repositoryUrl)));
      return yield* acceptedRun(runId);
    }),
    sendMessage: Effect.fn("CursorCloudClient.sendMessage")(function* (prompt) {
      const runId = yield* resumeAndSend(prompt).pipe(
        Effect.catchIf(
          (error) => error.reason === "agent_archived",
          () =>
            call((sdk, apiKey) => sdk.Agent.unarchive(prompt.agentId, { apiKey })).pipe(
              Effect.andThen(resumeAndSend(prompt)),
            ),
        ),
      );
      return yield* acceptedRun(runId);
    }),
    getRun: Effect.fn("CursorCloudClient.getRun")(function* (run) {
      return runFromSdk(yield* openRun(run));
    }),
    streamRun: (run) =>
      Stream.unwrap(
        Effect.gen(function* () {
          const handle = yield* openRun(run);
          yield* Effect.addFinalizer(() => Effect.sync(() => stopReading(handle)));
          const messages = yield* Effect.try({
            try: () => handle.stream(),
            catch: cursorCloudErrorFromSdk,
          });
          return cursorCloudEventsFromSdk(
            Stream.fromAsyncIterable(messages, cursorCloudErrorFromSdk),
          );
        }),
      ),
    steerRun: Effect.fn("CursorCloudClient.steerRun")(function* (run, text) {
      const handle = yield* openRun(run);
      if (handle.steer === undefined) return { _tag: "NotDelivered" };
      const outcome = yield* call(async () => handle.steer?.(text)).pipe(
        Effect.map(Option.fromUndefinedOr),
        Effect.catchIf(
          (error) => error.reason === "feature_unavailable" || error.reason === "usage_limit",
          () => Effect.succeedNone,
        ),
      );
      if (Option.isNone(outcome) || outcome.value === "revert_to_followup") {
        return { _tag: "NotDelivered" };
      }
      if (outcome.value === "complete_delivered") return { _tag: "Delivered" };
      const queued = outcome.value.run;
      return { _tag: "Queued", runId: queued === undefined ? null : yield* acceptedRun(queued.id) };
    }),
    cancelRun: Effect.fn("CursorCloudClient.cancelRun")(function* (run) {
      yield* call((sdk, apiKey) =>
        sdk.Agent.cancelRun(run.runId, { runtime: "cloud", agentId: run.agentId, apiKey }),
      ).pipe(
        Effect.catchIf(
          (error) => error.reason === "run_ended" || error.reason === "not_found",
          () => Effect.void,
        ),
      );
    }),
  });
};
