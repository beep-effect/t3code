import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import type { ServerProvider } from "@t3tools/contracts/server";

type ProviderLocation = Pick<ServerProvider, "remoteWorkspace">;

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

/** `mode` when the provider runs in it, else the most careful mode the provider does run in. */
export function supportedRuntimeMode(
  mode: RuntimeMode,
  supportedRuntimeModes: ReadonlyArray<RuntimeMode> | undefined,
): RuntimeMode {
  if (supportedRuntimeModes === undefined || supportedRuntimeModes.length === 0) return mode;
  if (supportedRuntimeModes.includes(mode)) return mode;
  return RuntimeMode.literals.find((other) => supportedRuntimeModes.includes(other)) ?? mode;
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
  readonly nextProvider:
    | (ProviderLocation & Partial<Pick<ServerProvider, "supportedRuntimeModes">>)
    | null
    | undefined;
  readonly defaultMode: RuntimeMode;
}): RuntimeMode {
  const leavesCloud =
    providerWorksRemotely(input.threadProvider) && !providerWorksRemotely(input.nextProvider);
  return supportedRuntimeMode(
    input.pickedMode ?? (leavesCloud ? undefined : input.threadMode) ?? input.defaultMode,
    input.nextProvider?.supportedRuntimeModes,
  );
}
