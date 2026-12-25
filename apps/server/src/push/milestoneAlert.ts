import type { MilestoneEvent } from "@t3tools/contracts/milestones";
import { directPushUserId, type PushDevicePreferences } from "@t3tools/contracts/pushDevice";
import type { AgentAwarenessState } from "@t3tools/shared/agentAwareness";
import { hashTelemetryId } from "@t3tools/shared/telemetryId";

type AlertKind = "approval" | "input" | "completed" | "failed";

const STATUS: Record<AlertKind, string> = {
  approval: "Approval",
  input: "Input",
  completed: "Done",
  failed: "Failed",
};

const PREFERENCE = {
  approval: "notifyOnApproval",
  input: "notifyOnInput",
  completed: "notifyOnCompletion",
  failed: "notifyOnFailure",
} as const satisfies Record<AlertKind, keyof PushDevicePreferences>;

// Two titles this long stay inside FCM's 4 KB even when every character needs escaping.
const MAX_TITLE_LENGTH = 200;

const clip = (value: string) => {
  const characters = Array.from(value.replace(/\s+/g, " ").trim());
  return characters.length <= MAX_TITLE_LENGTH
    ? characters.join("")
    : `${characters.slice(0, MAX_TITLE_LENGTH - 1).join("")}…`;
};

/** What a milestone would alert about, before looking at the thread. */
export function alertKindOf(event: MilestoneEvent): AlertKind | null {
  if (event.type === "thread.needs_input") return event.kind === "approval" ? "approval" : "input";
  if (event.type !== "thread.run_settled") return null;
  return event.outcome === "completed" || event.outcome === "failed" ? event.outcome : null;
}

export const wantsAlert = (preferences: PushDevicePreferences, kind: AlertKind) =>
  preferences.notificationsEnabled && preferences[PREFERENCE[kind]];

/**
 * Whether the thread still stands where the milestone left it. A finished run is no news while the
 * thread waits on the user or works on, and a request may be answered before its alert goes out.
 */
export const stillStands = (kind: AlertKind, state: AgentAwarenessState | null): boolean =>
  state !== null &&
  (kind === "completed" || kind === "failed"
    ? state.phase === kind
    : state.phase === "waiting_for_approval" || state.phase === "waiting_for_input");

/** The FCM data the Android apps read; the relay sends the same keys. */
export const alertData = (input: {
  readonly event: MilestoneEvent;
  readonly kind: AlertKind;
  readonly state: AgentAwarenessState;
  readonly deviceId: string;
  readonly now: number;
}): Record<string, string> => ({
  t3_kind: "agent_activity",
  device_id: input.deviceId,
  user_hash: hashTelemetryId(`${directPushUserId(input.deviceId)}:${input.deviceId}`),
  updated_at: String(input.now),
  active: "false",
  alert_id: hashTelemetryId(input.event.id),
  alert_group: JSON.stringify([input.state.environmentId, input.state.threadId]),
  alert_title: clip(input.state.threadTitle),
  alert_body: `${STATUS[input.kind]}: ${clip(input.state.projectTitle)}`,
  alert_path: input.state.deepLink,
});
