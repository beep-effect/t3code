import type { SDKCustomToolResult } from "@cursor/sdk";
import { assert, describe, it } from "@effect/vitest";

import {
  CURSOR_ASK_QUESTION_TOOL_NAME,
  CURSOR_CUSTOM_TOOLS_SERVER,
  cursorQuestionResult,
  makeCursorQuestions,
  type CursorQuestion,
} from "./cursorQuestions.ts";

function readToolText(result: SDKCustomToolResult): {
  readonly isError: boolean;
  readonly text: string;
} {
  if (
    typeof result !== "object" ||
    result === null ||
    !("content" in result) ||
    !Array.isArray(result.content)
  ) {
    assert.fail("Expected structured content result");
  }
  const first = result.content[0];
  if (typeof first !== "object" || first === null || !("type" in first) || first.type !== "text") {
    assert.fail("Expected text content part");
  }
  return {
    isError: "isError" in result && result.isError === true,
    text: "text" in first && typeof first.text === "string" ? first.text : "",
  };
}

describe("cursorQuestions", () => {
  it("exposes AskQuestion as a custom tool that round-trips answers, freeform text, and dismissals", async () => {
    const received: Array<CursorQuestion> = [];
    const questions = makeCursorQuestions(
      async (request) => {
        received.push(request);
      },
      { parentSessionId: "parent-session" },
    );

    assert.equal(CURSOR_CUSTOM_TOOLS_SERVER, "custom-user-tools");
    assert.equal(CURSOR_ASK_QUESTION_TOOL_NAME, "AskQuestion");
    assert.equal(questions.customTool.annotations?.readOnlyHint, true);

    const pendingAnswer = questions.customTool.execute(
      {
        title: "Deploy target",
        questions: [
          {
            id: "deploy",
            prompt: "Deploy live services now?",
            allow_multiple: false,
            options: [
              { id: "both", label: "Deploy both (Recommended)" },
              { id: "gallery", label: "Restart gallery only" },
            ],
          },
        ],
      } as never,
      { toolCallId: "custom-1", sessionId: "parent-session" },
    );

    assert.equal(received.length, 1);
    assert.equal(received[0]?.id, "custom-1");
    assert.equal(received[0]?.questions[0]?.header, "Deploy target");
    assert.equal(received[0]?.questions[0]?.question, "Deploy live services now?");
    assert.deepEqual(
      received[0]?.questions[0]?.options.map((opt) => opt.value),
      ["both", "gallery"],
    );

    const encoded = cursorQuestionResult(received[0]!.questions, { deploy: "both" });
    assert.isDefined(encoded);
    assert.equal(questions.answer("custom-1", encoded!), true);

    const answered = readToolText(await pendingAnswer);
    assert.equal(answered.isError, false);
    assert.deepEqual(JSON.parse(answered.text), {
      status: "answered",
      answers: [{ questionId: "deploy", selectedOptionIds: ["both"], freeformText: "" }],
    });

    // Dismissing returns isError: true with the rejection reason.
    const pendingDismiss = questions.customTool.execute(
      {
        questions: [
          {
            id: "next",
            prompt: "Proceed?",
            options: [{ id: "yes", label: "Yes" }],
          },
        ],
      } as never,
      { toolCallId: "custom-2", sessionId: "parent-session" },
    );
    assert.equal(
      questions.answer("custom-2", { rejected: { reason: "The user dismissed this question." } }),
      true,
    );
    const dismissed = readToolText(await pendingDismiss);
    assert.equal(dismissed.isError, true);
    assert.equal(dismissed.text, "The user dismissed this question.");
  });

  it("rejects local subagent calls, invalid payloads, and aborts cleanly via signal", async () => {
    const received: Array<CursorQuestion> = [];
    const questions = makeCursorQuestions(
      async (request) => {
        received.push(request);
      },
      { parentSessionId: "parent-session" },
    );

    const subagent = readToolText(
      await questions.customTool.execute(
        {
          questions: [{ id: "q", prompt: "Choose", options: [{ id: "a", label: "A" }] }],
        } as never,
        { toolCallId: "sub-1", sessionId: "child-session" },
      ),
    );
    assert.equal(received.length, 0);
    assert.equal(subagent.isError, true);
    assert.include(subagent.text, "subagent");

    const bad = readToolText(
      await questions.customTool.execute({ questions: [] } as never, {
        toolCallId: "bad-1",
        sessionId: "parent-session",
      }),
    );
    assert.equal(received.length, 0);
    assert.equal(bad.isError, true);

    const controller = new AbortController();
    const pendingAbort = questions.customTool.execute(
      {
        questions: [{ id: "q", prompt: "Wait?", options: [{ id: "y", label: "Yes" }] }],
      } as never,
      { toolCallId: "abort-1", sessionId: "parent-session", signal: controller.signal },
    );
    assert.equal(received.length, 1);
    controller.abort();
    const aborted = readToolText(await pendingAbort);
    assert.equal(aborted.isError, true);
    assert.equal(questions.answer("abort-1", { rejected: { reason: "late" } }), false);
  });
});
