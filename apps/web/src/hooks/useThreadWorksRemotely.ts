import { useAtomValue } from "@effect/atom-react";
import { parseThreadKey, threadKey } from "@t3tools/client-runtime/state/entities";
import {
  providerWorksRemotely,
  threadProviderSnapshot,
} from "@t3tools/client-runtime/state/thread-workspace-location";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Atom from "effect/reactivity/Atom";
import { useComposerDraftStore } from "../composerDraftStore";
import { threadHasStarted } from "../lib/chatThreadActions";
import { useQuietThreadShellSelector } from "../state/entities";
import { serverEnvironment } from "../state/server";
import { environmentThreadShells } from "../state/threads";

const runsRemotelyAtom = Atom.family((key: string) =>
  Atom.make((get) => {
    const ref = parseThreadKey(key);
    const shell = get(environmentThreadShells.quietThreadShellAtom(ref));
    const config = get(serverEnvironment.configValueAtom(ref.environmentId));
    return (
      shell !== null && providerWorksRemotely(threadProviderSnapshot(config?.providers, shell))
    );
  }).pipe(Atom.withLabel(`web-thread-runs-remotely:${key}`)),
);

const NOT_REMOTE_ATOM = Atom.make(false);

/**
 * Whether the thread's agent works in its provider's cloud, so no local folder holds its work.
 * A thread that has not started follows the model picked in its composer.
 */
export function useThreadWorksRemotely(ref: ScopedThreadRef | null): boolean {
  const runsRemotely = useAtomValue(
    ref === null ? NOT_REMOTE_ATOM : runsRemotelyAtom(threadKey(ref)),
  );
  const started = useQuietThreadShellSelector(ref, threadHasStarted);
  const pickedInstanceId = useComposerDraftStore((store) =>
    ref === null || started ? null : (store.getComposerDraft(ref)?.activeProvider ?? null),
  );
  const pickWorksRemotely = useAtomValue(
    serverEnvironment.configValueAtom(ref?.environmentId ?? null),
    (config) =>
      providerWorksRemotely(
        config?.providers.find((provider) => provider.instanceId === pickedInstanceId),
      ),
  );
  return pickedInstanceId === null ? runsRemotely : pickWorksRemotely;
}
