import type { SDKCustomTool, SDKCustomToolContext, SDKCustomToolResult } from "@cursor/sdk";
import { TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2UserInputQuestion } from "@t3tools/contracts/orchestrationV2";
import type { ProviderUserInputAnswers } from "@t3tools/contracts/providerPolicy";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

export const CURSOR_CUSTOM_TOOLS_SERVER = "custom-user-tools" as const;
export const CURSOR_ASK_QUESTION_TOOL_NAME = "AskQuestion" as const;

const questionOptionSchema = Schema.Struct({
  id: TrimmedNonEmptyString,
  label: TrimmedNonEmptyString,
});

// Shared schema for both the native AskQuestionInteractionQuery and the custom-user-tools AskQuestion tool.
const questionArgsSchema = Schema.Struct({
  title: Schema.optional(Schema.String),
  questions: Schema.NonEmptyArray(
    Schema.Struct({
      id: TrimmedNonEmptyString,
      prompt: Schema.String,
      promptMarkdown: Schema.optional(Schema.String),
      prompt_markdown: Schema.optional(Schema.String),
      allowMultiple: Schema.optional(Schema.Boolean),
      allow_multiple: Schema.optional(Schema.Boolean),
      options: Schema.Array(questionOptionSchema),
    }),
  ),
});

// The SDK patch forwards the native AskQuestionInteractionQuery on this send only.
// Keep protobuf instances inside the worker. Only plain question data crosses stdio.
const decodeQuery = Schema.decodeUnknownOption(
  Schema.Struct({
    toolCallId: Schema.String,
    args: questionArgsSchema,
  }),
);

const decodeCustomArgs = Schema.decodeUnknownOption(questionArgsSchema);

const CUSTOM_ASK_QUESTION_INPUT_SCHEMA = {
  type: "object",
  properties: {
    title: {
      type: "string",
      description: "Short title for the question prompt.",
    },
    questions: {
      type: "array",
      minItems: 1,
      description: "One or more structured questions to present to the user.",
      items: {
        type: "object",
        properties: {
          id: {
            type: "string",
            description: "Stable identifier for this question.",
          },
          prompt: {
            type: "string",
            description: "Question text shown to the user.",
          },
          allow_multiple: {
            type: "boolean",
            description: "Allow the user to select more than one option.",
          },
          options: {
            type: "array",
            description: "Selectable choices for the user (they can also type a custom answer).",
            items: {
              type: "object",
              properties: {
                id: { type: "string", description: "Option identifier returned when selected." },
                label: { type: "string", description: "Option label shown to the user." },
              },
              required: ["id", "label"],
              additionalProperties: false,
            },
          },
        },
        required: ["id", "prompt", "options"],
        additionalProperties: false,
      },
    },
  },
  required: ["questions"],
  additionalProperties: false,
} as const;

export interface CursorQuestion {
  readonly id: string;
  readonly questions: ReadonlyArray<OrchestrationV2UserInputQuestion>;
}

interface CursorAnswer {
  readonly questionId: string;
  readonly selectedOptionIds: ReadonlyArray<string>;
  readonly freeformText: string;
}

// JSON form of AskQuestionResult. The SDK serializes the result using its own protobuf classes.
export type CursorQuestionResult =
  | { readonly success: { readonly answers: ReadonlyArray<CursorAnswer> } }
  | { readonly rejected: { readonly reason: string } };

export function cursorQuestionResult(
  questions: CursorQuestion["questions"],
  answers: ProviderUserInputAnswers | undefined,
): CursorQuestionResult | undefined {
  const result: Array<CursorAnswer> = [];
  for (const question of questions) {
    const raw = answers?.[question.id];
    const values: ReadonlyArray<unknown> = Array.isArray(raw) ? raw : [raw];
    if (values.length === 0 || (!question.multiSelect && values.length !== 1)) return undefined;
    const selected = new Set<string>();
    let freeformText = "";
    for (const value of values) {
      if (typeof value !== "string" || !value.trim()) return undefined;
      const option =
        question.options.find((entry) => entry.value === value) ??
        question.options.find((entry) => entry.label === value);
      if (option?.value !== undefined) selected.add(option.value);
      else if (values.length === 1) freeformText = value;
      else return undefined;
    }
    result.push({ questionId: question.id, selectedOptionIds: [...selected], freeformText });
  }
  return { success: { answers: result } };
}

function normalizeQuestions(
  args: typeof questionArgsSchema.Type,
): Array<OrchestrationV2UserInputQuestion> | undefined {
  const header = args.title?.trim() || "Question";
  const questions: Array<OrchestrationV2UserInputQuestion> = [];
  for (const item of args.questions) {
    const question =
      item.promptMarkdown?.trim() || item.prompt_markdown?.trim() || item.prompt.trim();
    if (
      !question ||
      questions.some((entry) => entry.id === item.id) ||
      new Set(item.options.map((option) => option.id)).size !== item.options.length
    )
      return undefined;
    questions.push({
      id: item.id,
      header,
      question,
      options: item.options.map(({ id, label }) => ({ value: id, label, description: label })),
      multiSelect: item.allowMultiple ?? item.allow_multiple ?? false,
      allowCustomAnswer: true,
      required: true,
    });
  }
  return questions;
}

export function makeCursorQuestions(
  notify: (request: CursorQuestion) => Promise<void>,
  options?: { readonly parentSessionId?: string },
) {
  const pending = new Map<string, PromiseWithResolvers<CursorQuestionResult>>();
  let closed = false;
  let nextCustomId = 0;
  const cancelled: CursorQuestionResult = {
    rejected: { reason: "The turn ended without a user answer." },
  };
  const invalid: CursorQuestionResult = { rejected: { reason: "Invalid AskQuestion request." } };
  const answer = (id: string, result: CursorQuestionResult) => {
    const request = pending.get(id);
    if (request === undefined) return false;
    pending.delete(id);
    request.resolve(result);
    return true;
  };
  const ask = async (
    id: string,
    questions: ReadonlyArray<OrchestrationV2UserInputQuestion>,
    signal?: AbortSignal,
  ): Promise<CursorQuestionResult> => {
    if (closed || signal?.aborted) return cancelled;
    const existing = pending.get(id);
    if (existing !== undefined) return existing.promise;
    const waiter = Promise.withResolvers<CursorQuestionResult>();
    pending.set(id, waiter);
    const onAbort = () => {
      answer(id, cancelled);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      await notify({ id, questions });
      return await waiter.promise;
    } catch {
      answer(id, { rejected: { reason: "T3 could not deliver the question." } });
      return await waiter.promise;
    } finally {
      signal?.removeEventListener("abort", onAbort);
    }
  };
  const onAskQuestion = async (queryId: number, input: unknown): Promise<CursorQuestionResult> => {
    if (closed) return cancelled;
    const decoded = decodeQuery(input);
    if (Option.isNone(decoded)) return invalid;
    const { toolCallId, args } = decoded.value;
    const questions = normalizeQuestions(args);
    if (questions === undefined) return invalid;
    const id = toolCallId.trim() || `query-${queryId}`;
    return ask(id, questions);
  };
  // Cursor's backend omits built-in AskQuestion for SDK clients, so expose it via SDK customTools.
  const customTool: SDKCustomTool = {
    description:
      "Ask the user one or more structured questions in T3 Code and wait for their answer. Opens an interactive question card with selectable options (plus a custom answer field). Use this whenever a user decision, clarification, or approval is needed.",
    inputSchema: CUSTOM_ASK_QUESTION_INPUT_SCHEMA as unknown as Record<string, never>,
    annotations: {
      title: "Ask Question",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    execute: async (args, context: SDKCustomToolContext): Promise<SDKCustomToolResult> => {
      if (
        options?.parentSessionId !== undefined &&
        context.sessionId !== undefined &&
        context.sessionId !== options.parentSessionId
      ) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: "Interactive questions are not supported in local subagent mode.",
            },
          ],
        };
      }
      if (closed || context.signal?.aborted) {
        return {
          isError: true,
          content: [{ type: "text", text: cancelled.rejected.reason }],
        };
      }
      const decoded = decodeCustomArgs(args);
      if (Option.isNone(decoded)) {
        return {
          isError: true,
          content: [{ type: "text", text: invalid.rejected.reason }],
        };
      }
      const questions = normalizeQuestions(decoded.value);
      if (questions === undefined) {
        return {
          isError: true,
          content: [{ type: "text", text: invalid.rejected.reason }],
        };
      }
      const id = context.toolCallId?.trim() || `custom-question-${++nextCustomId}`;
      const result = await ask(id, questions, context.signal);
      if ("rejected" in result) {
        return {
          isError: true,
          content: [{ type: "text", text: result.rejected.reason }],
        };
      }
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({ status: "answered", answers: result.success.answers }),
          },
        ],
      };
    },
  };
  return {
    onAskQuestion,
    customTool,
    answer,
    close() {
      closed = true;
      for (const id of pending.keys()) answer(id, cancelled);
    },
  };
}
