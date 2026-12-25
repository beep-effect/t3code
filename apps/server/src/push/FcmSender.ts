import * as Cache from "effect/Cache";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Signature from "effect/crypto/Signature";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Jwk from "effect/jose/Jwk";
import * as Jwt from "effect/jose/Jwt";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";

/** The Google service-account JSON. Without it the server sends no alerts of its own. */
export const FCM_SERVICE_ACCOUNT_SECRET = "fcm-service-account";

const TOKEN_URL = "https://oauth2.googleapis.com/token";
const HTTP_TIMEOUT = "10 seconds";

export const FcmServiceAccount = Schema.Struct({
  project_id: Schema.NonEmptyString,
  client_email: Schema.NonEmptyString,
  private_key: Schema.NonEmptyString,
});
/** An Option, since a decode error quotes its input, which here is the key. */
export const decodeFcmServiceAccount = Schema.decodeUnknownOption(
  Schema.fromJsonString(FcmServiceAccount),
);

const AssertionClaims = Schema.Struct({
  iss: Schema.String,
  scope: Schema.String,
  aud: Schema.String,
  iat: Schema.Int,
  exp: Schema.Int,
});
const decodeAccessToken = Schema.decodeUnknownEffect(
  Schema.Struct({ access_token: Schema.NonEmptyString }),
);
const decodeFcmError = Schema.decodeUnknownOption(
  Schema.Struct({
    error: Schema.Struct({
      details: Schema.optional(
        Schema.Array(
          Schema.Struct({
            "@type": Schema.optional(Schema.String),
            errorCode: Schema.optional(Schema.String),
          }),
        ),
      ),
    }),
  }),
);

class FcmSenderError extends Schema.TaggedError<FcmSenderError>()("FcmSenderError", {
  operation: Schema.Literals(["configuration", "authorize", "send"]),
  status: Schema.NullOr(Schema.Number),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message() {
    return `FCM ${this.operation} failed${this.status === null ? "" : ` (${this.status})`}.`;
  }
}
const isFcmSenderError = Schema.is(FcmSenderError);

export type FcmSendOutcome = "Sent" | "Unregistered" | "Failed";

export class FcmSender extends Context.Service<
  FcmSender,
  {
    readonly isConfigured: Effect.Effect<boolean>;
    /** Failures are logged here; a lost alert must not disturb the caller. */
    readonly send: (input: {
      readonly token: string;
      readonly bundleId: string;
      readonly data: Readonly<Record<string, string>>;
    }) => Effect.Effect<FcmSendOutcome>;
  }
>()("t3/push/FcmSender") {}

export const importFcmPrivateKey = (privateKey: string) =>
  Jwk.importPkcs8(Redacted.make(privateKey), "RS256");

const make = Effect.gen(function* () {
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const client = yield* HttpClient.HttpClient;
  const signature = yield* Signature.Signature;

  const authorize = Effect.fn("FcmSender.authorize")(function* (serviceAccountJson: string) {
    const decoded = decodeFcmServiceAccount(serviceAccountJson);
    if (Option.isNone(decoded)) {
      return yield* new FcmSenderError({ operation: "configuration", status: null });
    }
    const account = decoded.value;
    const issuedAt = Math.floor((yield* Clock.currentTimeMillis) / 1000);
    const assertion = yield* importFcmPrivateKey(account.private_key).pipe(
      Effect.flatMap((key) =>
        Jwt.sign(
          AssertionClaims,
          {
            iss: account.client_email,
            scope: "https://www.googleapis.com/auth/firebase.messaging",
            aud: TOKEN_URL,
            iat: issuedAt,
            exp: issuedAt + 3600,
          },
          key,
          { typ: "JWT" },
        ),
      ),
      Effect.provideService(Signature.Signature, signature),
      Effect.mapError(
        (cause) => new FcmSenderError({ operation: "configuration", status: null, cause }),
      ),
    );
    const response = yield* client.execute(
      HttpClientRequest.post(TOKEN_URL).pipe(
        HttpClientRequest.bodyUrlParams({
          grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
          assertion: Redacted.value(assertion),
        }),
      ),
    );
    if (response.status !== 200) {
      return yield* new FcmSenderError({ operation: "authorize", status: response.status });
    }
    const { access_token } = yield* response.json.pipe(Effect.flatMap(decodeAccessToken));
    return Redacted.make(access_token);
  });

  // Keyed on the account itself, so a key replaced from the CLI takes effect on the next alert.
  const accessTokens = yield* Cache.makeWith(
    (serviceAccountJson: string) =>
      authorize(serviceAccountJson).pipe(
        Effect.timeout(HTTP_TIMEOUT),
        Effect.mapError((cause) =>
          isFcmSenderError(cause)
            ? cause
            : new FcmSenderError({ operation: "authorize", status: null, cause }),
        ),
      ),
    { capacity: 1, timeToLive: (exit) => (Exit.isSuccess(exit) ? "50 minutes" : 0) },
  );

  const readServiceAccount = secrets
    .get(FCM_SERVICE_ACCOUNT_SECRET)
    .pipe(Effect.map(Option.map((bytes) => new TextDecoder().decode(bytes))));

  const post = Effect.fn("FcmSender.post")(function* (
    serviceAccountJson: string,
    projectId: string,
    input: Parameters<FcmSender["Service"]["send"]>[0],
  ) {
    const token = yield* Cache.get(accessTokens, serviceAccountJson);
    return yield* HttpClientRequest.post(
      `https://fcm.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/messages:send`,
    ).pipe(
      HttpClientRequest.bearerToken(token),
      HttpClientRequest.bodyJson({
        message: {
          token: input.token,
          data: input.data,
          android: {
            priority: "HIGH",
            ttl: "300s",
            restricted_package_name: input.bundleId,
          },
        },
      }),
      Effect.flatMap(client.execute),
      Effect.timeout(HTTP_TIMEOUT),
      Effect.mapError((cause) => new FcmSenderError({ operation: "send", status: null, cause })),
    );
  });

  const send = Effect.fn("FcmSender.send")(
    function* (input: Parameters<FcmSender["Service"]["send"]>[0]) {
      const stored = yield* readServiceAccount;
      if (Option.isNone(stored)) return "Failed" as const;
      const account = decodeFcmServiceAccount(stored.value);
      if (Option.isNone(account)) {
        return yield* new FcmSenderError({ operation: "configuration", status: null });
      }
      const projectId = account.value.project_id;
      let response = yield* post(stored.value, projectId, input);
      if (response.status === 401) {
        yield* Cache.invalidate(accessTokens, stored.value);
        response = yield* post(stored.value, projectId, input);
        if (response.status === 401) yield* Cache.invalidate(accessTokens, stored.value);
      }
      if (response.status >= 200 && response.status < 300) return "Sent" as const;
      const decoded = decodeFcmError(
        yield* response.json.pipe(
          Effect.timeout(HTTP_TIMEOUT),
          Effect.orElseSucceed(() => null),
        ),
      );
      const unregistered =
        Option.isSome(decoded) &&
        decoded.value.error.details?.some(
          (detail) =>
            detail["@type"] === "type.googleapis.com/google.firebase.fcm.v1.FcmError" &&
            detail.errorCode === "UNREGISTERED",
        ) === true;
      if (unregistered) return "Unregistered" as const;
      return yield* new FcmSenderError({ operation: "send", status: response.status });
    },
    Effect.catch((error) =>
      // The message only: a cause can carry the request, with its token and thread title.
      Effect.logWarning("Could not send an Android alert", { reason: error.message }).pipe(
        Effect.as("Failed" as const),
      ),
    ),
  );

  return FcmSender.of({
    isConfigured: readServiceAccount.pipe(
      Effect.map(Option.isSome),
      Effect.catch((error) =>
        Effect.logWarning("Could not read the Firebase key", { reason: error.message }).pipe(
          Effect.as(false),
        ),
      ),
    ),
    send,
  });
});

export const layer = Layer.effect(FcmSender, make);
