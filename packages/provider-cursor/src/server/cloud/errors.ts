import type { OrchestrationV2ProviderFailureClass } from "@t3tools/contracts/orchestrationV2";
import * as Schema from "effect/Schema";

import { isCursorUsageLimitError } from "../CursorAgentSdk.ts";

export const CursorCloudErrorReason = Schema.Literals([
  "unauthenticated",
  "forbidden",
  "usage_limit",
  "repository_not_connected",
  "invalid_request",
  /** The idempotency key was used before with other content: this message's agent already exists. */
  "message_already_sent",
  /** Another message created the agent. */
  "agent_exists",
  "agent_archived",
  "agent_busy",
  "run_ended",
  "not_found",
  "feature_unavailable",
  /** No answer from Cursor, so the request may or may not have taken effect. */
  "network",
  "unknown",
]);
export type CursorCloudErrorReason = typeof CursorCloudErrorReason.Type;

export class CursorCloudError extends Schema.TaggedError<CursorCloudError>()("CursorCloudError", {
  reason: CursorCloudErrorReason,
  message: Schema.String,
  retryAfterMs: Schema.optional(Schema.Number),
  cause: Schema.optional(Schema.Defect()),
}) {}

export const CURSOR_CLOUD_SIGN_IN_MESSAGE =
  "Sign in to Grok Build, or add CURSOR_API_KEY to Cursor Cloud, in Settings, Providers.";

const REASON_BY_CODE: Readonly<Record<string, CursorCloudErrorReason>> = {
  unauthenticated: "unauthenticated",
  feature_unavailable: "feature_unavailable",
  idempotency_key_reused: "message_already_sent",
  agent_id_conflict: "agent_exists",
  agent_archived: "agent_archived",
  agent_busy: "agent_busy",
  run_not_cancellable: "run_ended",
  invalid_model: "invalid_request",
};

const REASON_BY_NAME: Readonly<Record<string, CursorCloudErrorReason>> = {
  AuthenticationError: "unauthenticated",
  IntegrationNotConnectedError: "repository_not_connected",
  FeatureUnavailableError: "feature_unavailable",
  AgentBusyError: "agent_busy",
  AgentNotFoundError: "not_found",
  NetworkError: "network",
  ConfigurationError: "invalid_request",
};

function reasonFromStatus(status: number): CursorCloudErrorReason {
  if (status === 401) return "unauthenticated";
  if (status === 402 || status === 403) return "forbidden";
  if (status === 404 || status === 410) return "not_found";
  if (status === 400 || status === 422) return "invalid_request";
  return status === 408 || status >= 500 ? "network" : "unknown";
}

const read = (cause: unknown, key: string): unknown =>
  typeof cause === "object" && cause !== null ? Reflect.get(cause, key) : undefined;

// The SDK's classes are minified and load lazily, so their names and codes are what identifies them.
function reasonFromSdk(cause: unknown): CursorCloudErrorReason {
  if (isCursorUsageLimitError(cause)) return "usage_limit";
  const code = read(cause, "code");
  const name = read(cause, "name");
  const status = read(cause, "status");
  const byCode = typeof code === "string" ? REASON_BY_CODE[code] : undefined;
  if (byCode !== undefined) return byCode;
  // Cursor uses one class for 400 and 404, so the status says more than that name.
  if (name === "ConfigurationError" && typeof status === "number") return reasonFromStatus(status);
  const byName = typeof name === "string" ? REASON_BY_NAME[name] : undefined;
  if (byName !== undefined) return byName;
  if (typeof status === "number") return reasonFromStatus(status);
  return name === "UnknownAgentError" ? "network" : "unknown";
}

const UNEXPLAINED = "Cursor could not do this.";

export function cursorCloudErrorFromSdk(cause: unknown): CursorCloudError {
  const reason = reasonFromSdk(cause);
  const raw = read(cause, "message");
  const said = typeof raw === "string" ? raw.replace(/^(?:\[\w+\]\s*)+/, "").trim() : "";
  const helpUrl = read(cause, "helpUrl");
  const retryAfterMs = read(cause, "retryAfterMs");
  return new CursorCloudError({
    reason,
    message:
      reason === "unauthenticated"
        ? CURSOR_CLOUD_SIGN_IN_MESSAGE
        : reason === "network"
          ? "Could not reach Cursor."
          : [
              said === "" || said === "Error" ? UNEXPLAINED : said,
              typeof helpUrl === "string" ? helpUrl : "",
            ]
              .join(" ")
              .trim(),
    ...(typeof retryAfterMs === "number" ? { retryAfterMs } : {}),
    cause,
  });
}

/** Cursor does not say which repository it cannot open, and for most hosts gives no reason at all. */
export const explainRepository = (repositoryUrl: string) => (error: CursorCloudError) =>
  error.reason === "invalid_request" &&
  (error.message === UNEXPLAINED || error.message.startsWith("The SCM integration "))
    ? new CursorCloudError({
        reason: "repository_not_connected",
        message: `Cursor could not start an agent on ${repositoryUrl.replace("https://", "")}. Check that this repository is connected under Integrations on https://cursor.com/dashboard`,
        cause: error.cause,
      })
    : error;

export function cursorCloudFailureClass(
  reason: CursorCloudErrorReason,
): OrchestrationV2ProviderFailureClass {
  switch (reason) {
    case "usage_limit":
      return "usage_limit";
    case "unauthenticated":
    case "forbidden":
      return "permission_error";
    case "network":
      return "transport_error";
    case "repository_not_connected":
    case "invalid_request":
      return "validation_error";
    default:
      return "provider_error";
  }
}
