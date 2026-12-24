import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import { formatReadToolLabel, formatSearchToolLabel } from "@t3tools/shared/toolActivity";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

type ContentOf<Type extends OrchestrationV2TurnItem["type"], Keys extends PropertyKey> =
  Extract<OrchestrationV2TurnItem, { readonly type: Type }> extends infer Item
    ? { readonly type: Type } & Pick<Item, Extract<keyof Item, Keys>>
    : never;

/** What a tool call shows, without the ids and times that belong to one T3 thread. */
export type CursorCloudToolContent =
  | ContentOf<"command_execution", "input" | "description" | "output" | "exitCode">
  | ContentOf<"file_change", "fileName" | "operation" | "additions" | "deletions" | "diffStr">
  | ContentOf<"file_search", "pattern" | "results">
  | ContentOf<"web_search", "patterns" | "results">
  | ContentOf<"dynamic_tool", "toolName" | "input" | "output">
  | ContentOf<"todo_list", "steps">
  | ContentOf<"proposed_plan", "markdown">
  | ContentOf<"assistant_message", "text">;

export interface CursorCloudToolCall {
  readonly name: string;
  readonly args: unknown;
  /** Only set once the call has ended. */
  readonly result: unknown;
  readonly ended: boolean;
}

interface ToolRow {
  readonly title: string | null;
  readonly content: CursorCloudToolContent;
}

// Cursor does not document these payloads. Every field is optional, so a change on their side makes
// a row plainer instead of failing the turn.
const text = Schema.optional(Schema.String);
const outcome = <Success extends Schema.Top>(success: Success) =>
  Schema.Struct({ success: Schema.optional(success) });

const Command = Schema.Struct({ command: Schema.String, description: text });
const CommandResult = Schema.Struct({
  success: Schema.optional(
    Schema.Struct({
      interleavedOutput: text,
      stdout: text,
      backgroundReason: Schema.optional(Schema.Unknown),
    }),
  ),
  failure: Schema.optional(
    Schema.Struct({
      interleavedOutput: text,
      stderr: text,
      exitCode: Schema.optional(Schema.Int),
    }),
  ),
});

const FilePath = Schema.Struct({ path: Schema.String });
const EditResult = outcome(
  Schema.Struct({
    linesAdded: Schema.optional(Schema.Int),
    linesRemoved: Schema.optional(Schema.Int),
    diffString: text,
  }),
);
const ReadResult = outcome(Schema.Struct({ content: text }));

const FileSearch = Schema.Struct({ globPattern: Schema.String, targetDirectory: text });
const FileSearchResult = outcome(
  Schema.Struct({ files: Schema.optional(Schema.Array(Schema.String)) }),
);

const Grep = Schema.Struct({ pattern: Schema.String, path: text });
const GrepResult = outcome(
  Schema.Struct({
    workspaceResults: Schema.Record(
      Schema.String,
      Schema.Struct({
        content: Schema.optional(
          Schema.Struct({
            matches: Schema.optional(
              Schema.Array(
                Schema.Struct({
                  file: Schema.String,
                  matches: Schema.Array(Schema.Struct({ lineNumber: Schema.Int, content: text })),
                }),
              ),
            ),
          }),
        ),
        files: Schema.optional(
          Schema.Struct({ files: Schema.optional(Schema.Array(Schema.String)) }),
        ),
      }),
    ),
  }),
);

const WebSearch = Schema.Struct({ searchTerm: Schema.String });
const WebSearchResult = outcome(
  Schema.Struct({ references: Schema.Array(Schema.Struct({ title: text, chunk: text })) }),
);

const Todos = Schema.Struct({
  todos: Schema.Array(Schema.Struct({ content: Schema.String, status: text })),
});
const TodosResult = outcome(Todos);

const Plan = Schema.Struct({ plan: Schema.String });

const Questions = Schema.Struct({
  title: text,
  questions: Schema.NonEmptyArray(
    Schema.Struct({
      prompt: Schema.String,
      options: Schema.optional(Schema.Array(Schema.Struct({ label: Schema.String }))),
    }),
  ),
});

const Task = Schema.Struct({
  description: text,
  prompt: text,
  model: text,
});
const TaskResult = outcome(
  Schema.Struct({
    conversationSteps: Schema.Array(
      Schema.Struct({ assistantMessage: Schema.optional(Schema.Struct({ text })) }),
    ),
  }),
);

const read = <S extends Schema.Decoder<unknown>>(
  schema: S,
  value: unknown,
): S["Type"] | undefined => Option.getOrUndefined(Schema.decodeUnknownOption(schema)(value));

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Cursor reports "completed" for failed calls too, so only the result tells them apart. */
export const cursorCloudToolFailed = (result: unknown): boolean =>
  isRecord(result) && ("failure" in result || "error" in result);

function failureText(result: unknown): string | undefined {
  if (!cursorCloudToolFailed(result) || !isRecord(result)) return undefined;
  const failure = result.error ?? result.failure;
  const message = isRecord(failure) ? failure.errorMessage : failure;
  return typeof message === "string" ? message : JSON.stringify(failure);
}

const REPOSITORY_FOLDER = /^\/agent\/repos\/[^/]+\/(?=.)/;

/** The agent's own checkout is not on this computer, so its folder is noise. */
const repositoryPath = (path: string): string => path.replace(REPOSITORY_FOLDER, "");

const repositoryDiff = (diff: string): string =>
  diff.replace(/^(--- a|\+\+\+ b)\/(\/.*)$/gm, (_line, side: string, path: string) => {
    const relative = repositoryPath(path);
    return `${side}${relative.startsWith("/") ? "" : "/"}${relative}`;
  });

const nonEmpty = (values: ReadonlyArray<string | undefined>): string | undefined => {
  const joined = values.filter((value) => value !== undefined && value.length > 0).join("\n");
  return joined.length === 0 ? undefined : joined;
};

function commandRow({ args, result, ended }: CursorCloudToolCall): ToolRow | undefined {
  const command = read(Command, args);
  if (command === undefined) return undefined;
  const outcome = read(CommandResult, result);
  const output =
    nonEmpty([outcome?.success?.interleavedOutput ?? outcome?.success?.stdout]) ??
    nonEmpty([outcome?.failure?.interleavedOutput ?? outcome?.failure?.stderr]) ??
    (outcome?.failure === undefined ? failureText(result) : undefined);
  const exitCode =
    outcome?.failure?.exitCode ??
    (ended && outcome?.success !== undefined && outcome.success.backgroundReason === undefined
      ? 0
      : undefined);
  return {
    title: null,
    content: {
      type: "command_execution",
      input: command.command,
      ...(command.description === undefined ? {} : { description: command.description }),
      ...(output === undefined ? {} : { output }),
      ...(exitCode === undefined ? {} : { exitCode }),
    },
  };
}

const fileRow =
  (operation: "edit" | "delete") =>
  ({ args, result }: CursorCloudToolCall): ToolRow | undefined => {
    const fileName = repositoryPath(read(FilePath, args)?.path.trim() ?? "");
    if (fileName.length === 0) return undefined;
    const edit = read(EditResult, result)?.success;
    const diffStr =
      edit?.diffString === undefined ? failureText(result) : repositoryDiff(edit.diffString);
    return {
      title: null,
      content: {
        type: "file_change",
        fileName,
        operation: edit?.diffString?.startsWith("--- /dev/null") === true ? "create" : operation,
        ...(edit?.linesAdded === undefined ? {} : { additions: Math.max(0, edit.linesAdded) }),
        ...(edit?.linesRemoved === undefined ? {} : { deletions: Math.max(0, edit.linesRemoved) }),
        ...(diffStr === undefined ? {} : { diffStr }),
      },
    };
  };

function readRow({ args, result }: CursorCloudToolCall): ToolRow | undefined {
  const file = read(FilePath, args);
  if (file === undefined) return undefined;
  const path = repositoryPath(file.path);
  const output = read(ReadResult, result)?.success?.content ?? failureText(result);
  return {
    title: formatReadToolLabel(path),
    content: {
      type: "dynamic_tool",
      toolName: "Read",
      input: { path },
      ...(output === undefined ? {} : { output }),
    },
  };
}

function searchRow(input: {
  readonly pattern: string;
  readonly labelInput: Record<string, unknown>;
  readonly target: string | undefined;
  readonly results: ReadonlyArray<{ fileName: string; line?: number; preview?: string }>;
  readonly failure: string | undefined;
}): ToolRow {
  const results =
    input.failure === undefined
      ? input.results.filter((entry) => entry.fileName.length > 0)
      : [{ fileName: input.target?.trim() || ".", preview: input.failure }];
  return {
    title: formatSearchToolLabel(input.labelInput) ?? null,
    content: {
      type: "file_search",
      pattern: input.pattern,
      ...(results.length === 0 ? {} : { results }),
    },
  };
}

function fileSearchRow({ args, result }: CursorCloudToolCall): ToolRow | undefined {
  const search = read(FileSearch, args);
  if (search === undefined) return undefined;
  return searchRow({
    pattern: search.globPattern,
    labelInput: search,
    target: search.targetDirectory,
    results: (read(FileSearchResult, result)?.success?.files ?? []).map((file) => ({
      fileName: repositoryPath(file),
    })),
    failure: failureText(result),
  });
}

function grepRow({ args, result }: CursorCloudToolCall): ToolRow | undefined {
  const grep = read(Grep, args);
  if (grep === undefined) return undefined;
  return searchRow({
    pattern: grep.pattern,
    labelInput: { pattern: grep.pattern, ...(grep.path === undefined ? {} : { path: grep.path }) },
    target: grep.path,
    results: Object.values(read(GrepResult, result)?.success?.workspaceResults ?? {}).flatMap(
      (workspace) => [
        ...(workspace.files?.files ?? []).map((file) => ({ fileName: repositoryPath(file) })),
        ...(workspace.content?.matches ?? []).flatMap((file) =>
          file.matches.map((match) => ({
            fileName: repositoryPath(file.file),
            ...(match.lineNumber > 0 ? { line: match.lineNumber } : {}),
            ...(match.content === undefined ? {} : { preview: match.content }),
          })),
        ),
      ],
    ),
    failure: failureText(result),
  });
}

function webSearchRow({ args, result }: CursorCloudToolCall): ToolRow | undefined {
  const search = read(WebSearch, args);
  if (search === undefined) return undefined;
  const failure = failureText(result);
  const results =
    failure === undefined
      ? (read(WebSearchResult, result)?.success?.references ?? []).map((reference) => ({
          ...(reference.title === undefined ? {} : { title: reference.title }),
          ...(reference.chunk === undefined ? {} : { snippet: reference.chunk }),
        }))
      : [{ snippet: failure }];
  return {
    title: null,
    content: {
      type: "web_search",
      patterns: [search.searchTerm],
      ...(results.length === 0 ? {} : { results }),
    },
  };
}

function todoRow({ args, result, ended }: CursorCloudToolCall): ToolRow | undefined {
  // The arguments can hold only the changed entries. The result always has the whole list.
  const todos =
    read(TodosResult, result)?.success?.todos ?? (ended ? read(Todos, args)?.todos : []);
  if (todos === undefined || (todos.length === 0 && !ended)) return undefined;
  return {
    title: null,
    content: {
      type: "todo_list",
      steps: todos.flatMap((todo, index) => {
        const status = todo.status?.replace("TODO_STATUS_", "").toLowerCase();
        const step = todo.content.trim();
        return status === "cancelled" || step.length === 0
          ? []
          : [
              {
                id: `todo-${index + 1}`,
                text: step,
                status:
                  status === "in_progress"
                    ? ("running" as const)
                    : status === "completed"
                      ? ("completed" as const)
                      : ("pending" as const),
              },
            ];
      }),
    },
  };
}

function planRow({ args }: CursorCloudToolCall): ToolRow | undefined {
  const plan = read(Plan, args);
  return plan === undefined
    ? undefined
    : { title: null, content: { type: "proposed_plan", markdown: plan.plan } };
}

/** Cursor's cloud agent ends its run after a question. The user's next message is the answer. */
function questionRow({ args, ended }: CursorCloudToolCall): ToolRow | undefined {
  const asked = ended ? read(Questions, args) : undefined;
  if (asked === undefined) return undefined;
  const numbered = asked.questions.length > 1;
  const body = asked.questions
    .map((question, index) =>
      [
        `${numbered ? `${index + 1}. ` : ""}${question.prompt.trim()}`,
        ...(question.options ?? []).map(
          (option) => `${numbered ? "   " : ""}- ${option.label.trim()}`,
        ),
      ].join("\n"),
    )
    .join("\n\n");
  return {
    title: null,
    content: {
      type: "assistant_message",
      text: numbered && asked.title?.trim() ? `**${asked.title.trim()}**\n\n${body}` : body,
    },
  };
}

function taskRow({ args, result }: CursorCloudToolCall): ToolRow | undefined {
  const task = read(Task, args);
  if (task === undefined) return undefined;
  const output =
    read(TaskResult, result)?.success?.conversationSteps.findLast(
      (step) => step.assistantMessage?.text !== undefined,
    )?.assistantMessage?.text ?? failureText(result);
  return {
    title: task.description?.trim() || null,
    content: {
      type: "dynamic_tool",
      toolName: "Task",
      input: {
        ...(task.description === undefined ? {} : { description: task.description }),
        ...(task.prompt === undefined ? {} : { prompt: task.prompt }),
        ...(task.model === undefined ? {} : { model: task.model }),
      },
      ...(output === undefined ? {} : { output }),
    },
  };
}

const TOOL_ROWS: Readonly<Record<string, (call: CursorCloudToolCall) => ToolRow | undefined>> = {
  run_terminal_cmd: commandRow,
  edit_file: fileRow("edit"),
  delete_file: fileRow("delete"),
  read_file: readRow,
  file_search: fileSearchRow,
  grep_search: grepRow,
  web_search: webSearchRow,
  todo_write: todoRow,
  create_plan: planRow,
  ask_question: questionRow,
  task: taskRow,
};

/** Cursor's own bookkeeping: looking up tool descriptions and waiting for its background work. */
const HIDDEN_TOOLS: ReadonlyArray<string> = ["get_mcp_tools", "await"];

/** `undefined` while a call has nothing to show yet: arguments arrive in pieces. */
export function cursorCloudToolRow(call: CursorCloudToolCall): ToolRow | undefined {
  if (HIDDEN_TOOLS.includes(call.name)) return undefined;
  const mapper = Object.hasOwn(TOOL_ROWS, call.name) ? TOOL_ROWS[call.name] : undefined;
  const known = mapper?.(call);
  if (known !== undefined) return known;
  const waitingForArguments = mapper !== undefined || call.args === undefined || call.args === null;
  if (waitingForArguments && !call.ended) return undefined;
  return {
    title: null,
    content: {
      type: "dynamic_tool",
      toolName: call.name.trim() || "Tool",
      input: call.args ?? {},
      ...(call.result === undefined || call.result === null ? {} : { output: call.result }),
    },
  };
}
