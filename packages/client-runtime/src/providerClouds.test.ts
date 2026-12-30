import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { describe, expect, it } from "vite-plus/test";

import {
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
    expect(clouds.map(({ id, severalAccounts }) => [id, severalAccounts])).toEqual([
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
        server("none", [cursor({ cloudAccounts: [] })]),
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

  it("reads servers that predate cloud accounts, merging them only by email", () => {
    const old = { cloudAccounts: undefined };
    const clouds = derive(
      server("new", [cursor()]),
      server("old", [cursor(old)]),
      server("nameless-1", [cursor({ ...old, auth: { status: "unauthenticated" } })]),
      server("nameless-2", [cursor({ ...old, auth: { status: "unauthenticated" } })]),
    );
    expect(clouds.map(({ label, reach }) => [label, reach.length])).toEqual([
      ["Cursor Cloud", 1],
      ["Cursor Cloud", 1],
      [email, 2],
    ]);
  });
});
