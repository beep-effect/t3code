import {
  alertsAccountState,
  createDirectPush,
  createDirectPushTargetsAtom,
  type RelayAccountState,
} from "@t3tools/client-runtime/state/direct-push";
import { resolveThreadAlertKinds } from "@t3tools/client-runtime/state/thread-alert-kinds";
import * as Atom from "effect/reactivity/Atom";
import Constants from "expo-constants";
import * as Notifications from "expo-notifications";
import { AppState, Platform } from "react-native";

import { environmentCatalog } from "../../connection/catalog";
import { connectionAtomRuntime } from "../../connection/runtime";
import { runtime } from "../../lib/runtime";
import { loadOrCreateAgentAwarenessDeviceId, loadPreferences } from "../../persistence/imperative";
import { appAtomRegistry } from "../../state/atom-registry";
import { serverEnvironment } from "../../state/server";
import { configureAndroidAgentNotifications, usesOwnFirebase } from "./androidNotifications";
import {
  getRelayAccountState,
  nativePushTokenRegistration,
  subscribeRelayAccountState,
} from "./remoteRegistration";

const relayAccountStateAtom = Atom.make((get): RelayAccountState => {
  const read = () => alertsAccountState(getRelayAccountState(), usesOwnFirebase());
  get.addFinalizer(subscribeRelayAccountState(() => get.setSelf(read())));
  return read();
}).pipe(Atom.withLabel("mobile:relay-account-state"));

export const directPushTargetsAtom = createDirectPushTargetsAtom({
  catalogValueAtom: environmentCatalog.catalogValueAtom,
  stateAtom: environmentCatalog.stateAtom,
  serverConfigValueAtom: serverEnvironment.configValueAtom,
});

let registeredPushToken: string | null = null;

export const directPush = createDirectPush({
  runtime: connectionAtomRuntime,
  registry: appAtomRegistry,
  targetsAtom: directPushTargetsAtom,
  accountAtom: relayAccountStateAtom,
  loadDeviceId: loadOrCreateAgentAwarenessDeviceId,
  readDevice: async (deviceId) => {
    const { notificationsEnabled, pushToken } = await runtime.runPromise(
      nativePushTokenRegistration(),
    );
    if (!notificationsEnabled) return null;
    const bundleId = Constants.expoConfig?.android?.package?.trim();
    if (!pushToken || !bundleId) throw new Error("This build has no push token.");
    registeredPushToken = pushToken;
    const preferences = await loadPreferences();
    const appVersion = Constants.expoConfig?.version;
    return {
      deviceId,
      platform: "android",
      bundleId,
      pushToken,
      ...(appVersion ? { appVersion } : {}),
      preferences: {
        notificationsEnabled,
        ...resolveThreadAlertKinds(preferences.notificationsOnlyWhenNeeded === true),
      },
    };
  },
  configure: (deviceId, userId) => configureAndroidAgentNotifications(deviceId, userId, false),
});

/** Lets connected servers alert this phone when T3 Connect does not. Android only. */
export function installDirectPush(): () => void {
  if (Platform.OS !== "android") return () => {};
  const stop = directPush.start();
  // Reading the token also fires this listener, so only a different token counts as a change.
  const tokens = Notifications.addPushTokenListener((token) => {
    if (typeof token.data === "string" && token.data.trim() !== registeredPushToken) {
      void directPush.refresh();
    }
  });
  const appState = AppState.addEventListener("change", (state) => {
    if (state === "active") void directPush.refresh();
  });
  return () => {
    stop();
    tokens.remove();
    appState.remove();
  };
}
