import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { directPushUserId, type PushDevice } from "@t3tools/contracts/pushDevice";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import type { ServerConfig } from "@t3tools/contracts/server";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as MutableHashMap from "effect/MutableHashMap";
import * as MutableHashSet from "effect/MutableHashSet";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import type { SupervisorConnectionState } from "../connection/model.ts";
import type { EnvironmentRegistry } from "../connection/registry.ts";
import { removedWithRelay } from "../connection/routes.ts";
import type { EnvironmentCatalogState } from "./connections.ts";
import { createEnvironmentRpcCommand, runAtomCommand } from "./runtime.ts";

const RELEASE_WAIT = "3 seconds";

/**
 * Whether T3 Connect alerts this phone. The native code holds one identity, so direct alerts wait
 * until the account is known to be signed out.
 */
export type RelayAccountState = "unknown" | "signed-in" | "signed-out";

/** The account as alerts see it: T3 Connect cannot alert a build made with another Firebase project. */
export function alertsAccountState(
  account: RelayAccountState,
  ownFirebase: boolean,
): RelayAccountState {
  return ownFirebase && account === "signed-in" ? "signed-out" : account;
}

export interface DirectPushTarget {
  readonly environmentId: EnvironmentId;
  readonly generation: number;
}

/** Connected environments whose server can alert phones itself. */
export function createDirectPushTargetsAtom<E>(input: {
  readonly catalogValueAtom: Atom.Atom<EnvironmentCatalogState>;
  readonly stateAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<AsyncResult.AsyncResult<SupervisorConnectionState, E>>;
  readonly serverConfigValueAtom: (environmentId: EnvironmentId) => Atom.Atom<ServerConfig | null>;
}) {
  return Atom.make((get): ReadonlyArray<DirectPushTarget> => {
    const targets: Array<DirectPushTarget> = [];
    for (const environmentId of get(input.catalogValueAtom).entries.keys()) {
      const state = Option.getOrNull(AsyncResult.value(get(input.stateAtom(environmentId))));
      const config = get(input.serverConfigValueAtom(environmentId));
      if (state?.phase !== "connected") continue;
      if (config?.environment.capabilities.pushDevices !== true) continue;
      targets.push({ environmentId, generation: state.generation });
    }
    const previous = Option.getOrNull(get.self<ReadonlyArray<DirectPushTarget>>());
    return previous !== null && Equal.equals(previous, targets) ? previous : targets;
  }).pipe(Atom.withLabel("direct-push-targets"));
}

interface HeldRegistration {
  readonly key: string;
  readonly alerts: boolean;
}

/** Keeps this phone registered with each connected server that can alert it without T3 Connect. */
export function createDirectPush<R, E>(options: {
  readonly runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>;
  readonly registry: AtomRegistry.AtomRegistry;
  readonly targetsAtom: Atom.Atom<ReadonlyArray<DirectPushTarget>>;
  readonly accountAtom: Atom.Atom<RelayAccountState>;
  readonly loadDeviceId: () => Promise<string>;
  /** Null while notifications are off. Rejects while the phone has no push token to register. */
  readonly readDevice: (deviceId: string) => Promise<PushDevice | null>;
  /** Tells the native code which alerts are for this phone. */
  readonly configure: (deviceId: string, userId: string) => void;
}) {
  const { registry, targetsAtom, accountAtom } = options;
  const registerDevice = createEnvironmentRpcCommand(options.runtime, {
    label: "direct-push:register",
    tag: WS_METHODS.serverRegisterPushDevice,
  });
  const unregisterDevice = createEnvironmentRpcCommand(options.runtime, {
    label: "direct-push:unregister",
    tag: WS_METHODS.serverUnregisterPushDevice,
  });
  const quiet = { reportFailure: false } as const;

  const readyAtom = Atom.make(false).pipe(Atom.keepAlive, Atom.withLabel("direct-push-ready"));
  const held = MutableHashMap.empty<EnvironmentId, HeldRegistration>();
  const releasing = MutableHashSet.empty<EnvironmentId>();
  let running: Promise<boolean> | null = null;
  let rerun = false;
  let started = false;

  const publishReady = () =>
    registry.set(
      readyAtom,
      Array.from(MutableHashMap.values(held)).some((registration) => registration.alerts),
    );

  /** Resolves false when a server could not be told. */
  const sync = async (): Promise<boolean> => {
    const account = registry.get(accountAtom);
    if (account === "unknown") return true;
    const deviceId = await options.loadDeviceId();
    const device = account === "signed-out" ? await options.readDevice(deviceId) : null;
    // The account change that made this stale has asked for another run.
    if (registry.get(accountAtom) !== account) return true;
    // Before any server answers: signing out cleared the identity, and alerts can already arrive.
    if (device !== null) options.configure(deviceId, directPushUserId(deviceId));

    const signature = device === null ? "none" : JSON.stringify(device);
    const told = await Promise.all(
      registry.get(targetsAtom).map(async ({ environmentId, generation }) => {
        if (MutableHashSet.has(releasing, environmentId)) return true;
        const key = `${generation}|${signature}`;
        const current = Option.getOrNull(MutableHashMap.get(held, environmentId));
        // A server without a key may have been given one since.
        if (current?.key === key && (device === null || current.alerts)) return true;
        if (device === null) {
          const input = { environmentId, input: { deviceId } };
          const result = await runAtomCommand(registry, unregisterDevice, input, quiet);
          if (result._tag === "Failure") return false;
          MutableHashMap.set(held, environmentId, { key, alerts: false });
          return true;
        }
        const input = { environmentId, input: device };
        const result = await runAtomCommand(registry, registerDevice, input, quiet);
        if (result._tag === "Failure") {
          // The server may have stored it all the same, so what it holds is unknown.
          MutableHashMap.remove(held, environmentId);
          return false;
        }
        MutableHashMap.set(held, environmentId, { key, alerts: result.value.enabled });
        if (registry.get(accountAtom) === account) {
          options.configure(deviceId, result.value.userId);
        }
        return true;
      }),
    );
    publishReady();
    return told.every(Boolean);
  };

  /** Registers (again) now, or after the run already going. */
  const refresh = (): Promise<boolean> => {
    if (!started) return Promise.resolve(true);
    if (running !== null) {
      rerun = true;
      return running;
    }
    running = (async () => {
      let told: boolean;
      do {
        rerun = false;
        told = await sync().catch(() => false);
      } while (rerun);
      running = null;
      return told;
    })();
    return running;
  };

  /** Stops an environment's alerts before the app forgets it. Best effort. */
  const release = async (environmentId: EnvironmentId): Promise<void> => {
    if (!started) return;
    MutableHashSet.add(releasing, environmentId);
    const connected = registry
      .get(targetsAtom)
      .some((target) => target.environmentId === environmentId);
    if (connected) {
      const unregister = async () => {
        // A registration already on its way must not land after this.
        await running;
        const input = { environmentId, input: { deviceId: await options.loadDeviceId() } };
        await runAtomCommand(registry, unregisterDevice, input, quiet);
      };
      await Effect.runPromise(
        Effect.promise(() => unregister().catch(() => undefined)).pipe(
          Effect.timeoutOption(RELEASE_WAIT),
        ),
      );
    }
    MutableHashMap.remove(held, environmentId);
    publishReady();
  };

  return {
    /** True once a server that has a Google key holds this phone. */
    readyAtom,
    refresh,
    release,
    /** Stops the alerts of every environment that signing out of T3 Connect removes. */
    releaseRemovedWithRelay: async (catalog: EnvironmentCatalogState): Promise<void> => {
      await Promise.all(
        Array.from(catalog.entries.values())
          .filter(removedWithRelay)
          .map((entry) => release(entry.target.environmentId)),
      );
    },
    /** Until this runs, as on iOS, refreshing and releasing do nothing. */
    start: (): (() => void) => {
      started = true;
      const stopTargets = registry.subscribe(targetsAtom, (targets) => {
        for (const environmentId of Array.from(releasing)) {
          if (!targets.some((target) => target.environmentId === environmentId)) {
            MutableHashSet.remove(releasing, environmentId);
          }
        }
        void refresh();
      });
      const stopAccount = registry.subscribe(accountAtom, () => void refresh(), {
        immediate: true,
      });
      return () => {
        started = false;
        stopTargets();
        stopAccount();
      };
    },
  };
}
