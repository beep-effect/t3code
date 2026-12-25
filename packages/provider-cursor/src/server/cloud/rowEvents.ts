import {
  PlanId,
  type NodeId,
  type ProviderThreadId,
  type ProviderTurnId,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ExecutionNode,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { derive } from "@t3tools/provider-core/server/IdAllocator";
import type { ProviderAdapterEvent } from "@t3tools/provider-core/server/ProviderAdapter";
import type * as DateTime from "effect/DateTime";

import { CURSOR_CLOUD_PROVIDER, type CursorCloudRunRef } from "./model.ts";
import type { CursorCloudRow } from "./projection.ts";

const driver = CURSOR_CLOUD_PROVIDER;

/** The T3 turn that rows are written to. */
export interface CursorCloudRowTarget {
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly rootNodeId: NodeId;
  readonly providerThreadId: ProviderThreadId;
  readonly providerTurnId: ProviderTurnId;
}

function nodeKind(row: CursorCloudRow): OrchestrationV2ExecutionNode["kind"] {
  switch (row.content.type) {
    case "assistant_message":
    case "reasoning":
    case "todo_list":
      return row.content.type;
    case "proposed_plan":
      return "plan";
    default:
      return "tool_call";
  }
}

/**
 * Everything one row writes. The ids come only from Cursor's ids and the row's place in the run, so
 * reading a run again, in this turn or a later one, updates the same rows.
 */
export function cursorCloudRowEvents(input: {
  readonly target: CursorCloudRowTarget;
  readonly run: CursorCloudRunRef;
  readonly row: CursorCloudRow;
  readonly ordinal: number;
  readonly startedAt: DateTime.Utc;
  readonly now: DateTime.Utc;
}): ReadonlyArray<ProviderAdapterEvent> {
  const { target, row, startedAt, now } = input;
  const { rootNodeId, ...turn } = target;
  const { threadId, runId } = turn;
  const native = {
    driver,
    nativeItemId: `${input.run.agentId}:${input.run.runId}:${row.key}`,
  };
  const nativeItemRef = {
    driver,
    nativeId: native.nativeItemId,
    strength: "strong" as const,
  };
  const nodeId = derive.nodeFromProviderItem(native);
  const messageId = derive.messageFromProviderItem(native);
  const planId = PlanId.make(`${nodeId}:plan`);
  const streaming = row.status === "running";
  const completedAt = streaming ? null : now;
  const base = {
    id: derive.turnItemFromProviderItem(native),
    ...turn,
    nodeId,
    nativeItemRef,
    parentItemId: null,
    ordinal: input.ordinal,
    status: row.status,
    title: row.title,
    startedAt,
    completedAt,
    updatedAt: now,
  };
  const plan = {
    id: planId,
    threadId,
    runId,
    nodeId,
    status: row.status === "completed" ? ("active" as const) : ("draft" as const),
  };

  const before: Array<ProviderAdapterEvent> = [];
  let turnItem: OrchestrationV2TurnItem;
  switch (row.content.type) {
    case "assistant_message":
      before.push({
        type: "message.updated",
        driver,
        message: {
          id: messageId,
          threadId,
          runId,
          nodeId,
          role: "assistant",
          text: row.content.text,
          attachments: [],
          streaming,
          createdBy: "agent",
          creationSource: "provider",
          createdAt: startedAt,
          updatedAt: now,
        },
      });
      turnItem = { ...base, ...row.content, messageId, streaming };
      break;
    case "reasoning":
      turnItem = { ...base, ...row.content, streaming };
      break;
    case "proposed_plan":
      before.push({
        type: "plan.updated",
        driver,
        plan: { ...plan, kind: "proposed_plan", markdown: row.content.markdown },
      });
      turnItem = { ...base, ...row.content, planId, streaming };
      break;
    case "todo_list":
      before.push({
        type: "plan.updated",
        driver,
        plan: { ...plan, kind: "todo_list", steps: row.content.steps },
      });
      turnItem = { ...base, ...row.content, planId };
      break;
    case "compaction":
      turnItem = { ...base, ...row.content, driver };
      break;
    default:
      turnItem = { ...base, ...row.content };
  }

  return [
    {
      type: "node.updated",
      driver,
      node: {
        id: nodeId,
        ...turn,
        parentNodeId: rootNodeId,
        rootNodeId,
        kind: nodeKind(row),
        status: row.status,
        countsForRun: false,
        nativeItemRef,
        runtimeRequestId: null,
        checkpointScopeId: null,
        startedAt,
        completedAt,
      },
    },
    ...before,
    { type: "turn_item.updated", driver, turnItem },
  ];
}

export function cursorCloudNoticeEvent(input: {
  readonly target: CursorCloudRowTarget;
  /** A notice with the same key replaces the earlier one. */
  readonly key: string;
  readonly level: "info" | "warning";
  readonly message: string;
  readonly ordinal: number;
  readonly now: DateTime.Utc;
}): ProviderAdapterEvent {
  const { rootNodeId, ...turn } = input.target;
  return {
    type: "turn_item.updated",
    driver,
    turnItem: {
      id: derive.turnItemFromProviderItem({ driver, nativeItemId: input.key }),
      ...turn,
      nodeId: rootNodeId,
      nativeItemRef: { driver, nativeId: input.key, strength: "weak" },
      parentItemId: null,
      ordinal: input.ordinal,
      status: "completed",
      title: null,
      startedAt: input.now,
      completedAt: input.now,
      updatedAt: input.now,
      type: "system_notice",
      level: input.level,
      message: input.message,
    },
  };
}
