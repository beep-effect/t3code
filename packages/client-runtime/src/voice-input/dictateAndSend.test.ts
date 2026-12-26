import { expect, it, vi } from "vite-plus/test";
import type { VoiceInputPhase } from "./controller.ts";
import { DICTATE_AND_SEND_DELAY_MS, DictateAndSend } from "./dictateAndSend.ts";

function setup() {
  vi.useFakeTimers();
  const log: string[] = [];
  const voice = { phase: "idle" as VoiceInputPhase, onReady: null as (() => void) | null };
  const draft = { text: "typed " };
  const talk = new DictateAndSend({
    voicePhase: () => voice.phase,
    startVoice: () => {
      setVoice("recording");
    },
    finishVoice: (onReady) => {
      if (voice.phase !== "recording") return false;
      voice.onReady = onReady;
      setVoice("transcribing");
      return true;
    },
    cancelVoice: () => {
      log.push("cancelVoice");
      voice.onReady = null;
      setVoice("idle");
    },
    readDraft: () => draft.text,
    writeDraft: (text) => {
      draft.text = text;
    },
    send: () => log.push(`send:${draft.text}`),
    cue: (cue) => log.push(cue),
  });
  function setVoice(phase: VoiceInputPhase) {
    voice.phase = phase;
    talk.voiceChanged(phase);
  }
  /** Mirrors the mobile session: it reports idle, then hands over the transcript. */
  const transcribe = (text: string) => {
    draft.text += text;
    setVoice("idle");
    voice.onReady?.();
  };
  return { talk, log, voice, draft, setVoice, transcribe };
}

it("sends the dictated text three seconds after the second click", async () => {
  const { talk, log, transcribe } = setup();
  talk.toggle();
  talk.toggle();
  transcribe("hello");
  await vi.advanceTimersByTimeAsync(DICTATE_AND_SEND_DELAY_MS - 1);
  expect(talk.getSnapshot().phase).toBe("countdown");
  await vi.advanceTimersByTimeAsync(1);
  expect(log).toEqual(["listening", "stopped", "send:typed hello", "sent"]);
  expect(talk.getSnapshot().phase).toBe("idle");
});

it.each(["toggle", "draftEdited", "ownerChanged"] as const)(
  "%s during the pause keeps the text unsent",
  async (action) => {
    const { talk, log, draft, transcribe } = setup();
    talk.toggle();
    talk.toggle();
    transcribe("hello");
    talk[action]();
    await vi.advanceTimersByTimeAsync(DICTATE_AND_SEND_DELAY_MS * 2);
    expect(log).toEqual(["listening", "stopped", "cancelled"]);
    expect(draft.text).toBe("typed hello");
  },
);

it("panic stops the recording and removes the dictated text", async () => {
  const { talk, log, draft, transcribe } = setup();
  expect(talk.panic()).toBe(false);
  talk.toggle();
  talk.toggle();
  transcribe("hello");
  expect(talk.panic()).toBe(true);
  await vi.advanceTimersByTimeAsync(DICTATE_AND_SEND_DELAY_MS * 2);
  expect(draft.text).toBe("typed ");
  expect(log).toEqual(["listening", "stopped", "cancelled"]);

  talk.toggle();
  expect(talk.panic()).toBe(true);
  expect(log.slice(3)).toEqual(["listening", "cancelVoice", "cancelled"]);
});

it("a recording that ends without a transcript cancels", async () => {
  const { talk, log, setVoice } = setup();
  talk.toggle();
  talk.toggle();
  setVoice("error");
  await vi.advanceTimersByTimeAsync(0);
  expect(log).toEqual(["listening", "stopped", "cancelled"]);
  expect(talk.getSnapshot().phase).toBe("idle");
});

it("a microphone that never starts cancels", async () => {
  const { talk, log, voice } = setup();
  voice.phase = "error";
  const failing = new DictateAndSend({
    voicePhase: () => voice.phase,
    startVoice: () => Promise.reject(new Error("denied")),
    finishVoice: () => false,
    cancelVoice: () => {},
    readDraft: () => "",
    writeDraft: () => {},
    send: () => log.push("send"),
    cue: (cue) => log.push(cue),
  });
  failing.toggle();
  await vi.advanceTimersByTimeAsync(0);
  expect(log).toEqual(["listening", "cancelled"]);
  talk.dispose();
});

it("a click finishes a recording that the microphone button started", async () => {
  const { talk, log, setVoice, transcribe } = setup();
  setVoice("recording");
  talk.toggle();
  transcribe("hi");
  await vi.advanceTimersByTimeAsync(DICTATE_AND_SEND_DELAY_MS);
  expect(log).toEqual(["stopped", "send:typed hi", "sent"]);
});
