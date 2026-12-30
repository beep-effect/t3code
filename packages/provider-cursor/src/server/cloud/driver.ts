import type { SDKModel } from "@cursor/sdk";
import { TextGenerationError } from "@t3tools/contracts/git";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProviderModel } from "@t3tools/contracts/server";
import {
  defaultProviderContinuationIdentity,
  type ProviderDriver,
  type ProviderInstance,
} from "@t3tools/provider-core/server/driver";
import { ProviderDriverError } from "@t3tools/provider-core/server/errors";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import { withInstanceIdentity } from "@t3tools/provider-core/server/instanceIdentity";
import { makeLazyProviderAdapter } from "@t3tools/provider-core/server/lazyAdapter";
import { makeManualOnlyProviderMaintenanceCapabilities } from "@t3tools/provider-core/server/maintenanceResolver";
import { makeManagedServerProvider } from "@t3tools/provider-core/server/managedProvider";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import { turnScopedSelectionTransition } from "@t3tools/provider-core/server/selectionTransition";
import {
  haveProviderSnapshotSettingsChanged,
  makeProviderSnapshotSettingsSource,
  type ProviderSnapshotSettings,
} from "@t3tools/provider-core/server/snapshotSettings";
import type { ProviderTextGeneration } from "@t3tools/provider-core/server/textGeneration";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as HttpClient from "effect/http/HttpClient";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Schema from "effect/Schema";

import { CursorCloudSettings } from "../../cloudSettings.ts";
import { readStoredCursorApiKey } from "../credentialStore.ts";
import * as CursorSdkCatalog from "../CursorSdkCatalog.ts";
import { cursorSdkModelSelection } from "../sdkModel.ts";
import { makeCursorCloudAuth } from "./auth.ts";
import { CursorCloudCapabilities } from "./capabilities.ts";
import * as CursorCloudClient from "./CursorCloudClient.ts";
import { CURSOR_CLOUD_SIGN_IN_MESSAGE, CursorCloudError } from "./errors.ts";
import { CURSOR_CLOUD_PROVIDER } from "./model.ts";
import {
  buildInitialCursorCloudSnapshot,
  checkCursorCloudStatus,
  makeCursorCloudAccountMemory,
} from "./status.ts";

const DISPLAY_NAME = "Cursor Cloud";
const MAINTENANCE_CAPABILITIES = makeManualOnlyProviderMaintenanceCapabilities({
  provider: CURSOR_CLOUD_PROVIDER,
  packageName: null,
});

const decodeSettings = Schema.decodeSync(CursorCloudSettings);

const unsupportedTextGeneration: ProviderTextGeneration = (() => {
  const unsupported = (operation: string) =>
    Effect.fail(
      new TextGenerationError({
        operation,
        detail: "Cursor Cloud does not provide application text generation.",
      }),
    );
  return {
    generateCommitMessage: () => unsupported("generateCommitMessage"),
    generatePrContent: () => unsupported("generatePrContent"),
    generateBranchName: () => unsupported("generateBranchName"),
    generateThreadTitle: () => unsupported("generateThreadTitle"),
    generateReviewGuide: () => unsupported("generateReviewGuide"),
    generateTranscriptionPostProcessing: () => unsupported("generateTranscriptionPostProcessing"),
  };
})();

export type CursorCloudDriverEnv =
  | ChildProcessSpawner.ChildProcessSpawner
  | FileSystem.FileSystem
  | HttpClient.HttpClient
  | ProviderHost.ProviderHost
  | SecureRandom.SecureRandom;

export const CursorCloudDriver: ProviderDriver<CursorCloudSettings, CursorCloudDriverEnv> = {
  driverKind: CURSOR_CLOUD_PROVIDER,
  metadata: { displayName: DISPLAY_NAME, supportsMultipleInstances: true },
  configSchema: CursorCloudSettings,
  defaultConfig: (): CursorCloudSettings => decodeSettings({}),
  create: Effect.fn("CursorCloudDriver.create")(function* ({
    instanceId,
    displayName,
    accentColor,
    environment,
    enabled,
    config,
  }) {
    const host = yield* ProviderHost.ProviderHost;
    const httpClient = yield* HttpClient.HttpClient;
    const processEnv = yield* mergeProviderInstanceEnvironment(environment);
    const continuationIdentity = defaultProviderContinuationIdentity({
      driverKind: CURSOR_CLOUD_PROVIDER,
      instanceId,
    });
    const stampIdentity = withInstanceIdentity({
      instanceId,
      driverKind: CURSOR_CLOUD_PROVIDER,
      displayName: displayName ?? DISPLAY_NAME,
      accentColor,
      continuationGroupKey: continuationIdentity.continuationKey,
    });
    const settings = { ...config, enabled } satisfies CursorCloudSettings;
    const signInInstanceId = ProviderInstanceId.make(config.cursorInstanceId || "cursor");
    // Only a key set on this instance: one the server inherited belongs to some other tool.
    const configured = yield* mergeProviderInstanceEnvironment(environment, {});
    const ownApiKey = configured.CURSOR_API_KEY?.trim() || undefined;

    const readApiKey =
      ownApiKey === undefined
        ? readStoredCursorApiKey(signInInstanceId).pipe(
            Effect.provideService(ProviderHost.ProviderHost, host),
            Effect.mapError(
              (cause) =>
                new CursorCloudError({
                  reason: "unknown",
                  message: "Could not read the Grok Build sign-in.",
                  cause,
                }),
            ),
          )
        : Effect.succeed(ownApiKey);
    const requireApiKey = readApiKey.pipe(
      Effect.filterOrFail(
        (apiKey): apiKey is string => apiKey !== undefined,
        () =>
          new CursorCloudError({
            reason: "unauthenticated",
            message: CURSOR_CLOUD_SIGN_IN_MESSAGE,
          }),
      ),
    );

    // A failed check lists only custom models, so both keep the last loaded catalog.
    let catalogModels: ReadonlyArray<ServerProviderModel> = [];
    let catalogSdkModels: ReadonlyArray<SDKModel> = [];
    let catalogRejected = false;
    const readCatalog = Effect.fnUntraced(
      function* (apiKey: string) {
        const catalog = yield* CursorSdkCatalog.CursorSdkCatalog;
        const read = yield* catalog.read(apiKey).pipe(
          Effect.tapError((error) =>
            Effect.sync(() => {
              catalogRejected =
                error.status !== undefined &&
                error.status < 500 &&
                error.status !== 408 &&
                error.status !== 429;
            }),
          ),
        );
        if (read.models.length > 0) catalogSdkModels = read.models;
        return read;
      },
      Effect.provide(CursorSdkCatalog.layer),
      Effect.provideService(HttpClient.HttpClient, httpClient),
    );

    const rememberAccount = makeCursorCloudAccountMemory();
    const checkProvider = Effect.gen(function* () {
      catalogRejected = false;
      const apiKey = yield* readApiKey.pipe(Effect.orElseSucceed(() => undefined));
      const provider = yield* checkCursorCloudStatus({
        settings,
        apiKey,
        credential: ownApiKey === undefined ? "browser" : "api-key",
        environment: processEnv,
        readCatalog,
      });
      if (provider.models.some((model) => !model.isCustom)) catalogModels = provider.models;
      return stampIdentity(rememberAccount(apiKey, provider));
    });

    const snapshotSettings = yield* makeProviderSnapshotSettingsSource(settings);
    const snapshot = yield* makeManagedServerProvider<
      ProviderSnapshotSettings<CursorCloudSettings>
    >({
      resolveMaintenance: () => Effect.succeed(MAINTENANCE_CAPABILITIES),
      getSettings: snapshotSettings.getSettings,
      streamSettings: snapshotSettings.streamSettings,
      haveSettingsChanged: haveProviderSnapshotSettingsChanged,
      initialSnapshot: (current) =>
        buildInitialCursorCloudSnapshot(current.provider).pipe(Effect.map(stampIdentity)),
      checkProvider,
      // Also without any key: that check stays local, and it notices a new Grok Build sign-in.
      retryCheckSoon: (provider) =>
        provider.enabled && provider.status === "error" && !catalogRejected,
    }).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: CURSOR_CLOUD_PROVIDER,
            instanceId,
            detail: "Failed to build the Cursor Cloud snapshot.",
            cause,
          }),
      ),
    );

    const orchestrationAdapter = yield* makeLazyProviderAdapter({
      instanceId,
      driver: CURSOR_CLOUD_PROVIDER,
      getCapabilities: () => Effect.succeed(CursorCloudCapabilities),
      planSelectionTransition: () => Effect.succeed(turnScopedSelectionTransition()),
      loadModule: () => import("./adapter.ts"),
      create: ({ makeCursorCloudAdapter }) =>
        makeCursorCloudAdapter({ instanceId }).pipe(
          Effect.provideService(
            CursorCloudClient.CursorCloudClient,
            CursorCloudClient.make({
              apiKey: requireApiKey,
              sdkModel: (selection) =>
                cursorSdkModelSelection(selection, catalogModels, catalogSdkModels),
            }),
          ),
        ),
    });

    const auth =
      ownApiKey === undefined
        ? yield* makeCursorCloudAuth({
            instanceId,
            credentialBinding: (yield* host.credentials("cursor", signInInstanceId)).binding,
            refresh: snapshot.refresh,
          })
        : undefined;

    return {
      instanceId,
      driverKind: CURSOR_CLOUD_PROVIDER,
      continuationIdentity,
      displayName,
      accentColor,
      enabled,
      ...(auth === undefined ? {} : { auth }),
      snapshot,
      orchestrationAdapter,
      textGeneration: unsupportedTextGeneration,
    } satisfies ProviderInstance;
  }),
};
