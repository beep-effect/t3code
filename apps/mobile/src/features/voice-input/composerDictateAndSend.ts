import { DictateAndSend, type DictateAndSendCue } from "@t3tools/client-runtime/voice-input";
import { voiceMessageDuration } from "@t3tools/shared/speech";

import {
  getComposerDraftSnapshot,
  removeComposerDraftAttachment,
  setComposerDraftText,
  type ComposerDraft,
} from "../../state/use-composer-drafts";
import type { useVoiceInputController } from "./useVoiceInputController";
import type { VoiceInputSession } from "./voiceInputSession";

export type DictateAndSendInput = {
  readonly draftKey: string;
  readonly voiceInput: Pick<
    ReturnType<typeof useVoiceInputController>,
    "start" | "queueSend" | "discard"
  >;
  /** Sends the draft, or returns false when it cannot be sent now. */
  readonly send: () => boolean;
};

const attachmentIds = (draft: ComposerDraft) =>
  draft.attachments.map((attachment) => attachment.id);

export function createComposerDictateAndSend(
  session: Pick<VoiceInputSession, "getSnapshot" | "subscribe" | "controller">,
  readInput: () => DictateAndSendInput,
  playCue: (cue: DictateAndSendCue) => void,
) {
  let attachmentsBefore: ReadonlyArray<string> = [];
  /** The draft as the pause found it, so only later changes count as edits by the user. */
  let transcribed: ComposerDraft | null = null;
  let sendFailed = false;
  let silent = false;

  const machine = new DictateAndSend({
    voicePhase: () => {
      const { state, ownerKey } = session.getSnapshot();
      if (ownerKey === readInput().draftKey) return state.phase;
      // Another draft's recording is not this machine's to finish.
      return state.phase === "idle" || state.phase === "error" ? "idle" : "preparing";
    },
    startVoice: () => {
      const { draftKey, voiceInput } = readInput();
      attachmentsBefore = attachmentIds(getComposerDraftSnapshot(draftKey));
      transcribed = null;
      return voiceInput.start();
    },
    finishVoice: (onReady) =>
      readInput().voiceInput.queueSend(() => {
        transcribed = getComposerDraftSnapshot(readInput().draftKey);
        onReady();
      }),
    cancelVoice: () => readInput().voiceInput.discard(),
    readDraft: () => getComposerDraftSnapshot(readInput().draftKey).text,
    writeDraft: (text) => {
      // Without a transcript the draft holds only what the user typed.
      if (transcribed === null) return;
      const { draftKey } = readInput();
      for (const attachment of transcribed.attachments) {
        if (
          voiceMessageDuration(attachment) !== null &&
          !attachmentsBefore.includes(attachment.id)
        ) {
          removeComposerDraftAttachment(draftKey, attachment.id);
        }
      }
      setComposerDraftText(draftKey, text);
    },
    send: () => {
      sendFailed = !readInput().send();
    },
    cue: (cue) => {
      if (silent) return;
      playCue(cue === "sent" && sendFailed ? "cancelled" : cue);
    },
  });

  return {
    machine,
    /** Reports a draft change from any source; the transcript itself is not an edit. */
    draftChanged: () => {
      if (machine.getSnapshot().phase !== "countdown" || transcribed === null) return;
      const draft = getComposerDraftSnapshot(readInput().draftKey);
      const before = attachmentIds(transcribed);
      const after = attachmentIds(draft);
      if (
        draft.text !== transcribed.text ||
        after.length !== before.length ||
        after.some((id, index) => id !== before[index])
      ) {
        machine.draftEdited();
      }
    },
    /** The user pressed Send, which replaces the automatic one. */
    submitted: () => {
      silent = true;
      machine.ownerChanged();
      silent = false;
    },
    /** The draft left the screen: keep its text, and do not leave a microphone running. */
    left: (draftKey: string) => {
      if (
        machine.getSnapshot().phase === "listening" &&
        session.getSnapshot().ownerKey === draftKey
      )
        void session.controller.stop();
      machine.ownerChanged();
    },
  };
}
