import type * as Context from "effect/Context";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { ProjectId } from "@t3tools/contracts/baseSchemas";

// The thread route loads ChatView lazily; its first transform would eat the test's timeout.
import "~/components/ChatView";
import { chooseAudioDestination } from "~/speech/voiceConsent";
import {
  dispatchedCommands,
  ENVIRONMENT_ID,
  installFakeEnvironment,
  threadWithHistory,
  type FakeDriver,
} from "../../test/fakeEnvironment";
import { openApp } from "../../test/openApp";

// The socket is the only fake layer.
vi.mock("../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../test/fakeEnvironment"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});

vi.mock(import("~/state/server"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const { compileResolvedKeybindingsConfig } = await import("@t3tools/shared/keybindings");
  const keybindings = compileResolvedKeybindingsConfig([
    { key: "mod+shift+]", command: "thread.next", when: "!previewFocus && !previewOpen" },
    { key: "mod+1", command: "thread.jump.1", when: "!previewFocus" },
    { key: "ctrl+e", command: "thread.next", when: "!terminalFocus" },
    { key: "ctrl+q", command: "thread.previous", when: "!terminalFocus" },
    { key: "ctrl+alt+arrowdown", command: "project.next", when: "!terminalFocus" },
    { key: "ctrl+alt+s", command: "composer.dictateAndSend", when: "!terminalFocus" },
    { key: "ctrl+shift+s", command: "thread.settle", when: "!terminalFocus" },
  ]);
  return { ...actual, primaryServerKeybindingsAtom: Atom.make(keybindings) };
});

// A microphone and transcriber that always hear the same words.
vi.mock("~/speech/appleSpeech", () => ({ useAppleSpeechLocales: () => ["en-US"] }));
vi.mock(import("~/speech/browserVoiceInput"), async (original) => ({
  ...(await original()),
  createAppleSpeechVoiceInputPlatform: (() => ({
    recorder: {
      uri: "blob:recording",
      prepareToRecordAsync: async () => {},
      record() {},
      stop: async () => {},
    },
    transcriber: {
      prepare: async () => ({ locale: "en", transcribe: async () => "dictated words" }),
    },
    cancelRecording() {},
    deleteRecording() {},
  })) as never,
}));

it("keeps custom thread shortcuts working after the composer takes focus", async () => {
  const first = threadWithHistory("thread-a", 1);
  const second = threadWithHistory("thread-b", 1);
  const third = threadWithHistory("thread-c", 1);
  const threads = [first, second, third];
  using _environment = installFakeEnvironment(threads);
  using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
  await page.viewport(1400, 900);
  const path = (id: string) => `/${ENVIRONMENT_ID}/${id}`;
  await using app = await openApp(path(first.id));
  const composer = page.getByTestId("composer-editor");
  await userEvent.click(composer);
  await userEvent.keyboard("{Control>}e{/Control}");
  await vi.waitFor(() => expect(app.router.history.location.pathname).toBe(path(second.id)));
  await userEvent.click(composer);
  await userEvent.keyboard("{Control>}e{/Control}");
  await vi.waitFor(() => expect(app.router.history.location.pathname).toBe(path(third.id)));
  await userEvent.click(composer);
  await userEvent.keyboard("{Control>}q{/Control}");
  await vi.waitFor(() => expect(app.router.history.location.pathname).toBe(path(second.id)));

  const input = document.createElement("input");
  document.body.append(input);
  using _input = { [Symbol.dispose]: () => input.remove() };
  for (const attribute of ["data-keybinding-capture", "data-terminal-owner"]) {
    input.setAttribute(attribute, attribute === "data-terminal-owner" ? "drawer" : "");
    input.focus();
    await userEvent.keyboard("{Control>}e{/Control}");
    expect(app.router.history.location.pathname).toBe(path(second.id));
    input.removeAttribute(attribute);
  }

  // A focused widget that claims a thread jump (the SSH host suggestions) keeps it.
  input.addEventListener("keydown", (event) => event.stopPropagation());
  input.focus();
  await userEvent.keyboard("{Meta>}1{/Meta}");
  expect(app.router.history.location.pathname).toBe(path(second.id));
});

it("steps to the next project's thread, past projects without one", async () => {
  const other = ProjectId.make("project-other");
  const first = threadWithHistory("project-step-a", 1);
  const second = { ...threadWithHistory("project-step-b", 1), projectId: other };
  using _environment = installFakeEnvironment([first, second], {
    extraProjects: [
      { id: ProjectId.make("project-empty"), title: "empty" },
      { id: other, title: "other" },
    ],
  });
  await page.viewport(1400, 900);
  await using app = await openApp(`/${ENVIRONMENT_ID}/${first.id}`);
  for (const target of [second, first]) {
    await userEvent.click(page.getByTestId("composer-editor"));
    await userEvent.keyboard("{Control>}{Alt>}{ArrowDown}{/Alt}{/Control}");
    await vi.waitFor(() =>
      expect(app.router.history.location.pathname).toBe(`/${ENVIRONMENT_ID}/${target.id}`),
    );
  }
});

it("dictates and sends, unless an edit or the settle shortcut stops it", async () => {
  const thread = threadWithHistory("dictate-and-send", 1);
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  chooseAudioDestination({ kind: "device" });
  using _destination = { [Symbol.dispose]: () => chooseAudioDestination(null) };
  await page.viewport(1400, 900);
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  const composer = page.getByTestId("composer-editor");
  const press = () => userEvent.keyboard("{Control>}{Alt>}s{/Alt}{/Control}");
  const countdown = page.getByText("Sending in 3 s. Press again to cancel.");
  const draft = () => composer.element().textContent?.trim();
  const dictate = async (typed: string) => {
    await press();
    await expect.element(page.getByText("Listening. Press again to finish.")).toBeVisible();
    // Text typed while recording stays when the dictated text goes.
    await userEvent.keyboard(typed);
    await press();
    await expect.element(countdown).toBeVisible();
  };
  const sent = () => dispatchedCommands().filter((command) => command.type === "message.dispatch");

  await userEvent.click(composer);
  await dictate("typed");
  await vi.waitFor(() => expect(draft()).toBe("typed dictated words"));
  await userEvent.keyboard("{Control>}{Shift>}s{/Shift}{/Control}");
  await expect.element(countdown).not.toBeInTheDocument();
  await vi.waitFor(() => expect(draft()).toBe("typed"));
  expect(dispatchedCommands().map((command) => command.type)).not.toContain("thread.settle");

  await dictate(" again");
  await userEvent.keyboard("!");
  await expect.element(countdown).not.toBeInTheDocument();
  expect(draft()).toBe("typed again dictated words!");
  expect(sent()).toEqual([]);

  await dictate(" last");
  await vi.waitFor(() => expect(sent()).toHaveLength(1), { timeout: 5_000 });
  await vi.waitFor(() => expect(draft()).toBe(""));
});
