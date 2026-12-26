import {
  alertsAccountState,
  createDirectPush,
  createDirectPushTargetsAtom,
  type RelayAccountState,
} from "@t3tools/client-runtime/state/direct-push";
import { resolveThreadAlertKinds } from "@t3tools/client-runtime/state/thread-alert-kinds";
import * as Atom from "effect/reactivity/Atom";
import { Platform } from "nitro-ui-core";

import { ANDROID_OWN_FIREBASE } from "../../cloud/config.ts";
import { loadOrCreateDeviceId } from "../../connection/backgroundActivity.ts";
import { connectionAtomRuntime } from "../../connection/runtime.ts";
import { onAppStateChange } from "../../platform/deviceSignals.ts";
import { t3Platform } from "../../platform/native.ts";
import { cloudAccountAtom, cloudAccountLoadedAtom } from "../../state/cloud.ts";
import { environmentCatalog } from "../../state/environments.ts";
import { loadPreferences, readPreferences } from "../../state/preferences.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { appUrlScheme, readPushToken } from "./pushRegistration.ts";

const relayAccountStateAtom = Atom.make((get): RelayAccountState => {
  if (!get(cloudAccountLoadedAtom)) return "unknown";
  return alertsAccountState(
    get(cloudAccountAtom) === null ? "signed-out" : "signed-in",
    ANDROID_OWN_FIREBASE,
  );
}).pipe(Atom.withLabel("nitro:relay-account-state"));

export const directPushTargetsAtom = createDirectPushTargetsAtom({
  catalogValueAtom: environmentCatalog.catalogValueAtom,
  stateAtom: environmentCatalog.stateAtom,
  serverConfigValueAtom: serverEnvironment.configValueAtom,
});

export const directPush = createDirectPush({
  runtime: connectionAtomRuntime,
  registry: appAtomRegistry,
  targetsAtom: directPushTargetsAtom,
  accountAtom: relayAccountStateAtom,
  loadDeviceId: async () => loadOrCreateDeviceId(),
  readDevice: async (deviceId) => {
    if ((await t3Platform().getNotificationPermission()) !== "granted") return null;
    const pushToken = await readPushToken();
    if (!pushToken) throw new Error("This build has no push token.");
    await loadPreferences();
    const { bundleId, version } = t3Platform().getAppBuild();
    return {
      deviceId,
      platform: "android",
      bundleId,
      pushToken,
      ...(version ? { appVersion: version } : {}),
      preferences: {
        notificationsEnabled: true,
        ...resolveThreadAlertKinds(readPreferences().notificationsOnlyWhenNeeded),
      },
    };
  },
  configure: (deviceId, userId) =>
    t3Platform().configureAndroidAgentNotifications(
      deviceId,
      userId,
      appUrlScheme(t3Platform().getAppBuild().bundleId),
      false,
    ),
});

/** Lets connected servers alert this phone when T3 Connect does not. Android only. */
export function installDirectPush(): () => void {
  if (Platform.OS !== "android") return () => {};
  const stop = directPush.start();
  const stopForeground = onAppStateChange((state) => {
    if (state === "active") void directPush.refresh();
  });
  return () => {
    stop();
    stopForeground();
  };
}
