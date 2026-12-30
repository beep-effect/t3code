import type { ModelCapabilities } from "@t3tools/contracts/model";
import type { ServerProviderModel } from "@t3tools/contracts/server";
import {
  buildServerProvider,
  providerModelsFromSettings,
  type ProviderProbeResult,
  resolveProviderProbeTimeoutMs,
  type ServerProviderDraft,
  type ServerProviderPresentation,
} from "@t3tools/provider-core/server/snapshotProbe";
import { createModelCapabilities } from "@t3tools/shared/model";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";

import packageJson from "../../../package.json" with { type: "json" };
import type { CursorCloudSettings } from "../../cloudSettings.ts";
import type { CursorSdkCatalogError, CursorSdkCatalogSnapshot } from "../CursorSdkCatalog.ts";
import { buildCursorDiscoveredModelsFromSdk } from "../status.ts";
import { CURSOR_CLOUD_SIGN_IN_MESSAGE } from "./errors.ts";

const PRESENTATION: ServerProviderPresentation = {
  displayName: "Cursor Cloud",
  showInteractionModeToggle: true,
  supportsConversationRollback: false,
  // A cloud run cannot stop and ask for approval.
  supportedRuntimeModes: ["full-access"],
};
const EMPTY_CAPABILITIES: ModelCapabilities = createModelCapabilities({ optionDescriptors: [] });
const CATALOG_TIMEOUT_MS = 15_000;

/** Where the API key comes from: this provider's own setting, or the Grok Build sign-in. */
export type CursorCloudCredential = "api-key" | "browser";

function snapshotWith(
  settings: CursorCloudSettings,
  checkedAt: DateTime.Utc,
  probe: Omit<ProviderProbeResult, "installed" | "version">,
  discoveredModels: ReadonlyArray<ServerProviderModel> = [],
): ServerProviderDraft {
  return {
    ...buildServerProvider({
      presentation: PRESENTATION,
      enabled: settings.enabled,
      checkedAt: DateTime.formatIso(checkedAt),
      models: providerModelsFromSettings(
        discoveredModels,
        settings.customModels,
        EMPTY_CAPABILITIES,
      ),
      probe: {
        ...probe,
        installed: settings.enabled,
        version: probe.status === "ready" ? packageJson.dependencies["@cursor/sdk"] : null,
      },
    }),
    remoteWorkspace: true,
    supportsTextGeneration: false,
  };
}

const disabledSnapshot = (settings: CursorCloudSettings, checkedAt: DateTime.Utc) =>
  snapshotWith(settings, checkedAt, {
    status: "warning",
    auth: { status: "unknown" },
    message: "Cursor Cloud is disabled in T3 Code settings.",
  });

export const buildInitialCursorCloudSnapshot = Effect.fn("CursorCloudStatus.buildInitial")(
  function* (settings: CursorCloudSettings) {
    const checkedAt = yield* DateTime.now;
    if (!settings.enabled) return disabledSnapshot(settings, checkedAt);
    return snapshotWith(settings, checkedAt, {
      status: "warning",
      auth: { status: "unknown" },
      message: "Checking your Cursor account...",
    });
  },
);

function catalogFailureMessage(error: CursorSdkCatalogError, credential: CursorCloudCredential) {
  if (error.authenticationFailure) {
    return credential === "browser"
      ? "The Grok Build sign-in expired or was rejected. Sign in to Grok Build again in provider settings."
      : "Cursor rejected CURSOR_API_KEY. Check it in provider settings.";
  }
  return error.planRequired
    ? "Cursor Cloud needs a paid Cursor plan."
    : "Could not load Cursor's models. Check server logs for details.";
}

/**
 * Cursor can refuse the account lookup while it lists models, or fail the whole check, and neither
 * says whose key it is. So a check that names no account keeps the one last read for the same
 * key, and under another key names none, which the server takes over what it held. A missing key
 * and the first check under one say nothing either way.
 */
export function makeCursorCloudAccountMemory() {
  let last:
    | {
        readonly apiKey: string;
        readonly cloudAccounts?: NonNullable<ServerProviderDraft["cloudAccounts"]>;
      }
    | undefined;
  return (apiKey: string | undefined, provider: ServerProviderDraft): ServerProviderDraft => {
    if (apiKey === undefined) return provider;
    if (provider.cloudAccounts !== undefined) {
      last = { apiKey, cloudAccounts: provider.cloudAccounts };
      return provider;
    }
    if (last === undefined) {
      last = { apiKey };
      return provider;
    }
    if (last.apiKey !== apiKey) last = { apiKey, cloudAccounts: [] };
    return last.cloudAccounts === undefined
      ? provider
      : { ...provider, cloudAccounts: last.cloudAccounts };
  };
}

export const checkCursorCloudStatus = Effect.fn("CursorCloudStatus.check")(function* (input: {
  readonly settings: CursorCloudSettings;
  readonly apiKey: string | undefined;
  readonly credential: CursorCloudCredential;
  readonly environment: NodeJS.ProcessEnv;
  readonly readCatalog: (
    apiKey: string,
  ) => Effect.Effect<CursorSdkCatalogSnapshot, CursorSdkCatalogError>;
}): Effect.fn.Return<ServerProviderDraft> {
  const { settings, apiKey, credential } = input;
  const checkedAt = yield* DateTime.now;
  if (!settings.enabled) return disabledSnapshot(settings, checkedAt);
  if (apiKey === undefined) {
    return snapshotWith(settings, checkedAt, {
      status: "error",
      auth: { status: "unauthenticated" },
      message: CURSOR_CLOUD_SIGN_IN_MESSAGE,
    });
  }

  const timeoutMs = resolveProviderProbeTimeoutMs("cursor", CATALOG_TIMEOUT_MS, input.environment);
  const readCatalog = Effect.suspend(() => input.readCatalog(apiKey)).pipe(
    Effect.timeoutOption(timeoutMs),
  );
  // Cursor's API is sometimes slow; one slow read should not flip the provider to an error.
  const result = yield* readCatalog.pipe(
    Effect.filterOrElse(Option.isSome, () => readCatalog),
    Effect.result,
  );
  if (Result.isFailure(result)) {
    yield* Effect.logWarning("Cursor Cloud model catalog read failed", {
      cause: result.failure.cause,
    });
    return snapshotWith(settings, checkedAt, {
      status: "error",
      auth: { status: result.failure.authenticationFailure ? "unauthenticated" : "unknown" },
      message: catalogFailureMessage(result.failure, credential),
    });
  }
  if (Option.isNone(result.success)) {
    return snapshotWith(settings, checkedAt, {
      status: "error",
      auth: { status: "unknown" },
      message: `Cursor did not answer within ${timeoutMs} ms.`,
    });
  }

  const { user, models, endpoint } = result.success.value;
  const email = user?.userEmail?.trim();
  const discoveredModels = buildCursorDiscoveredModelsFromSdk(models);
  const snapshot = snapshotWith(
    settings,
    checkedAt,
    {
      status: discoveredModels.length === 0 ? "warning" : "ready",
      auth: {
        status: "authenticated",
        type: credential,
        label: credential === "browser" ? "Grok Build account" : "Cursor API key",
        ...(email ? { email } : {}),
        ...(endpoint === undefined ? {} : { endpoint }),
      },
      ...(discoveredModels.length === 0 ? { message: "Cursor listed no models." } : {}),
    },
    discoveredModels,
  );
  return email
    ? { ...snapshot, cloudAccounts: [{ id: email.toLowerCase(), label: email }] }
    : snapshot;
});
