import { RegistryContext } from "@effect/atom-react";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { LocalServerApp } from "@t3tools/contracts/preview";
import * as Option from "effect/Option";
import type * as Atom from "effect/reactivity/Atom";
import { Profiler } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

const ENV_ID = EnvironmentId.make("env");

const makePresentation = (options?: {
  readonly localServerStop?: boolean;
  readonly revision?: number;
}) => ({
  connection: { phase: "connected" as const },
  entry: {
    target: {
      _tag: "BearerConnectionTarget" as const,
      connectionId: "saved:remote",
      label: "Remote",
    },
    profile: Option.none(),
    pinned: false,
  },
  serverConfig: {
    environment: {
      capabilities: {
        localServerStop: options?.localServerStop ?? false,
      },
    },
    revision: options?.revision ?? 0,
  },
});

const mocks = vi.hoisted(() => ({
  shell: { openExternal: vi.fn(async (_url: string) => undefined) },
  presentationAtom: null as Atom.Writable<ReturnType<typeof makePresentation> | null> | null,
}));

const withoutMainPort = (count: number, firstPort: number) => ({
  mainPort: null,
  url: null,
  otherPorts: Array.from({ length: count }, (_, index) => firstPort + index),
});

const servers = Array.from({ length: 10 }, (_, index): LocalServerApp => ({
  name: `app-${index}`,
  nameSource: "folder",
  mainPort: 3000 + index,
  otherPorts: index === 0 ? [46000] : [],
  url: `http://localhost:${3000 + index}`,
  owner: {
    threadId: ThreadId.make("a"),
    threadTitle: "Thread",
    projectTitle: "Project",
    canOpenThread: true,
    leftRunning: false,
    startedBy: null,
  },
  processName: "node",
  folder: null,
  startedAt: null,
  recent: false,
  stop: { pid: index, port: 3000 + index },
  ...(index === 1 ? withoutMainPort(2, 47000) : index === 2 ? withoutMainPort(48, 48000) : {}),
}));

vi.mock("~/env", () => ({ isElectron: true }));
vi.mock(import("../../state/portForwards"), async (importOriginal) => ({
  ...(await importOriginal()),
  canForwardPorts: () => true,
  useForwardLocality: () => "remote" as const,
  usePortForwards: () => [],
  forwardPort: (async (environmentId: string, remotePort: number) => ({
    environmentId,
    remotePort,
    localPort: 45000,
  })) as never,
}));
vi.mock(import("../../state/session"), async (importOriginal) => ({
  ...(await importOriginal()),
  useEnvironmentScope: () => true,
}));
vi.mock(import("../../state/presentation"), async (importOriginal) => {
  const { useAtomValue } = await import("@effect/atom-react");
  const { Atom: ReactivityAtom } = await import("effect/reactivity");
  const actual = await importOriginal();
  const presentationAtom = ReactivityAtom.make<ReturnType<typeof makePresentation> | null>(null);
  mocks.presentationAtom = presentationAtom;
  const presentationsAtom = ReactivityAtom.make((get) => {
    const presentation = get(presentationAtom);
    return presentation === null ? new Map() : new Map([[EnvironmentId.make("env"), presentation]]);
  });
  return {
    ...actual,
    environmentPresentations: {
      ...actual.environmentPresentations,
      presentationAtom: (() => presentationAtom) as never,
      presentationsAtom: presentationsAtom as never,
    },
    useEnvironmentPresentation: (() => ({
      isReady: true,
      presentation: useAtomValue(presentationAtom),
    })) as never,
  };
});
vi.mock(import("../../state/preview"), async (importOriginal) => {
  const { Atom: ReactivityAtom } = await import("effect/reactivity");
  const actual = await importOriginal();
  return {
    ...actual,
    previewEnvironment: {
      ...actual.previewEnvironment,
      stopLocalServer: {
        ...actual.previewEnvironment.stopLocalServer,
        permissionAtom: (() => ReactivityAtom.make(true)) as never,
      },
    },
  };
});
vi.mock(import("../../localApi"), async (importOriginal) => ({
  ...(await importOriginal()),
  readLocalApi: (() => ({ shell: mocks.shell })) as never,
}));
vi.mock(import("../../portDiscoveryState"), async (importOriginal) => ({
  ...(await importOriginal()),
  useLocalServerGroups: () => ({
    own: servers,
    configured: [],
    otherThreads: [],
    leftRunning: [],
  }),
}));

import { appAtomRegistry } from "../../rpc/atomRegistry";
import { act, render } from "../../../test/render";
import { ThreadServersPanel } from "./ThreadServersPanel";

function setup() {
  appAtomRegistry.set(mocks.presentationAtom!, makePresentation());
  mocks.shell.openExternal.mockClear();
}

const panel = (threadId: string) => (
  <RegistryContext.Provider value={appAtomRegistry}>
    <ThreadServersPanel environmentId={ENV_ID} threadId={ThreadId.make(threadId)} />
  </RegistryContext.Provider>
);

it("opens a remote server in the system browser through the forward a modified click starts", async () => {
  setup();
  await using _screen = await render(panel("a"));
  await page.getByRole("button", { name: "Open app-0" }).click({ modifiers: ["ControlOrMeta"] });
  await vi.waitFor(() =>
    expect(mocks.shell.openExternal).toHaveBeenCalledWith("http://localhost:45000/"),
  );
});

it("forwards an app's other ports too", async () => {
  setup();
  await using _screen = await render(panel("c"));
  await page.getByRole("button", { name: "1 more port" }).click();
  const forward = page.getByRole("button", { name: "Forward localhost:46000 to this machine" });
  await expect.element(forward).toBeVisible();
});

it("lists the ports of an app without a main port, but folds many", async () => {
  setup();
  await using _screen = await render(panel("d"));
  await expect.element(page.getByRole("button", { name: "Open localhost:47001" })).toBeVisible();
  const many = page.getByRole("button", { name: "Open localhost:48047" });
  await expect.element(many).not.toBeInTheDocument();
  await page.getByRole("button", { name: "48 ports" }).click();
  await expect.element(many).toBeVisible();
});

it("skips re-renders on unrelated environment config updates when servers are listed", async () => {
  setup();

  let updateCommits = 0;
  await using _screen = await render(
    <Profiler
      id="ThreadServersPanel-with-servers"
      onRender={(_id, phase) => {
        if (phase === "update") updateCommits += 1;
      }}
    >
      {panel("b")}
    </Profiler>,
  );

  await expect.element(page.getByText("app-0", { exact: true })).toBeVisible();
  updateCommits = 0;

  for (let revision = 1; revision <= 3; revision++) {
    await act(() => {
      appAtomRegistry.set(
        mocks.presentationAtom!,
        makePresentation({ localServerStop: false, revision }),
      );
    });
  }
  expect(updateCommits).toBe(0);

  // Real capability change still updates the UI.
  await act(() => {
    appAtomRegistry.set(
      mocks.presentationAtom!,
      makePresentation({ localServerStop: true, revision: 4 }),
    );
  });
  await expect.element(page.getByRole("button", { name: "Stop app-0" })).toBeInTheDocument();
});
