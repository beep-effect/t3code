import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import type { ServerProvider } from "@t3tools/contracts/server";

type ProviderLocation = Pick<ServerProvider, "remoteWorkspace">;
type ProviderAccess = ProviderLocation & Partial<Pick<ServerProvider, "supportedRuntimeModes">>;

/** Whether the provider's agent works on a clone in the provider's cloud, not in the project's folder. */
export function providerWorksRemotely(provider: ProviderLocation | null | undefined): boolean {
  return provider?.remoteWorkspace === true;
}

/** Resolves the instance like the thread's row does: the one its session runs on, else the selected one. */
export function threadProviderSnapshot<
  Provider extends { readonly instanceId: ProviderInstanceId },
>(
  providers: ReadonlyArray<Provider> | null | undefined,
  thread: {
    readonly runtime?: { readonly providerInstanceId?: ProviderInstanceId | undefined } | null;
    readonly modelSelection: { readonly instanceId: ProviderInstanceId };
  },
): Provider | null {
  const instanceId = thread.runtime?.providerInstanceId ?? thread.modelSelection.instanceId;
  return providers?.find((provider) => provider.instanceId === instanceId) ?? null;
}

/**
 * The access mode to save for work that goes to `provider`. A cloud agent refuses a mode it does not
 * run in. A local provider keeps the user's mode, which the server narrows turn by turn: saving the
 * narrowed one would lose the choice, and the server refuses a new mode while a turn runs.
 */
export function savedRuntimeMode(
  mode: RuntimeMode,
  provider: ProviderAccess | null | undefined,
): RuntimeMode {
  const supported = provider?.supportedRuntimeModes;
  if (!providerWorksRemotely(provider) || supported === undefined) return mode;
  if (supported.includes(mode)) return mode;
  return RuntimeMode.literals.find((other) => supported.includes(other)) ?? mode;
}

/**
 * Whether the provider leaves the user a mode to choose. The only mode of a provider with one, such
 * as a cloud agent's Full access, is never kept as the user's choice for another provider.
 */
export function offersRuntimeModeChoice(
  supportedRuntimeModes: ReadonlyArray<RuntimeMode> | undefined,
): boolean {
  return supportedRuntimeModes?.length !== 1;
}

/**
 * The access mode a thread's next message runs in, for the model it goes to. A cloud agent runs only
 * in Full access, which must not carry over into the user's own folder.
 */
export function nextMessageRuntimeMode(input: {
  readonly pickedMode: RuntimeMode | null | undefined;
  /** Undefined for a draft, which has no mode of its own yet. */
  readonly threadMode: RuntimeMode | undefined;
  readonly threadProvider: ProviderLocation | null | undefined;
  readonly nextProvider: ProviderAccess | null | undefined;
  readonly defaultMode: RuntimeMode;
}): RuntimeMode {
  const leavesCloud =
    providerWorksRemotely(input.threadProvider) && !providerWorksRemotely(input.nextProvider);
  return savedRuntimeMode(
    input.pickedMode ?? (leavesCloud ? undefined : input.threadMode) ?? input.defaultMode,
    input.nextProvider,
  );
}
