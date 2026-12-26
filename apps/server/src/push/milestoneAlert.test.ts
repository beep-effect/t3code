import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  ProjectId,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { type MilestoneEvent, MilestoneId } from "@t3tools/contracts/milestones";
import type { AgentAwarenessPhase, AgentAwarenessState } from "@t3tools/shared/agentAwareness";
import { hashTelemetryId } from "@t3tools/shared/telemetryId";

import { alertData, alertKindOf, stillStands, wantsAlert } from "./milestoneAlert.ts";

const envelope = {
  id: MilestoneId.make("milestone-1"),
  occurredAt: "2026-12-25T00:00:00.000Z",
  projectId: ProjectId.make("project-1"),
  threadId: ThreadId.make("thread-1"),
  parentThreadId: null,
  actor: { type: "agent" as const },
  isSubagentChild: false,
};
const settled = (outcome: "completed" | "failed" | "interrupted" | "cancelled") =>
  ({
    ...envelope,
    type: "thread.run_settled",
    runId: RunId.make("run-1"),
    outcome,
  }) satisfies MilestoneEvent;
const asks = (kind: "approval" | "user_input") =>
  ({
    ...envelope,
    type: "thread.needs_input",
    requestId: RuntimeRequestId.make("request-1"),
    kind,
  }) satisfies MilestoneEvent;

const state = (phase: AgentAwarenessPhase, titles = "Fix login"): AgentAwarenessState => ({
  environmentId: EnvironmentId.make("env-1"),
  threadId: ThreadId.make("thread-1"),
  projectTitle: titles,
  threadTitle: titles,
  phase,
  headline: "",
  modelTitle: "model",
  updatedAt: envelope.occurredAt,
  deepLink: "/threads/env-1/thread-1",
});

const off = {
  notificationsEnabled: true,
  notifyOnApproval: false,
  notifyOnInput: false,
  notifyOnCompletion: false,
  notifyOnFailure: false,
};

it.each([
  [asks("approval"), "notifyOnApproval", "waiting_for_approval", "running", "Approval: Fix login"],
  [asks("user_input"), "notifyOnInput", "waiting_for_input", "running", "Input: Fix login"],
  [settled("completed"), "notifyOnCompletion", "completed", "waiting_for_input", "Done: Fix login"],
  [settled("failed"), "notifyOnFailure", "failed", "waiting_for_approval", "Failed: Fix login"],
] as const)("alerts %o only by its own preference", (event, preference, phase, moved, body) => {
  const kind = alertKindOf(event);
  assert.isNotNull(kind);
  assert.isTrue(wantsAlert({ ...off, [preference]: true }, kind));
  assert.isFalse(wantsAlert({ ...off, [preference]: true, notificationsEnabled: false }, kind));
  assert.isFalse(wantsAlert(off, kind));
  assert.isTrue(stillStands(kind, state(phase)));
  assert.isFalse(stillStands(kind, state(moved)));
  assert.deepStrictEqual(
    alertData({ event, kind, state: state(phase), deviceId: "phone", now: 1234 }),
    {
      t3_kind: "agent_activity",
      device_id: "phone",
      user_hash: hashTelemetryId("direct:phone:phone"),
      updated_at: "1234",
      active: "false",
      alert_id: hashTelemetryId("milestone-1"),
      alert_group: '["env-1","thread-1"]',
      alert_title: "Fix login",
      alert_body: body,
      alert_path: "/threads/env-1/thread-1",
    },
  );
});

it("never alerts for a run the user stopped", () => {
  assert.isNull(alertKindOf(settled("interrupted")));
  assert.isNull(alertKindOf(settled("cancelled")));
});

it("keeps long titles inside Google's 4 KB", () => {
  const data = alertData({
    event: settled("completed"),
    kind: "completed",
    state: state("completed", "\u0001".repeat(5_000)),
    deviceId: "phone",
    now: 1234,
  });
  assert.isBelow(new TextEncoder().encode(JSON.stringify(data)).length, 4096);
});
