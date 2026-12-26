import { assert, it } from "@effect/vitest";
import { AuthSessionId } from "@t3tools/contracts/baseSchemas";
import type { PushDevice } from "@t3tools/contracts/pushDevice";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as AuthSessions from "./AuthSessions.ts";
import * as PushDevices from "./PushDevices.ts";
import * as SqlitePersistence from "./Sqlite.ts";

const layer = Layer.mergeAll(PushDevices.layer, AuthSessions.layer).pipe(
  Layer.provide(SqlitePersistence.layerMemory),
);

const phone = (deviceId: string, pushToken: string): PushDevice => ({
  deviceId,
  platform: "android",
  bundleId: "com.example.app",
  pushToken,
  preferences: {
    notificationsEnabled: true,
    notifyOnApproval: true,
    notifyOnInput: true,
    notifyOnCompletion: true,
    notifyOnFailure: true,
  },
});

const signIn = Effect.fnUntraced(function* (id: string) {
  const sessions = yield* AuthSessions.AuthSessionRepository;
  const sessionId = AuthSessionId.make(id);
  const issuedAt = yield* DateTime.now;
  yield* sessions.create({
    sessionId,
    subject: id,
    scopes: ["orchestration:read"],
    method: "bearer-access-token",
    client: {
      label: null,
      ipAddress: null,
      userAgent: null,
      deviceType: "mobile",
      os: null,
      browser: null,
    },
    issuedAt,
    expiresAt: DateTime.add(issuedAt, { days: 30 }),
  });
  return sessionId;
});

it.effect("stops listing a phone once its session is revoked", () =>
  Effect.gen(function* () {
    const devices = yield* PushDevices.PushDeviceRepository;
    const sessions = yield* AuthSessions.AuthSessionRepository;
    const kept = yield* signIn("kept");
    const lost = yield* signIn("lost");
    yield* devices.upsert(kept, phone("kept-phone", "token"));
    yield* devices.upsert(lost, phone("lost-phone", "token"));
    yield* sessions.revoke({ sessionId: lost, revokedAt: yield* DateTime.now });

    const listed = yield* devices.list();
    assert.deepStrictEqual(
      listed.map((device) => device.deviceId),
      ["kept-phone"],
    );
  }).pipe(Effect.provide(layer)),
);

it.effect("keeps a phone that registered a new token when its old one is dropped", () =>
  Effect.gen(function* () {
    const devices = yield* PushDevices.PushDeviceRepository;
    const session = yield* signIn("session");
    yield* devices.upsert(session, phone("phone", "old"));
    yield* devices.upsert(session, phone("phone", "new"));

    yield* devices.removeToken({ deviceId: "phone", pushToken: "old" });
    assert.lengthOf(yield* devices.list(), 1);
    yield* devices.removeToken({ deviceId: "phone", pushToken: "new" });
    assert.lengthOf(yield* devices.list(), 0);
  }).pipe(Effect.provide(layer)),
);
