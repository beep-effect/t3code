import type { VoiceInputPhase } from "@t3tools/client-runtime/voice-input";
import { expect, it, vi } from "vite-plus/test";

import { getComposerDraftSnapshot, setComposerDraftText } from "../../state/use-composer-drafts";
import { createComposerDictateAndSend } from "./composerDictateAndSend";

function setup(draftKey: string) {
  let phase: VoiceInputPhase = "idle";
  let transcriptReady = () => {};
  const send = vi.fn(() => true);
  const cue = vi.fn();
  const control = createComposerDictateAndSend(
    {
      getSnapshot: () => ({ state: { phase }, ownerKey: draftKey }),
      subscribe: () => () => {},
      controller: { stop: async () => {} },
    } as unknown as Parameters<typeof createComposerDictateAndSend>[0],
    () => ({
      draftKey,
      send,
      voiceInput: {
        start: async () => {
          phase = "recording";
        },
        queueSend: (onReady) => {
          transcriptReady = onReady;
          return true;
        },
        discard: () => {
          phase = "idle";
        },
      },
    }),
    cue,
  );
  return {
    control,
    send,
    cue,
    dictate: (text: string) => {
      control.machine.toggle();
      control.machine.toggle();
      phase = "idle";
      setComposerDraftText(draftKey, text);
      transcriptReady();
    },
  };
}

it("sends the transcript after the pause unless the user edits the draft", () => {
  vi.useFakeTimers();
  try {
    const untouched = setup("environment-1:untouched");
    untouched.dictate("spoken");
    untouched.control.draftChanged();
    vi.advanceTimersByTime(3_000);
    expect(untouched.send).toHaveBeenCalledOnce();

    const edited = setup("environment-1:edited");
    edited.dictate("spoken");
    setComposerDraftText("environment-1:edited", "spoken, and typed");
    edited.control.draftChanged();
    vi.advanceTimersByTime(3_000);
    expect(edited.send).not.toHaveBeenCalled();
    expect(getComposerDraftSnapshot("environment-1:edited").text).toBe("spoken, and typed");
  } finally {
    vi.useRealTimers();
  }
});

it("panic removes the transcript but never text typed while listening", () => {
  const key = "environment-1:panic";
  setComposerDraftText(key, "before");
  const { control, dictate } = setup(key);
  control.machine.toggle();
  setComposerDraftText(key, "before and typed");
  expect(control.machine.panic()).toBe(true);
  expect(getComposerDraftSnapshot(key).text).toBe("before and typed");

  dictate("before and typed spoken");
  expect(control.machine.panic()).toBe(true);
  expect(getComposerDraftSnapshot(key).text).toBe("before and typed");
});
