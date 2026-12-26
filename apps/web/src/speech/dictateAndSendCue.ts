import {
  DICTATE_AND_SEND_CUE_TONES,
  DICTATE_AND_SEND_CUE_VIBRATION,
  type DictateAndSendCue,
} from "@t3tools/client-runtime/voice-input";

import { getClientSettings } from "../hooks/useSettings";

const CUE_GAIN = 0.12;
const FADE_SECONDS = 0.01;

// Kept between cues: Safari only lets a context the user's own key press resumed play later.
let audioContext: AudioContext | undefined;
let playing = 0;

async function playTones(cue: DictateAndSendCue) {
  // Firefox's dom.webaudio.enabled=false removes AudioContext.
  if (typeof AudioContext === "undefined") return;
  const context = (audioContext ??= new AudioContext());
  playing += 1;
  try {
    await context.resume();
    let at = context.currentTime;
    let last: OscillatorNode | undefined;
    for (const { hz, ms } of DICTATE_AND_SEND_CUE_TONES[cue]) {
      const end = at + ms / 1_000;
      const oscillator = context.createOscillator();
      const gain = context.createGain();
      oscillator.frequency.value = hz;
      gain.gain.setValueAtTime(0, at);
      gain.gain.linearRampToValueAtTime(CUE_GAIN, at + FADE_SECONDS);
      gain.gain.setValueAtTime(CUE_GAIN, end - FADE_SECONDS);
      gain.gain.linearRampToValueAtTime(0, end);
      oscillator.connect(gain).connect(context.destination);
      oscillator.start(at);
      oscillator.stop(end);
      last = oscillator;
      at = end;
    }
    await new Promise<void>((resolve) => {
      if (last) last.onended = () => resolve();
      else resolve();
    });
  } finally {
    playing -= 1;
    // A running context keeps the audio device awake.
    if (playing === 0) await context.suspend();
  }
}

export function playDictateAndSendCue(cue: DictateAndSendCue): void {
  if (typeof navigator.vibrate === "function") {
    navigator.vibrate([...DICTATE_AND_SEND_CUE_VIBRATION[cue]]);
  }
  if (getClientSettings().dictateAndSendSounds) void playTones(cue).catch(() => undefined);
}
