import type { VoiceInputPhase } from "./controller.ts";

export const DICTATE_AND_SEND_DELAY_MS = 3_000;

export type DictateAndSendState =
  | { readonly phase: "idle" | "listening" | "transcribing" }
  | { readonly phase: "countdown"; readonly sendAt: number };

export type DictateAndSendCue = "listening" | "stopped" | "sent" | "cancelled";

/** One short tone sequence per cue, so every client sounds the same. */
export const DICTATE_AND_SEND_CUE_TONES: Record<
  DictateAndSendCue,
  ReadonlyArray<{ readonly hz: number; readonly ms: number }>
> = {
  listening: [
    { hz: 660, ms: 70 },
    { hz: 880, ms: 90 },
  ],
  stopped: [{ hz: 660, ms: 90 }],
  sent: [
    { hz: 880, ms: 60 },
    { hz: 1320, ms: 120 },
  ],
  cancelled: [
    { hz: 440, ms: 90 },
    { hz: 330, ms: 140 },
  ],
};

/** Vibration per cue in milliseconds, alternating on and off. */
export const DICTATE_AND_SEND_CUE_VIBRATION: Record<DictateAndSendCue, ReadonlyArray<number>> = {
  listening: [30],
  stopped: [30, 60, 30],
  sent: [80],
  cancelled: [30, 60, 30, 60, 30],
};

export type DictateAndSendEvent =
  | { readonly type: "toggle"; readonly voicePhase: VoiceInputPhase }
  | { readonly type: "panic" }
  | { readonly type: "transcriptReady"; readonly now: number }
  | { readonly type: "voiceEnded" }
  | { readonly type: "deadline" }
  | { readonly type: "draftEdited" }
  | { readonly type: "ownerChanged" };

export type DictateAndSendEffect =
  | { readonly type: "startVoice" }
  | { readonly type: "finishVoice" }
  | { readonly type: "cancelVoice" }
  | { readonly type: "restoreDraft" }
  | { readonly type: "send" }
  | { readonly type: "cue"; readonly cue: DictateAndSendCue };

type Transition = readonly [DictateAndSendState, ReadonlyArray<DictateAndSendEffect>];

const IDLE: DictateAndSendState = { phase: "idle" };
const cue = (name: DictateAndSendCue): DictateAndSendEffect => ({ type: "cue", cue: name });
const cancelled = (...before: ReadonlyArray<DictateAndSendEffect>): Transition => [
  IDLE,
  [...before, cue("cancelled")],
];
const finish: Transition = [{ phase: "transcribing" }, [cue("stopped"), { type: "finishVoice" }]];

export function transitionDictateAndSend(
  state: DictateAndSendState,
  event: DictateAndSendEvent,
): Transition {
  if (state.phase === "idle") {
    if (event.type !== "toggle") return [state, []];
    switch (event.voicePhase) {
      case "idle":
      case "error":
        return [{ phase: "listening" }, [{ type: "startVoice" }, cue("listening")]];
      case "preparing":
        return [state, []];
      default:
        return finish;
    }
  }
  if (event.type === "panic") {
    return cancelled(...(state.phase === "countdown" ? [] : [{ type: "cancelVoice" } as const]), {
      type: "restoreDraft",
    });
  }
  switch (state.phase) {
    case "listening":
      if (event.type === "toggle") {
        return event.voicePhase === "recording" ? finish : cancelled({ type: "cancelVoice" });
      }
      return event.type === "voiceEnded" || event.type === "ownerChanged"
        ? cancelled()
        : [state, []];
    case "transcribing":
      switch (event.type) {
        case "toggle":
          return cancelled({ type: "cancelVoice" });
        case "transcriptReady":
          return [{ phase: "countdown", sendAt: event.now + DICTATE_AND_SEND_DELAY_MS }, []];
        case "voiceEnded":
        case "ownerChanged":
          return cancelled();
        default:
          return [state, []];
      }
    case "countdown":
      switch (event.type) {
        case "deadline":
          return [IDLE, [{ type: "send" }, cue("sent")]];
        case "toggle":
        case "draftEdited":
        case "ownerChanged":
          return cancelled();
        default:
          return [state, []];
      }
  }
}

export interface DictateAndSendDependencies {
  readonly voicePhase: () => VoiceInputPhase;
  readonly startVoice: () => Promise<void> | void;
  /**
   * Stops the recording and calls `onReady` once the transcript is in the draft.
   * Returns false when there is nothing to finish.
   */
  readonly finishVoice: (onReady: () => void) => boolean;
  readonly cancelVoice: () => void;
  readonly readDraft: () => string;
  readonly writeDraft: (text: string) => void;
  readonly send: () => void;
  readonly cue: (cue: DictateAndSendCue) => void;
  readonly now?: () => number;
  /** Returns a function that cancels the timer. */
  readonly setTimer?: (delayMs: number, run: () => void) => () => void;
}

const defaultSetTimer = (delayMs: number, run: () => void) => {
  // oxlint-disable-next-line effecttsgo/global-timers -- Clients call this outside an Effect runtime.
  const id = setTimeout(run, delayMs);
  return () => clearTimeout(id);
};

const voiceInactive = (phase: VoiceInputPhase) => phase === "idle" || phase === "error";

/** Click to talk, click to stop, then send after a pause that any click or edit cancels. */
export class DictateAndSend {
  private state: DictateAndSendState = IDLE;
  private draftBefore: string | null = null;
  private cancelTimer: (() => void) | null = null;
  private readonly listeners: Array<() => void> = [];
  private readonly now: () => number;
  private readonly setTimer: (delayMs: number, run: () => void) => () => void;

  private readonly dependencies: DictateAndSendDependencies;

  constructor(dependencies: DictateAndSendDependencies) {
    this.dependencies = dependencies;
    this.now = dependencies.now ?? Date.now;
    this.setTimer = dependencies.setTimer ?? defaultSetTimer;
  }

  readonly getSnapshot = (): DictateAndSendState => this.state;

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.push(listener);
    return () => {
      const index = this.listeners.indexOf(listener);
      if (index >= 0) this.listeners.splice(index, 1);
    };
  };

  toggle(): void {
    this.dispatch({ type: "toggle", voicePhase: this.dependencies.voicePhase() });
  }

  /** Stops everything and removes the dictated text. Returns false when there was nothing to stop. */
  panic(): boolean {
    if (this.state.phase === "idle") return false;
    this.dispatch({ type: "panic" });
    return true;
  }

  draftEdited(): void {
    this.dispatch({ type: "draftEdited" });
  }

  ownerChanged(): void {
    this.dispatch({ type: "ownerChanged" });
  }

  /** Call whenever the voice session's phase changes. */
  voiceChanged(phase: VoiceInputPhase): void {
    if (voiceInactive(phase)) this.endIfVoiceStaysInactive();
  }

  dispose(): void {
    this.clearTimer();
    this.listeners.length = 0;
  }

  // Some voice sessions report idle just before they hand over the transcript,
  // so the decision waits one timer turn.
  private endIfVoiceStaysInactive(): void {
    const state = this.state;
    if (state.phase !== "listening" && state.phase !== "transcribing") return;
    this.clearTimer();
    this.cancelTimer = this.setTimer(0, () => {
      this.cancelTimer = null;
      if (this.state === state && voiceInactive(this.dependencies.voicePhase())) {
        this.dispatch({ type: "voiceEnded" });
      }
    });
  }

  private clearTimer(): void {
    this.cancelTimer?.();
    this.cancelTimer = null;
  }

  private dispatch(event: DictateAndSendEvent): void {
    const [next, effects] = transitionDictateAndSend(this.state, event);
    if (next !== this.state) {
      this.clearTimer();
      this.state = next;
      if (next.phase === "countdown") {
        this.cancelTimer = this.setTimer(next.sendAt - this.now(), () => {
          this.cancelTimer = null;
          this.dispatch({ type: "deadline" });
        });
      }
      for (const listener of this.listeners.slice()) listener();
    }
    for (const effect of effects) this.run(effect, next);
    if (this.state.phase === "idle") this.draftBefore = null;
  }

  private run(effect: DictateAndSendEffect, state: DictateAndSendState): void {
    const { dependencies } = this;
    switch (effect.type) {
      case "startVoice": {
        this.draftBefore = dependencies.readDraft();
        const settled = () => {
          if (this.state === state) this.endIfVoiceStaysInactive();
        };
        void Promise.resolve(dependencies.startVoice()).then(settled, settled);
        return;
      }
      case "finishVoice": {
        const accepted = dependencies.finishVoice(() => {
          if (this.state === state) this.dispatch({ type: "transcriptReady", now: this.now() });
        });
        if (!accepted && this.state === state) this.dispatch({ type: "voiceEnded" });
        return;
      }
      case "cancelVoice":
        dependencies.cancelVoice();
        return;
      case "restoreDraft":
        if (this.draftBefore !== null) dependencies.writeDraft(this.draftBefore);
        return;
      case "send":
        dependencies.send();
        return;
      case "cue":
        dependencies.cue(effect.cue);
        return;
    }
  }
}
