import type {
  ProviderConsumeResetCreditOutcome,
  ServerProviderResetCreditOption,
  ServerProviderResetCredits,
  ServerProviderUsageLimits,
} from "@t3tools/contracts/providerUsageLimits";
import { claudeUsageResponseToLimits } from "./claudeUsageLimits.ts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Predicate from "effect/Predicate";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

const API_BASE = "https://api.anthropic.com";
const PROGRAM = "cedar_ember";
const GRANT_ID = /^[a-z0-9_-]{1,40}$/;
const REQUEST_ID = /^[A-Za-z0-9_-]{1,64}$/;
const COMPLETE_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

const Credentials = Schema.Struct({
  claudeAiOauth: Schema.optional(Schema.Struct({ accessToken: Schema.optional(Schema.String) })),
});
const Config = Schema.Struct({
  oauthAccount: Schema.optional(
    Schema.Struct({
      organizationUuid: Schema.optional(Schema.String),
      accountUuid: Schema.optional(Schema.Unknown),
    }),
  ),
});
const Grant = Schema.Struct({
  id: Schema.String.check(Schema.isPattern(GRANT_ID)),
  resets_left: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  ends_at: Schema.optional(Schema.NullOr(Schema.String)),
  paused: Schema.optional(Schema.Boolean),
  usable_now: Schema.optional(Schema.Boolean),
  clears: Schema.optional(Schema.Array(Schema.Unknown)),
  type: Schema.optional(Schema.Unknown),
  gives_back_weekly: Schema.optional(Schema.Boolean),
});
const decodeGrant = Schema.decodeUnknownOption(Grant);
const CedarEmber = Schema.Struct({
  eligible: Schema.Boolean,
  grants: Schema.optional(Schema.Array(Schema.Unknown)),
  next_grant_id: Schema.optional(Schema.NullOr(Schema.String)),
});
const UsageWindow = Schema.Struct({
  utilization: Schema.NullOr(Schema.Finite),
  resets_at: Schema.optional(Schema.NullOr(Schema.String)),
});
const decodeScoped = Schema.decodeUnknownOption(
  Schema.Struct({
    kind: Schema.Literal("weekly_scoped"),
    percent: Schema.Finite,
    resets_at: Schema.optional(Schema.NullOr(Schema.String)),
    scope: Schema.Struct({ model: Schema.Struct({ display_name: Schema.NonEmptyString }) }),
  }),
);
const UsageResponse = Schema.Struct({
  five_hour: Schema.optional(Schema.NullOr(UsageWindow)),
  seven_day: Schema.optional(Schema.NullOr(UsageWindow)),
  limits: Schema.optional(Schema.NullOr(Schema.Array(Schema.Unknown))),
  cedar_ember: Schema.optional(Schema.NullOr(Schema.Unknown)),
});
const decodeCedarEmber = Schema.decodeUnknownOption(CedarEmber);
const ClaimResponse = Schema.Struct({
  result: Schema.Literals([
    "reset",
    "already_used",
    "not_limited",
    "cooldown",
    "ineligible",
    "unavailable",
  ]),
});

const RESET_CREDIT_FAILURES = {
  malformedCredit: "Claude returned a malformed reset credit.",
  loginUnreadable: "Claude could not read its login.",
  accountUnreadable: "Claude could not read its account.",
  signedOut: "Sign in to Claude again to redeem resets.",
  rateLimited: "Claude is rate limiting resets. Try again soon.",
  coolingDown: "Claude resets are cooling down. Try again later.",
  unconfirmed:
    "Claude could not confirm the reset. If you are still limited in a moment, try again.",
  requestFailed: "Claude could not redeem the reset.",
} as const;

/** Names a failure without the original, whose request, path or value can hold the login or account. */
function summarizeFailure(cause: unknown): string {
  if (HttpClientError.isHttpClientError(cause)) {
    const status = cause.response?.status;
    if (status !== undefined) {
      return cause.reason._tag === "StatusCodeError"
        ? `HTTP ${status}`
        : `HTTP ${status}, ${cause.reason._tag}`;
    }
    let source: unknown = cause.reason;
    for (let depth = 0; depth < 5 && Predicate.isObject(source); depth += 1) {
      const code = Reflect.get(source, "code");
      if (typeof code === "string" && /^[A-Z][A-Z0-9_]{1,40}$/.test(code)) return code;
      source = Reflect.get(source, "cause");
    }
    return cause.reason._tag;
  }
  if (Predicate.isTagged(cause, "PlatformError")) {
    return (cause as PlatformError.PlatformError).reason._tag;
  }
  return Predicate.hasProperty(cause, "_tag") && typeof cause._tag === "string"
    ? cause._tag
    : "unknown error";
}

class ClaudeRequestFailure extends Schema.TaggedError<ClaudeRequestFailure>()(
  "ClaudeRequestFailure",
  { summary: Schema.String },
) {
  static from(cause: unknown) {
    return new ClaudeRequestFailure({ summary: summarizeFailure(cause) });
  }

  override get message(): string {
    return this.summary;
  }
}

const logReadFailure = (read: string) =>
  Effect.tapError((cause: unknown) =>
    Effect.logWarning("Claude credit read failed.", { read, reason: summarizeFailure(cause) }),
  );

class ClaudeResetCreditError extends Schema.TaggedError<ClaudeResetCreditError>()(
  "ClaudeResetCreditError",
  {
    reason: Schema.Literals(
      Object.keys(RESET_CREDIT_FAILURES) as Array<keyof typeof RESET_CREDIT_FAILURES>,
    ),
    cause: Schema.optional(ClaudeRequestFailure),
  },
) {
  override get message(): string {
    const message = RESET_CREDIT_FAILURES[this.reason];
    return this.cause === undefined
      ? message
      : `${message.replace(/\.$/, "")} (${this.cause.summary}).`;
  }
}

const isClaudeResetCreditError = Schema.is(ClaudeResetCreditError);

/** Retry unanswered or unconfirmed claims with the same request ID. */
export const isSettledClaudeResetCreditFailure = (error: unknown) =>
  isClaudeResetCreditError(error) &&
  error.reason !== "requestFailed" &&
  error.reason !== "unconfirmed";

const isFutureTimestamp = (value: string, nowMs: number) => {
  if (!COMPLETE_TIMESTAMP.test(value)) return false;
  const [year, month, day] = value.slice(0, 10).split("-").map(Number);
  return (
    Date.parse(value) > nowMs && Date.UTC(year!, month! - 1, day!) <= Date.UTC(year!, month!, 0)
  );
};

// Claude Code's own grouping: a grant that gives back weekly usage is a Fable reset, else its
// declared type, else what it clears.
const RESET_KINDS = {
  session: { label: "5-hour reset", description: "Refills your 5-hour limit." },
  weekly: { label: "Weekly reset", description: "Refills your weekly limit." },
  fable: {
    label: "Fable reset",
    description:
      "Refills your Fable allowance and gives back what Fable used on your weekly limit. It doesn't reset your whole week.",
  },
  full: { label: "Full reset", description: "Refills your 5-hour and weekly limits." },
} as const;
type ResetKind = keyof typeof RESET_KINDS;

export function resetWindowIds(option: ServerProviderResetCreditOption | undefined) {
  switch (option?.label) {
    case RESET_KINDS.session.label:
      return ["five_hour"];
    case RESET_KINDS.weekly.label:
      return ["seven_day"];
    case RESET_KINDS.fable.label:
      return ["seven_day", "seven_day_fable"];
    default:
      return ["five_hour", "seven_day"];
  }
}

const grantKind = (grant: typeof Grant.Type): ResetKind => {
  if (grant.gives_back_weekly) return "fable";
  if (grant.type === "session" || grant.type === "weekly" || grant.type === "full") {
    return grant.type;
  }
  const clears = grant.clears ?? [];
  const session = clears.includes("five_hour");
  const other = clears.some((limit) => limit !== "five_hour");
  return session && !other ? "session" : other && !session ? "weekly" : "full";
};

export function claudeResetCreditsToContract(
  block: unknown,
  nowMs: number,
): ServerProviderResetCredits | undefined {
  const parsed = decodeCedarEmber(block);
  if (Option.isNone(parsed) || !parsed.value.eligible) return undefined;
  const live = (parsed.value.grants ?? [])
    .flatMap((raw) => Option.toArray(decodeGrant(raw)))
    .filter(
      (grant) =>
        !grant.paused &&
        grant.usable_now &&
        (grant.ends_at == null || isFutureTimestamp(grant.ends_at, nowMs)),
    );
  const next = live.find((grant) => grant.id === parsed.value.next_grant_id);
  const expiresAt = (grant: typeof Grant.Type | undefined) => {
    const at = grant?.ends_at ? DateTime.make(grant.ends_at) : Option.none();
    return Option.isSome(at) ? DateTime.formatIso(at.value) : undefined;
  };
  const byKind = new Map<ResetKind, Array<typeof Grant.Type>>();
  for (const grant of live) {
    if (grant.resets_left === 0) continue;
    const kind = grantKind(grant);
    byKind.set(kind, [...(byKind.get(kind) ?? []), grant]);
  }
  const options = (Object.keys(RESET_KINDS) as Array<ResetKind>).flatMap(
    (kind): Array<ServerProviderResetCreditOption> => {
      const grants = byKind.get(kind);
      const target = grants?.[0];
      if (!grants || !target) return [];
      const optionExpiresAt = expiresAt(target);
      return [
        {
          creditId: target.id,
          ...RESET_KINDS[kind],
          availableCount: grants.reduce((sum, grant) => sum + grant.resets_left, 0),
          ...(optionExpiresAt ? { expiresAt: optionExpiresAt } : {}),
        },
      ];
    },
  );
  const nextExpiresAt = expiresAt(next);
  return {
    availableCount: next ? live.reduce((sum, grant) => sum + grant.resets_left, 0) : 0,
    ...(nextExpiresAt ? { nextExpiresAt } : {}),
    ...(next ? { nextCreditId: next.id } : {}),
    ...(next ? { options } : {}),
  };
}

const readJson = Effect.fn("claudeResetCredits.readJson")(function* <S extends Schema.Top>(
  schema: S,
  file: string,
) {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.readFileString(file).pipe(
    Effect.catchTags({
      PlatformError: (error) =>
        error.reason._tag === "NotFound" ? Effect.succeed("{}") : Effect.fail(error),
    }),
    Effect.flatMap(Schema.decodeEffect(Schema.fromJsonString(schema))),
  );
});

const readAccessToken = Effect.fn("claudeResetCredits.readAccessToken")(function* (
  configDir: string,
) {
  if ((yield* HostProcess.Platform) === "darwin") return undefined;
  const path = yield* Path.Path;
  const credentials = yield* readJson(Credentials, path.join(configDir, ".credentials.json"));
  return credentials.claudeAiOauth?.accessToken?.trim() || undefined;
});

const withClaudeHeaders = (token: string, version: string) =>
  HttpClientRequest.setHeaders({
    authorization: `Bearer ${token}`,
    "anthropic-beta": "oauth-2025-04-20",
    "user-agent": `claude-cli/${version} (external, cli)`,
  });

type Credits = Pick<ServerProviderUsageLimits, "resetCredits" | "prepaidCredits" | "creditStatus">;

const PrepaidBalance = Schema.Struct({
  amount: Schema.Natural,
  currency: Schema.optional(Schema.String),
});

const decodeBalance = Schema.decodeUnknownOption(PrepaidBalance);

export function decodePrepaidCredits(value: unknown): Credits["prepaidCredits"] {
  const balance = decodeBalance(value);
  if (Option.isNone(balance) || (balance.value.currency ?? "USD").toUpperCase() !== "USD")
    return [];
  // Claude reports zero for every account that never bought credits.
  if (balance.value.amount === 0) return [];
  return [
    { id: "prepaid", label: "Prepaid credits", unit: "usd", remaining: balance.value.amount / 100 },
  ];
}

const unavailable = (message: string): Credits => ({ creditStatus: { unavailable: { message } } });
const Profile = Schema.Struct({ organization: Schema.Struct({ uuid: Schema.NonEmptyString }) });

/** Null when Claude refuses the token, undefined when the read failed and is worth repeating. */
export const readSetupOrganization = Effect.fn("Claude.readSetupOrganization")(
  function* (token: string, version: string) {
    const client = yield* HttpClient.HttpClient;
    const response = yield* client.execute(
      HttpClientRequest.get(API_BASE + "/api/oauth/profile").pipe(
        withClaudeHeaders(token, version),
      ),
    );
    if (response.status === 401 || response.status === 403) return null;
    const profile = yield* HttpClientResponse.schemaBodyJson(Profile)(
      yield* HttpClientResponse.filterStatusOk(response),
    );
    return profile.organization.uuid;
  },
  Effect.timeout("5 seconds"),
  logReadFailure("organization"),
  Effect.orElseSucceed(() => undefined),
);

const readPrepaid = Effect.fn("Claude.readPrepaid")(
  function* (
    token: string,
    version: string,
    organization: string,
  ): Effect.fn.Return<Credits, unknown, HttpClient.HttpClient> {
    const client = yield* HttpClient.HttpClient;
    const response = yield* client.execute(
      HttpClientRequest.get(
        API_BASE +
          "/api/oauth/organizations/" +
          encodeURIComponent(organization) +
          "/prepaid/credits",
      ).pipe(withClaudeHeaders(token, version)),
    );
    if (response.status === 401 || response.status === 403)
      return unavailable("Claude denied prepaid credit access for this sign-in.");
    return {
      prepaidCredits: decodePrepaidCredits(
        yield* (yield* HttpClientResponse.filterStatusOk(response)).json,
      ),
    };
  },
  Effect.timeout("5 seconds"),
  logReadFailure("prepaid"),
  Effect.orElseSucceed((): Credits => ({})),
);

// Claude limits usage reads made within a minute or so of each other and answers Retry-After: 0,
// so close checks share one read. Checks run about every five minutes.
const RESET_READING_FRESH_MS = 4 * 60_000;
const RESET_READING_KEPT_MS = 30 * 60_000;
const MIN_RETRY_MS = 60_000;

type ResetWindows = ReturnType<typeof claudeUsageResponseToLimits>["limits"]["windows"];

interface StoredReading {
  readonly token: string;
  readonly retryAt: number;
  readonly last?:
    | {
        readonly at: number;
        readonly value: Pick<Credits, "resetCredits"> & { readonly windows: ResetWindows };
      }
    | undefined;
}

/** The last usage read of one login, so close checks share it and a limited read keeps it. */
export interface ResetReading {
  readonly stored: Ref.Ref<StoredReading | undefined>;
  /** Held for a whole read, so that no read stores what it learned before another change. */
  readonly lock: Semaphore.Semaphore;
}

export const makeResetReading: Effect.Effect<ResetReading> = Effect.all({
  stored: Ref.make<StoredReading | undefined>(undefined),
  lock: Semaphore.make(1),
});

/** Drops credits that a redemption made stale. A running cooldown stays. */
export const forgetResetReading = ({ lock, stored }: ResetReading) =>
  lock.withPermits(1)(Ref.update(stored, (current) => current && { ...current, last: undefined }));

const requestResets = Effect.fn("Claude.requestResets")(function* (token: string, version: string) {
  const client = yield* HttpClient.HttpClient;
  const response = yield* client.execute(
    HttpClientRequest.get(API_BASE + "/api/oauth/usage", {
      urlParams: { cedar_ember: "1", skip_spend: "1" },
    }).pipe(withClaudeHeaders(token, version)),
  );
  if (response.status === 401 || response.status === 403) return { _tag: "denied" as const };
  if (response.status === 429) {
    const now = DateTime.toEpochMillis(yield* DateTime.now);
    const after = response.headers["retry-after"];
    const time =
      after === undefined
        ? now
        : Number.isFinite(Number(after))
          ? now + Number(after) * 1000
          : Date.parse(after);
    return {
      _tag: "limited" as const,
      retryAt: Math.max(Number.isFinite(time) ? time : now, now + MIN_RETRY_MS),
    };
  }
  const body = yield* HttpClientResponse.schemaBodyJson(UsageResponse)(
    yield* HttpClientResponse.filterStatusOk(response),
  );
  const now = yield* DateTime.now;
  const checkedAt = DateTime.formatIso(now);
  const window = (value: typeof body.seven_day) =>
    value ? { utilization: value.utilization, resets_at: value.resets_at ?? null } : null;
  const model_scoped = (body.limits ?? [])
    .flatMap((row) => Option.toArray(decodeScoped(row)))
    .map((row) => ({
      display_name: row.scope.model.display_name,
      utilization: row.percent,
      resets_at: row.resets_at ?? null,
    }));
  const { limits } = claudeUsageResponseToLimits({
    checkedAt,
    response: {
      rate_limits_available: true,
      rate_limits: {
        five_hour: window(body.five_hour),
        seven_day: window(body.seven_day),
        model_scoped,
      },
    },
  });
  return {
    _tag: "read" as const,
    at: DateTime.toEpochMillis(now),
    value: {
      resetCredits: claudeResetCreditsToContract(body.cedar_ember, DateTime.toEpochMillis(now)),
      windows: limits.windows.map((entry) => ({ ...entry, checkedAt })),
    },
  };
});

const readResets = Effect.fn("Claude.readResets")(function* (
  token: string,
  version: string,
  stored: Ref.Ref<StoredReading | undefined>,
) {
  const current = yield* Ref.get(stored);
  const previous = current?.token === token ? current : undefined;
  const now = DateTime.toEpochMillis(yield* DateTime.now);
  const age = previous?.last ? now - previous.last.at : Infinity;
  if (previous?.last && age < RESET_READING_FRESH_MS) return previous.last.value;
  const kept = age < RESET_READING_KEPT_MS ? previous?.last?.value : undefined;
  const limited = unavailable("Claude rate limited reset credit checks. Try again later.");
  if (previous && previous.retryAt > now) return kept ?? limited;
  const result = yield* requestResets(token, version).pipe(
    Effect.timeout("10 seconds"),
    logReadFailure("resets"),
    Effect.orElseSucceed(() => ({ _tag: "failed" as const })),
  );
  switch (result._tag) {
    case "failed":
      return kept ?? {};
    case "denied":
      yield* Ref.set(stored, undefined);
      return unavailable("Claude denied reset credit access for this sign-in.");
    case "limited":
      yield* Ref.set(stored, { token, retryAt: result.retryAt, last: previous?.last });
      return kept ?? limited;
    case "read":
      yield* Ref.set(stored, { token, retryAt: 0, last: result });
      return result.value;
  }
});

export const readClaudeCredits = Effect.fn("Claude.readCredits")(
  function* (
    configDir: string,
    version: string,
    setupToken: string | undefined,
    organization: string | undefined,
    reading?: ResetReading,
  ) {
    const token = setupToken ?? (yield* readAccessToken(configDir));
    if (!token) return { windows: [] };
    const { lock, stored } = reading ?? (yield* makeResetReading);
    const [resets, prepaid] = yield* Effect.all(
      [
        lock.withPermits(1)(readResets(token, version, stored)),
        organization
          ? readPrepaid(token, version, organization)
          : // Claude refuses credit reads to a setup token without the profile scope, whatever
            // organization is set, so there is nothing for the user to fix.
            Effect.succeed(
              setupToken
                ? {}
                : unavailable(
                    "Claude credits require organization access. Sign in to Claude again for this instance.",
                  ),
            ),
      ],
      { concurrency: "unbounded" },
    );
    const windows = "windows" in resets ? resets.windows : [];
    if (!organization) return { ...prepaid, windows };
    return { ...prepaid, ...resets, windows };
  },
  logReadFailure("login"),
  Effect.orElseSucceed(() => ({ windows: [] })),
);

export const readClaudeOauthAccount = (accountConfigPath: string) =>
  readJson(Config, accountConfigPath).pipe(
    Effect.map((config) => config.oauthAccount),
    Effect.orElseSucceed(() => undefined),
  );

export const readClaudeOrganizationId = (accountConfigPath: string) =>
  readClaudeOauthAccount(accountConfigPath).pipe(
    Effect.map((account) => account?.organizationUuid?.trim() || undefined),
  );

export const claudeAccountConfigPath = Effect.fn("claudeAccountConfigPath")(function* (
  configDir: string | undefined,
) {
  const path = yield* Path.Path;
  return configDir
    ? path.join(configDir, ".claude.json")
    : path.join(yield* HostProcess.HomeDirectory, ".claude.json");
});

const CLAIM_OUTCOMES = {
  reset: "reset",
  not_limited: "nothingToReset",
  already_used: "alreadyRedeemed",
  ineligible: "noCredit",
} as const satisfies Record<string, ProviderConsumeResetCreditOutcome>;

/** requestId is the claim's idempotency key. */
export const consumeClaudeResetCredit = Effect.fn("consumeClaudeResetCredit")(function* (input: {
  readonly configDir: string;
  readonly accountConfigPath: string;
  readonly version: string;
  readonly setup?: { readonly token: string; readonly organization: string };
  readonly grantId: string;
  readonly requestId: string;
}) {
  if (!GRANT_ID.test(input.grantId) || !REQUEST_ID.test(input.requestId)) {
    return yield* new ClaudeResetCreditError({ reason: "malformedCredit" });
  }
  const token =
    input.setup?.token ??
    (yield* readAccessToken(input.configDir).pipe(
      Effect.mapError(
        (cause) =>
          new ClaudeResetCreditError({
            reason: "loginUnreadable",
            cause: ClaudeRequestFailure.from(cause),
          }),
      ),
    ));
  const organization =
    input.setup?.organization ??
    (yield* readJson(Config, input.accountConfigPath).pipe(
      Effect.map((config) => config.oauthAccount?.organizationUuid?.trim()),
      Effect.mapError(
        (cause) =>
          new ClaudeResetCreditError({
            reason: "accountUnreadable",
            cause: ClaudeRequestFailure.from(cause),
          }),
      ),
    ));
  if (!token || !organization) {
    return yield* new ClaudeResetCreditError({ reason: "signedOut" });
  }
  const client = yield* HttpClient.HttpClient;
  const response = yield* client
    .execute(
      HttpClientRequest.post(
        new URL(
          `/api/organizations/${encodeURIComponent(organization)}/reset_rate_limits`,
          API_BASE,
        ),
      ).pipe(
        withClaudeHeaders(token, input.version),
        HttpClientRequest.bodyJsonUnsafe({
          program: PROGRAM,
          grant_id: input.grantId,
          request_id: input.requestId,
        }),
      ),
    )
    .pipe(
      Effect.timeout("25 seconds"),
      Effect.mapError(
        (cause) =>
          new ClaudeResetCreditError({
            reason: "requestFailed",
            cause: ClaudeRequestFailure.from(cause),
          }),
      ),
    );
  if (response.status === 429) {
    return yield* new ClaudeResetCreditError({ reason: "rateLimited" });
  }
  if (response.status === 401 || response.status === 403) {
    return yield* new ClaudeResetCreditError({ reason: "signedOut" });
  }
  const body = yield* HttpClientResponse.filterStatusOk(response).pipe(
    Effect.flatMap(HttpClientResponse.schemaBodyJson(ClaimResponse)),
    Effect.timeout("25 seconds"),
    Effect.mapError(
      (cause) =>
        new ClaudeResetCreditError({
          reason: "requestFailed",
          cause: ClaudeRequestFailure.from(cause),
        }),
    ),
  );
  if (body.result === "cooldown") {
    return yield* new ClaudeResetCreditError({ reason: "coolingDown" });
  }
  // Unknown outcomes retain the request ID so retries address the same claim.
  if (body.result === "unavailable") {
    return yield* new ClaudeResetCreditError({ reason: "unconfirmed" });
  }
  return CLAIM_OUTCOMES[body.result];
});
