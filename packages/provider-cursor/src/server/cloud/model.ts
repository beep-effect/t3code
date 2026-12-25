import { TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import * as Schema from "effect/Schema";

export const CURSOR_CLOUD_PROVIDER = ProviderDriverKind.make("cursorCloud");

export const CursorCloudAgentId = TrimmedNonEmptyString.check(
  Schema.isPattern(/^bc-[0-9a-f-]{36}$/),
).pipe(Schema.brand("CursorCloudAgentId"));
export type CursorCloudAgentId = typeof CursorCloudAgentId.Type;

export const CursorCloudRunId = TrimmedNonEmptyString.pipe(Schema.brand("CursorCloudRunId"));
export type CursorCloudRunId = typeof CursorCloudRunId.Type;

/** Where a new agent starts. Resolved once, before the agent's first message. */
export const CursorCloudStartingPoint = Schema.Struct({
  /** An https URL without credentials. */
  repositoryUrl: TrimmedNonEmptyString,
  /** A branch name or a commit sha. */
  ref: TrimmedNonEmptyString,
  /** What the user reads, such as "main" or "main at 1a2b3c4". */
  label: TrimmedNonEmptyString,
  hasLocalChanges: Schema.Boolean,
});
export type CursorCloudStartingPoint = typeof CursorCloudStartingPoint.Type;

export const CursorCloudRunStatus = Schema.Literals(["running", "finished", "error", "cancelled"]);
export type CursorCloudRunStatus = typeof CursorCloudRunStatus.Type;

export const CursorCloudRunRef = Schema.Struct({
  agentId: CursorCloudAgentId,
  runId: CursorCloudRunId,
});
export type CursorCloudRunRef = typeof CursorCloudRunRef.Type;

/** `text`, `error` and `branches` are only filled in once the run is no longer running. */
export const CursorCloudRun = Schema.Struct({
  status: CursorCloudRunStatus,
  /** The end of the final answer. It repairs a cut or expired stream. */
  text: Schema.NullOr(Schema.String),
  error: Schema.NullOr(
    Schema.Struct({ message: Schema.String, code: Schema.NullOr(Schema.String) }),
  ),
  branches: Schema.Array(
    Schema.Struct({
      repositoryUrl: Schema.String,
      branch: Schema.NullOr(TrimmedNonEmptyString),
    }),
  ),
});
export type CursorCloudRun = typeof CursorCloudRun.Type;

/**
 * The part of Cursor's event stream that T3 shows. Status messages differ between a live read and a
 * replay, so they are dropped and never decide whether a run is over.
 */
export const CursorCloudRunEvent = Schema.Union([
  Schema.TaggedStruct("Text", { text: Schema.String }),
  Schema.TaggedStruct("Thinking", { text: Schema.String }),
  Schema.TaggedStruct("Tool", {
    callId: Schema.String,
    name: Schema.String,
    status: Schema.Literals(["running", "completed", "error"]),
    args: Schema.Unknown,
    result: Schema.Unknown,
  }),
  Schema.TaggedStruct("Summary", { status: Schema.Literals(["running", "completed", "error"]) }),
  /** This read reached the run's end: the stream closed by itself after a final status and had content. */
  Schema.TaggedStruct("Ended", {}),
]);
export type CursorCloudRunEvent = typeof CursorCloudRunEvent.Type;
