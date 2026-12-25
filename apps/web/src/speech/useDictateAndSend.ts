import {
  DictateAndSend,
  type DictateAndSendCue,
  type VoiceInputState,
} from "@t3tools/client-runtime/voice-input";
import {
  useEffect,
  useInsertionEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";

import { playDictateAndSendCue } from "./dictateAndSendCue";

export interface DictateAndSendInput {
  readonly ownerKey: string;
  readonly speech: {
    readonly available: boolean;
    readonly state: VoiceInputState;
    start(): Promise<void>;
    finish(onReady: () => void): boolean;
    cancel(): void;
  };
  readonly disabled: boolean;
  readonly readDraft: () => string;
  readonly writeDraft: (text: string) => void;
  /** Returns whether the message went out. */
  readonly send: () => boolean;
}

function createDictateAndSendControl() {
  let input: DictateAndSendInput | null = null;
  // The editor is locked from this read until the transcript lands, so it is the draft without it.
  let draftBeforeTranscript: string | null = null;
  let cueOverride: DictateAndSendCue | "none" | null = null;

  const machine = new DictateAndSend({
    voicePhase: () => input?.speech.state.phase ?? "idle",
    startVoice: () => input?.speech.start() ?? Promise.resolve(),
    finishVoice: (onReady) => {
      if (!input) return false;
      draftBeforeTranscript = input.readDraft();
      return input.speech.finish(onReady);
    },
    cancelVoice: () => input?.speech.cancel(),
    readDraft: () => input?.readDraft() ?? "",
    // `panic` restores the draft itself, keeping what was typed while recording.
    writeDraft: () => undefined,
    send: () => {
      if (!input?.send()) cueOverride = "cancelled";
    },
    cue: (name) => {
      const played = cueOverride ?? name;
      cueOverride = null;
      if (played !== "none") playDictateAndSendCue(played);
    },
  });

  return {
    machine,
    connect: (next: DictateAndSendInput) => {
      input = next;
    },
    toggle: () => {
      if (machine.getSnapshot().phase === "idle" && (!input?.speech.available || input.disabled)) {
        return;
      }
      machine.toggle();
    },
    /** Stops everything and removes the dictated text. False when there was nothing to stop. */
    panic: () => {
      const transcriptInDraft = machine.getSnapshot().phase === "countdown";
      if (!machine.panic()) return false;
      if (transcriptInDraft && draftBeforeTranscript !== null) {
        input?.writeDraft(draftBeforeTranscript);
      }
      return true;
    },
    draftEdited: () => machine.draftEdited(),
    /** The user sent the message another way, so this lets go without a cancel cue. */
    sentElsewhere: () => {
      if (machine.getSnapshot().phase === "idle") return;
      cueOverride = "none";
      machine.ownerChanged();
    },
  };
}

type DictateAndSendControl = ReturnType<typeof createDictateAndSendControl>;

/** Does nothing until `useConnectDictateAndSend` gives it a composer to drive. */
export function useDictateAndSend() {
  const [control] = useState(createDictateAndSendControl);
  const { phase } = useSyncExternalStore(control.machine.subscribe, control.machine.getSnapshot);
  return { control, phase };
}

/** Apart from `useDictateAndSend` because the composer's send and edit handlers also call the control. */
export function useConnectDictateAndSend(
  control: DictateAndSendControl,
  input: DictateAndSendInput,
): void {
  const { connect, machine } = control;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- hands the committed composer handlers to the shortcut and the send timer
  useInsertionEffect(() => connect(input));

  const { phase } = input.speech.state;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reports the shared microphone session's phase to the dictate-and-send machine
  useEffect(() => machine.voiceChanged(phase), [machine, phase]);
  const { ownerKey } = input;
  const armedOwnerKey = useRef(ownerKey);
  // A layout effect, so the send timer cannot fire for the new draft before this stops it.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- stops the send timer when the composer shows another draft
  useLayoutEffect(() => {
    if (armedOwnerKey.current === ownerKey) return;
    armedOwnerKey.current = ownerKey;
    machine.ownerChanged();
  }, [machine, ownerKey]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- stops the send timer when the composer unmounts
  useLayoutEffect(() => () => machine.ownerChanged(), [machine]);
}
