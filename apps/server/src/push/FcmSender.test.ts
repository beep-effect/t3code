// oxlint-disable-next-line effecttsgo/node-builtin-import -- Effect's Crypto has no generateKeyPairSync or verify.
import * as NodeCrypto from "node:crypto";
import * as NodeCryptoLayer from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import type * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as FcmSender from "./FcmSender.ts";

const { privateKey, publicKey } = NodeCrypto.generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
});
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const decodeJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const accountJson = (projectId: string) =>
  encodeJson({
    project_id: projectId,
    client_email: `push@${projectId}.iam.gserviceaccount.com`,
    private_key: privateKey,
  });

const authorized = (token: string) => Response.json({ access_token: token });
const sent = () => Response.json({ name: "messages/1" });
const input = { token: "device-token", bundleId: "com.example.app", data: { alert_id: "1" } };

const setKey = Effect.fnUntraced(function* (projectId: string) {
  const store = yield* ServerSecretStore.ServerSecretStore;
  yield* store.set(
    FcmSender.FCM_SERVICE_ACCOUNT_SECRET,
    new TextEncoder().encode(accountJson(projectId)),
  );
});

const setup = (responses: Array<Response>) => {
  const requests: Array<HttpClientRequest.HttpClientRequest> = [];
  const layer = FcmSender.layer.pipe(
    Layer.provideMerge(ServerSecretStore.layer),
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-fcm-sender-test-" })),
    Layer.provide(
      Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) => {
          requests.push(request);
          const response = responses.shift();
          return response === undefined
            ? Effect.die("unexpected request")
            : Effect.succeed(HttpClientResponse.fromWeb(request, response));
        }),
      ),
    ),
    Layer.provide(NodeCryptoLayer.layer),
    Layer.provide(NodeServices.layer),
  );
  return { requests, layer };
};

const bodyText = (request: HttpClientRequest.HttpClientRequest | undefined) =>
  request?.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "";

it.effect("signs in once, reuses the token, and follows a replaced key", () => {
  const { requests, layer } = setup([
    authorized("one"),
    sent(),
    sent(),
    authorized("two"),
    sent(),
    authorized("three"),
    sent(),
  ]);
  return Effect.gen(function* () {
    yield* setKey("first");
    const sender = yield* FcmSender.FcmSender;
    assert.strictEqual(yield* sender.send(input), "Sent");
    assert.strictEqual(yield* sender.send(input), "Sent");
    yield* TestClock.adjust("51 minutes");
    assert.strictEqual(yield* sender.send(input), "Sent");
    yield* setKey("second");
    assert.strictEqual(yield* sender.send(input), "Sent");

    const fcm = "https://fcm.googleapis.com/v1/projects";
    const google = "https://oauth2.googleapis.com/token";
    assert.deepStrictEqual(
      requests.map((request) => request.url),
      [
        google,
        `${fcm}/first/messages:send`,
        `${fcm}/first/messages:send`,
        google,
        `${fcm}/first/messages:send`,
        google,
        `${fcm}/second/messages:send`,
      ],
    );
    assert.strictEqual(requests[1]?.headers["authorization"], "Bearer one");
    assert.deepStrictEqual(decodeJson(bodyText(requests[1])), {
      message: {
        token: "device-token",
        data: { alert_id: "1" },
        android: {
          priority: "HIGH",
          ttl: "300s",
          restricted_package_name: "com.example.app",
        },
      },
    });

    const [header, claims, signature] = (
      new URLSearchParams(bodyText(requests[0])).get("assertion") ?? ""
    ).split(".");
    assert.isTrue(
      NodeCrypto.verify(
        "RSA-SHA256",
        new TextEncoder().encode(`${header}.${claims}`),
        publicKey,
        Buffer.from(signature ?? "", "base64url"),
      ),
    );
    assert.deepStrictEqual(decodeJson(Buffer.from(claims ?? "", "base64url").toString()), {
      iss: "push@first.iam.gserviceaccount.com",
      scope: "https://www.googleapis.com/auth/firebase.messaging",
      aud: google,
      iat: 0,
      exp: 3600,
    });
  }).pipe(Effect.provide(layer));
});

it.effect("signs in again after a 401, and after a failed sign-in", () => {
  const { requests, layer } = setup([
    new Response(null, { status: 503 }),
    authorized("stale"),
    new Response(null, { status: 401 }),
    authorized("fresh"),
    sent(),
  ]);
  return Effect.gen(function* () {
    yield* setKey("first");
    const sender = yield* FcmSender.FcmSender;
    assert.strictEqual(yield* sender.send(input), "Failed");
    assert.strictEqual(yield* sender.send(input), "Sent");
    assert.strictEqual(requests.at(-1)?.headers["authorization"], "Bearer fresh");
  }).pipe(Effect.provide(layer));
});

it.effect("tells a phone that is gone from a message Google refused", () => {
  const refusal = (errorCode: string) =>
    Response.json(
      {
        error: {
          status: "NOT_FOUND",
          details: [{ "@type": "type.googleapis.com/google.firebase.fcm.v1.FcmError", errorCode }],
        },
      },
      { status: 404 },
    );
  const { layer } = setup([
    authorized("one"),
    refusal("UNREGISTERED"),
    refusal("SENDER_ID_MISMATCH"),
    new Response("<html>", { status: 404 }),
  ]);
  return Effect.gen(function* () {
    yield* setKey("first");
    const sender = yield* FcmSender.FcmSender;
    assert.strictEqual(yield* sender.send(input), "Unregistered");
    assert.strictEqual(yield* sender.send(input), "Failed");
    assert.strictEqual(yield* sender.send(input), "Failed");
  }).pipe(Effect.provide(layer));
});
