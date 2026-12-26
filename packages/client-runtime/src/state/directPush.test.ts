import { expect, it } from "@effect/vitest";
import type { AuthSessionState } from "@t3tools/contracts/auth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { directPushUserId, type PushDevice } from "@t3tools/contracts/pushDevice";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { PrimaryConnectionTarget, type PreparedConnection } from "../connection/model.ts";
import { EnvironmentRegistry } from "../connection/registry.ts";
import { EnvironmentSupervisor } from "../connection/supervisor.ts";
import * as RpcHttp from "../rpc/http.ts";
import type { RpcSession } from "../rpc/session.ts";
import { createDirectPush, type DirectPushTarget, type RelayAccountState } from "./directPush.ts";

const environmentId = EnvironmentId.make("home");
const target = new PrimaryConnectionTarget({
  environmentId,
  label: "Home",
  httpBaseUrl: "https://home.example.test",
  wsBaseUrl: "wss://home.example.test",
});
const prepared: PreparedConnection = {
  environmentId,
  label: target.label,
  httpBaseUrl: target.httpBaseUrl,
  socketUrl: `${target.wsBaseUrl}/ws`,
  httpAuthorization: { _tag: "Bearer", token: "bearer-token" },
  target,
};
const pairedSession = {
  authenticated: true,
  auth: {
    policy: "remote-reachable",
    bootstrapMethods: [],
    sessionMethods: [],
    sessionCookieName: "t3_session",
  },
  scopes: ["orchestration:read"],
} satisfies AuthSessionState;
const deviceId = "phone";
const device: PushDevice = {
  deviceId,
  platform: "android",
  bundleId: "com.example.app",
  pushToken: "token",
  preferences: {
    notificationsEnabled: true,
    notifyOnApproval: true,
    notifyOnInput: true,
    notifyOnCompletion: true,
    notifyOnFailure: true,
  },
};

it.effect(
  "keeps the server's copy of a phone in step with its account, settings and connection",
  () =>
    Effect.gen(function* () {
      const calls: Array<string> = [];
      const client = {
        [WS_METHODS.serverRegisterPushDevice]: ({ pushToken }: PushDevice) =>
          Effect.sync(() => {
            calls.push(`register ${pushToken}`);
            return { enabled: true, userId: directPushUserId(deviceId) };
          }),
        [WS_METHODS.serverUnregisterPushDevice]: () =>
          Effect.sync(() => {
            calls.push("unregister");
          }),
      } as unknown as RpcSession["client"];
      const supervisor = EnvironmentSupervisor.of({
        target,
        prepared: yield* SubscriptionRef.make(Option.some(prepared)),
        session: yield* SubscriptionRef.make(Option.some({ client })),
      } as unknown as EnvironmentSupervisor["Service"]);
      const environments = EnvironmentRegistry.of({
        run: (_id, effect) => Effect.provideService(effect, EnvironmentSupervisor, supervisor),
        followStream: (_id, stream) =>
          Stream.provideService(stream, EnvironmentSupervisor, supervisor),
      } as Pick<
        EnvironmentRegistry["Service"],
        "run" | "followStream"
      > as EnvironmentRegistry["Service"]);
      const registry = yield* Effect.acquireRelease(
        Effect.sync(() => AtomRegistry.make()),
        (atoms) => Effect.sync(() => atoms.dispose()),
      );
      const targetsAtom = Atom.make<ReadonlyArray<DirectPushTarget>>([
        { environmentId, generation: 1 },
      ]).pipe(Atom.keepAlive);
      const accountAtom = Atom.make<RelayAccountState>("unknown").pipe(Atom.keepAlive);
      const identities: Array<string> = [];
      let current: PushDevice | null = device;
      const push = createDirectPush({
        runtime: Atom.runtime(
          Layer.mergeAll(
            Layer.succeed(EnvironmentRegistry, environments),
            RpcHttp.layerRemoteHttpClient(async () => Response.json(pairedSession)),
          ),
        ),
        registry,
        targetsAtom,
        accountAtom,
        loadDeviceId: async () => deviceId,
        readDevice: async () => current,
        configure: (_deviceId, userId) => identities.push(userId),
      });
      const after = Effect.fn("after")(function* (change: () => void) {
        calls.length = 0;
        change();
        expect(yield* Effect.promise(() => push.refresh())).toBe(true);
        return [...calls];
      });

      yield* Effect.acquireRelease(
        Effect.sync(() => push.start()),
        (stop) => Effect.sync(stop),
      );
      expect(yield* after(() => {})).toEqual([]);

      // T3 Connect owns the phone's one identity, so direct alerts must not overwrite it.
      expect(yield* after(() => registry.set(accountAtom, "signed-in"))).toEqual(["unregister"]);
      expect(identities).toEqual([]);

      expect(yield* after(() => registry.set(accountAtom, "signed-out"))).toEqual([
        "register token",
      ]);
      expect(new Set(identities)).toEqual(new Set([directPushUserId(deviceId)]));
      expect(registry.get(push.readyAtom)).toBe(true);
      expect(yield* after(() => {})).toEqual([]);

      expect(yield* after(() => (current = { ...device, pushToken: "rotated" }))).toEqual([
        "register rotated",
      ]);
      expect(
        yield* after(() => registry.set(targetsAtom, [{ environmentId, generation: 2 }])),
      ).toEqual(["register rotated"]);

      expect(yield* after(() => (current = null))).toEqual(["unregister"]);
      expect(registry.get(push.readyAtom)).toBe(false);

      yield* after(() => (current = device));
      calls.length = 0;
      yield* Effect.promise(() => push.release(environmentId));
      expect(calls).toEqual(["unregister"]);
      // Still connected until the app forgets it, and must not be registered again meanwhile.
      expect(yield* after(() => {})).toEqual([]);
    }),
);
