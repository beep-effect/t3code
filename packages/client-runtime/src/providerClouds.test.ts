import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { describe, expect, it } from "vite-plus/test";

import {
  createProviderCloudsAtom,
  deriveProviderClouds,
  type ProviderCloudsEnvironment,
  type ProviderCloudState,
} from "./providerClouds.ts";

type Provider = ProviderCloudsEnvironment["providers"][number];

const email = "Me@Example.com";
const cursor = (overrides: Partial<Provider> = {}): Provider => ({
  instanceId: ProviderInstanceId.make("cursorCloud"),
  driver: ProviderDriverKind.make("cursorCloud"),
  displayName: "Cursor Cloud",
  enabled: true,
  status: "ready",
  auth: { status: "authenticated", email },
  remoteWorkspace: true,
  cloudAccounts: [{ id: "me@example.com", label: email }],
  ...overrides,
});
const claude = (overrides: Partial<Provider> = {}): Provider => ({
  instanceId: ProviderInstanceId.make("claude_cloud"),
  driver: ProviderDriverKind.make("acpRegistry"),
  displayName: "Claude Cloud",
  enabled: true,
  status: "ready",
  auth: { status: "unknown" },
  cloudAccounts: [
    { id: "b", label: "Work" },
    { id: "a", label: "Home" },
  ],
  ...overrides,
});
const server = (
  name: string,
  providers: ReadonlyArray<Provider>,
  connected = true,
): ProviderCloudsEnvironment => ({
  environmentId: EnvironmentId.make(name),
  connected,
  providers,
});
const derive = (...environments: ReadonlyArray<ProviderCloudsEnvironment>) =>
  deriveProviderClouds({ environments });
const states = (cloud: ReturnType<typeof derive>[number] | undefined) =>
  Object.fromEntries(
    (cloud?.reach ?? []).map((reach) => [reach.environmentId, reach.state]),
  ) as Record<string, ProviderCloudState>;

describe("deriveProviderClouds", () => {
  it("makes one cloud per subscription, with a way in from every server that offers it", () => {
    const clouds = derive(
      server("one", [cursor(), claude()]),
      server("two", [cursor()]),
      server("three", [cursor({ cloudAccounts: [{ id: "you@example.com", label: "you" }] })]),
    );
    expect(clouds.map(({ id, statusShared }) => [id, statusShared])).toEqual([
      ["cloud:acpRegistry:claude_cloud:a", true],
      ["cloud:cursorCloud:cursorCloud:me@example.com", false],
      ["cloud:acpRegistry:claude_cloud:b", true],
      ["cloud:cursorCloud:cursorCloud:you@example.com", false],
    ]);
    expect(states(clouds[1])).toEqual({ one: "ready", two: "ready" });
  });

  it("draws nothing for an instance that is off, has none or does not say", () => {
    expect(
      derive(
        server("off", [cursor({ enabled: false }), claude({ status: "disabled" })]),
        server("none", [claude({ cloudAccounts: [] })]),
        server("silent", [claude({ cloudAccounts: undefined })]),
      ),
    ).toEqual([]);
  });

  it("keeps a cloud whose server is offline or signed out, and never calls it ready unchecked", () => {
    const [cloud] = derive(
      server("offline", [cursor()], false),
      server("expired", [cursor({ status: "error", auth: { status: "unauthenticated" } })]),
      server("unchecked", [cursor({ auth: { status: "unknown" } })]),
      server("failing", [cursor({ status: "error" })]),
    );
    expect(states(cloud)).toEqual({
      offline: "last-known",
      expired: "needs-sign-in",
      unchecked: "not-checked",
      failing: "failing",
    });
  });

  it("reads a provider error, a warning and an account's own sign-in in that order of weight", () => {
    const account = { id: "me@example.com", label: email };
    const own = (signedIn: boolean, rest: Partial<Provider> = {}) =>
      cursor({
        auth: { status: "unknown" },
        ...rest,
        cloudAccounts: [
          { ...account, signedIn },
          { id: "other", label: "Other", signedIn: true },
        ],
      });
    const cloud = derive(
      server("error-unknown", [cursor({ status: "error", auth: { status: "unknown" } })]),
      server("warning-signed-in", [cursor({ status: "warning" })]),
      server("own-yes", [own(true)]),
      server("own-no", [own(false, { auth: { status: "authenticated" } })]),
      server("own-yes-error", [own(true, { status: "error" })]),
      server("own-no-error", [own(false, { status: "error" })]),
    ).find(({ label }) => label === email);
    expect(states(cloud)).toEqual({
      "error-unknown": "failing",
      "warning-signed-in": "ready",
      "own-yes": "ready",
      "own-no": "needs-sign-in",
      "own-yes-error": "failing",
      "own-no-error": "needs-sign-in",
    });
    expect(cloud?.statusShared).toBe(false);
  });

  it("reads servers that predate cloud accounts or name none, merging them only by email", () => {
    const old = { cloudAccounts: undefined };
    const clouds = derive(
      server("new", [cursor()]),
      server("old", [cursor(old)]),
      server("nameless-1", [cursor({ ...old, auth: { status: "unauthenticated" } })]),
      // Another key than the one whose account it read, with a check that has not named its own.
      server("nameless-2", [cursor({ cloudAccounts: [], auth: { status: "unauthenticated" } })]),
    );
    expect(clouds.map(({ label, reach }) => [label, reach.length])).toEqual([
      ["Cursor Cloud", 1],
      ["Cursor Cloud", 1],
      [email, 2],
    ]);
  });
});

describe("createProviderCloudsAtom", () => {
  it("lists a cached offline environment, and keeps its value when only a check's time moves", () => {
    const one = EnvironmentId.make("one");
    const presentation = { connection: { phase: "offline", error: null, traceId: null } } as const;
    const snapshot = (checkedAt: string, status: ServerProvider["status"] = "ready") => ({
      ...cursor({ status }),
      installed: true,
      version: "1.0.0",
      checkedAt,
      models: [],
      slashCommands: [],
      skills: [],
    });
    const presentationsAtom = Atom.make(new Map([[one, presentation]]));
    const providersByEnvironmentAtom = Atom.make(
      new Map<EnvironmentId, ReadonlyArray<ServerProvider>>([
        [one, [snapshot("2026-12-01T00:00:00.000Z")]],
      ]),
    );
    const cloudsAtom = createProviderCloudsAtom({ presentationsAtom, providersByEnvironmentAtom });
    const registry = AtomRegistry.make();
    const unmount = registry.mount(cloudsAtom);
    const before = registry.get(cloudsAtom);
    expect(before.map(({ reach }) => reach)).toEqual([
      [{ environmentId: one, state: "last-known" }],
    ]);
    registry.set(
      providersByEnvironmentAtom,
      new Map([[one, [snapshot("2026-12-02T00:00:00.000Z")]]]),
    );
    expect(registry.get(cloudsAtom)).toBe(before);
    registry.set(providersByEnvironmentAtom, new Map([[one, []]]));
    expect(registry.get(cloudsAtom)).toEqual([]);
    unmount();
    registry.dispose();
  });
});
