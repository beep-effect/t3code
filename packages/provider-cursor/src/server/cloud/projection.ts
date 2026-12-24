import * as Equal from "effect/Equal";
import * as HashMap from "effect/HashMap";
import * as Option from "effect/Option";

import type { CursorCloudRunEvent } from "./model.ts";
import {
  cursorCloudToolFailed,
  cursorCloudToolRow,
  type CursorCloudToolCall,
  type CursorCloudToolContent,
} from "./toolRows.ts";

export type CursorCloudRowStatus = "running" | "completed" | "failed" | "interrupted" | "cancelled";

export type CursorCloudRowContent =
  | CursorCloudToolContent
  | { readonly type: "reasoning"; readonly text: string }
  | { readonly type: "compaction" };

export interface CursorCloudRow {
  /** Unique within the run and the same on every read of it. */
  readonly key: string;
  readonly status: CursorCloudRowStatus;
  readonly title: string | null;
  readonly content: CursorCloudRowContent;
}

/**
 * Everything one read of a run has shown so far. Every read starts at the run's first event, so this
 * depends only on the events: never on time, on chunk size or on what an earlier read saw.
 */
export interface CursorCloudRunView {
  /** In order of first appearance. */
  readonly rows: ReadonlyArray<CursorCloudRow>;
  readonly tools: HashMap.HashMap<string, CursorCloudToolCall>;
  readonly eventCount: number;
  /** This read reached the end of the run. */
  readonly complete: boolean;
}

export const emptyCursorCloudRunView: CursorCloudRunView = {
  rows: [],
  tools: HashMap.empty(),
  eventCount: 0,
  complete: false,
};

const SEGMENTS = {
  Text: { prefix: "text:", content: "assistant_message" },
  Thinking: { prefix: "thinking:", content: "reasoning" },
} as const;

type Segment = keyof typeof SEGMENTS;

const isSegment = (row: CursorCloudRow): boolean =>
  row.key.startsWith(SEGMENTS.Text.prefix) || row.key.startsWith(SEGMENTS.Thinking.prefix);

function closeSegment(rows: ReadonlyArray<CursorCloudRow>): ReadonlyArray<CursorCloudRow> {
  const last = rows.at(-1);
  return last !== undefined && last.status === "running" && isSegment(last)
    ? rows.with(rows.length - 1, { ...last, status: "completed" })
    : rows;
}

/** A new row ends the text before it. An update to a row that is already shown does not. */
function putRow(
  rows: ReadonlyArray<CursorCloudRow>,
  row: CursorCloudRow,
): ReadonlyArray<CursorCloudRow> {
  const index = rows.findIndex((candidate) => candidate.key === row.key);
  return index === -1 ? [...closeSegment(rows), row] : rows.with(index, row);
}

function foldText(
  rows: ReadonlyArray<CursorCloudRow>,
  segment: Segment,
  text: string,
): ReadonlyArray<CursorCloudRow> {
  if (text.length === 0) return rows;
  const { prefix, content } = SEGMENTS[segment];
  const last = rows.at(-1);
  if (
    last !== undefined &&
    last.status === "running" &&
    last.key.startsWith(prefix) &&
    last.content.type === content
  ) {
    return rows.with(rows.length - 1, {
      ...last,
      content: { type: content, text: last.content.text + text },
    });
  }
  return putRow(rows, {
    key: `${prefix}${rows.filter((row) => row.key.startsWith(prefix)).length}`,
    status: "running",
    title: null,
    content: { type: content, text },
  });
}

function foldTool(
  view: CursorCloudRunView,
  event: Extract<CursorCloudRunEvent, { readonly _tag: "Tool" }>,
): Pick<CursorCloudRunView, "rows" | "tools"> {
  const previous = Option.getOrUndefined(HashMap.get(view.tools, event.callId));
  const ended = event.status !== "running";
  const call: CursorCloudToolCall = {
    name: event.name,
    args: event.args ?? previous?.args,
    result: ended ? event.result : undefined,
    ended,
  };
  const tools = HashMap.set(view.tools, event.callId, call);
  const row = cursorCloudToolRow(call);
  if (row === undefined) return { rows: view.rows, tools };
  return {
    tools,
    rows: putRow(view.rows, {
      key: `tool:${event.callId}`,
      status: !ended
        ? "running"
        : event.status === "error" || cursorCloudToolFailed(call.result)
          ? "failed"
          : "completed",
      ...row,
    }),
  };
}

function foldSummary(
  rows: ReadonlyArray<CursorCloudRow>,
  status: "running" | "completed" | "error",
): ReadonlyArray<CursorCloudRow> {
  const open = rows.findLast(
    (row) => row.content.type === "compaction" && row.status === "running",
  );
  return putRow(rows, {
    key:
      open?.key ?? `compaction:${rows.filter((row) => row.content.type === "compaction").length}`,
    status: status === "error" ? "failed" : status,
    title: null,
    content: { type: "compaction" },
  });
}

export function foldCursorCloudRunEvent(
  view: CursorCloudRunView,
  event: CursorCloudRunEvent,
): CursorCloudRunView {
  const next = { ...view, eventCount: view.eventCount + 1 };
  switch (event._tag) {
    case "Text":
    case "Thinking":
      return { ...next, rows: foldText(view.rows, event._tag, event.text) };
    case "Tool":
      return { ...next, ...foldTool(view, event) };
    case "Summary":
      return { ...next, rows: foldSummary(view.rows, event.status) };
    case "Ended":
      return { ...next, complete: true };
  }
}

/** A shorter match between two parts of an answer can be a coincidence, such as one letter. */
const SURE_OVERLAP = 16;

/** Adds what a cut or expired stream lost. `end` is the last part of the run's final answer. */
function repairAnswer(
  rows: ReadonlyArray<CursorCloudRow>,
  end: string,
): ReadonlyArray<CursorCloudRow> {
  if (end.length === 0) return rows;
  const index = rows.findLastIndex((row) => row.key.startsWith(SEGMENTS.Text.prefix));
  const answer = rows[index];
  if (answer?.content.type === "assistant_message") {
    const { text } = answer.content;
    if (text.trimEnd().endsWith(end)) return rows;
    if (index === rows.length - 1) {
      const least = Math.min(SURE_OVERLAP, text.length);
      for (let shared = Math.min(text.length, end.length); shared >= least; shared -= 1) {
        if (!text.endsWith(end.slice(0, shared))) continue;
        return rows.with(index, {
          ...answer,
          content: { type: "assistant_message", text: text + end.slice(shared) },
        });
      }
    }
  }
  return foldText(closeSegment(rows), "Text", end);
}

/** Closes the rows of a run that is over. `answerEnd` is the last part of its final answer. */
export function finishCursorCloudRunView(
  view: CursorCloudRunView,
  answerEnd: string | null,
  unfinished: Exclude<CursorCloudRowStatus, "running">,
): CursorCloudRunView {
  const rows = view.complete ? view.rows : repairAnswer(view.rows, answerEnd?.trimEnd() ?? "");
  return {
    ...view,
    rows: rows.map((row) =>
      row.status === "running"
        ? { ...row, status: isSegment(row) ? "completed" : unfinished }
        : row,
    ),
  };
}

/** The rows that differ from what was last written, in display order. */
export function changedCursorCloudRows(
  written: HashMap.HashMap<string, CursorCloudRow>,
  view: CursorCloudRunView,
): ReadonlyArray<CursorCloudRow> {
  return view.rows.filter(
    (row) => !Equal.equals(Option.getOrUndefined(HashMap.get(written, row.key)), row),
  );
}
