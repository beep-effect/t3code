import { useFocusEffect } from "@react-navigation/native";
import type { DictateAndSendState } from "@t3tools/client-runtime/voice-input";
import { useCallback, useEffect, useState, useSyncExternalStore } from "react";

import { useStableCallback } from "../../lib/useStableCallback";
import { appAtomRegistry } from "../../state/atom-registry";
import { composerDraftsAtom } from "../../state/use-composer-drafts";
import { createComposerDictateAndSend, type DictateAndSendInput } from "./composerDictateAndSend";
import { playDictateAndSendCue } from "./dictateAndSendCue";
import { useGlobalVoiceInput } from "./VoiceInputProvider";

export function useDictateAndSend(input: DictateAndSendInput & { readonly hidden: boolean }): {
  readonly state: DictateAndSendState;
  readonly toggle: () => void;
  readonly panic: () => boolean;
  readonly submitted: () => void;
} {
  const { session } = useGlobalVoiceInput();
  // The countdown sends from a timer, with the composer's send of that moment.
  const readInput = useStableCallback(() => input);
  const [control] = useState(() =>
    createComposerDictateAndSend(session, readInput, (cue) => void playDictateAndSendCue(cue)),
  );
  const { machine } = control;
  const state = useSyncExternalStore(machine.subscribe, machine.getSnapshot, machine.getSnapshot);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- forwards voice phases and draft edits to the state machine and stops its timer on unmount
  useEffect(() => {
    const unsubscribe = session.subscribe(() => {
      const { state: voice, ownerKey } = session.getSnapshot();
      machine.voiceChanged(ownerKey === readInput().draftKey ? voice.phase : "idle");
    });
    const unsubscribeDrafts = appAtomRegistry.subscribe(composerDraftsAtom, control.draftChanged);
    return () => {
      unsubscribe();
      unsubscribeDrafts();
      machine.dispose();
    };
  }, [control, machine, readInput, session]);
  const { draftKey, hidden } = input;
  useFocusEffect(
    useCallback(() => {
      if (hidden) return;
      return () => control.left(draftKey);
    }, [control, draftKey, hidden]),
  );
  return {
    state,
    toggle: () => machine.toggle(),
    panic: () => machine.panic(),
    submitted: control.submitted,
  };
}
