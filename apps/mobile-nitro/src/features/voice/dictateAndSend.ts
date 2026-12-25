import {
  DICTATE_AND_SEND_CUE_TONES,
  DICTATE_AND_SEND_CUE_VIBRATION,
  DictateAndSend,
  type DictateAndSendState,
  type VoiceInputPhase,
} from "@t3tools/client-runtime/voice-input";
import { useSyncExternalStore } from "react";

import { readPreferences } from "../../state/preferences.ts";
import { playCue } from "../../ui/uikit.ts";
import { globalVoiceSession } from "./voiceSession.ts";

/** The composer on screen, which dictate-and-send talks into and sends from. */
export interface DictateAndSendComposer {
  readonly draftKey: string;
  readonly voiceOwnerKey: string;
  readonly startVoice: () => Promise<void>;
  readonly readDraft: () => string;
  readonly writeDraft: (text: string) => void;
  readonly send: () => void;
}

let composer: DictateAndSendComposer | null = null;
let transcriptReady: (() => void) | null = null;
let quiet = false;

// A held send reports an idle session until the draft can take it, which is not the end of it.
function voicePhase(): VoiceInputPhase {
  const { pendingSend, state } = globalVoiceSession.getSnapshot();
  return pendingSend !== null && state.phase === "idle" ? "transcribing" : state.phase;
}

export const dictateAndSend = new DictateAndSend({
  voicePhase,
  startVoice: () => composer?.startVoice(),
  finishVoice: (onReady) => {
    if (composer === null || globalVoiceSession.getSnapshot().ownerKey !== composer.voiceOwnerKey) {
      globalVoiceSession.stop();
      return false;
    }
    transcriptReady = onReady;
    return globalVoiceSession.queueSend(composer.voiceOwnerKey);
  },
  cancelVoice: () => {
    if (composer !== null) globalVoiceSession.cancel(composer.voiceOwnerKey);
  },
  readDraft: () => composer?.readDraft() ?? "",
  writeDraft: (text) => composer?.writeDraft(text),
  send: () => composer?.send(),
  cue: (cue) => {
    if (quiet) return;
    playCue({
      tones: readPreferences().dictationTonesEnabled ? DICTATE_AND_SEND_CUE_TONES[cue] : [],
      vibration: DICTATE_AND_SEND_CUE_VIBRATION[cue],
    });
  },
});

let lastVoicePhase: VoiceInputPhase = "idle";
globalVoiceSession.subscribe(() => {
  const phase = voicePhase();
  if (phase === lastVoicePhase) return;
  lastVoicePhase = phase;
  dictateAndSend.voiceChanged(phase);
});

export function attachDictateAndSendComposer(next: DictateAndSendComposer): () => void {
  if (composer !== null) dictateAndSend.ownerChanged();
  composer = next;
  return () => {
    if (composer !== next) return;
    dictateAndSend.ownerChanged();
    composer = null;
  };
}

/** Starts the pause when the held send belongs to dictate-and-send; false when it should send now. */
export function holdDictatedSend(): boolean {
  if (dictateAndSend.getSnapshot().phase !== "transcribing" || transcriptReady === null) {
    return false;
  }
  const ready = transcriptReady;
  transcriptReady = null;
  ready();
  return true;
}

export function dictateAndSendDraftEdited(draftKey: string): void {
  if (composer?.draftKey === draftKey) dictateAndSend.draftEdited();
}

/** The user took over by touch, so end without the cancelled cue. */
export function releaseDictateAndSend(draftKey: string): void {
  if (composer?.draftKey !== draftKey) return;
  quiet = true;
  try {
    dictateAndSend.ownerChanged();
  } finally {
    quiet = false;
  }
}

export function useDictateAndSendPhase(draftKey: string): DictateAndSendState["phase"] {
  return useSyncExternalStore(dictateAndSend.subscribe, () =>
    composer?.draftKey === draftKey ? dictateAndSend.getSnapshot().phase : "idle",
  );
}
