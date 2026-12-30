import type { SDKModel } from "@cursor/sdk";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import type { CursorSettings } from "../settings.ts";
import { CursorSettings as CursorSettingsSchema } from "../settings.ts";
import { createModelCapabilities } from "@t3tools/shared/model";
import { COMPACT_SLASH_COMMAND } from "@t3tools/provider-core/server/snapshotProbe";

import { buildCursorCapabilitiesFromSdkModel, checkCursorProviderStatus } from "./status.ts";
import { CursorCloudSettings } from "../cloudSettings.ts";
import { checkCursorCloudStatus, makeCursorCloudAccountMemory } from "./cloud/status.ts";
import * as CursorSdkCatalog from "./CursorSdkCatalog.ts";
import { loadCursorSdk } from "./sdk.ts";

const { CursorSdkError } = loadCursorSdk();

const decodeCursorCloudSettings = Schema.decodeSync(CursorCloudSettings);
const decodeCursorSettings = Schema.decodeSync(CursorSettingsSchema);

function selectDescriptor(
  id: string,
  label: string,
  options: ReadonlyArray<{ id: string; label: string; isDefault?: boolean }>,
) {
  return {
    id,
    label,
    type: "select" as const,
    options: [...options],
    ...(options.find((option) => option.isDefault)?.id
      ? { currentValue: options.find((option) => option.isDefault)?.id }
      : {}),
  };
}

function booleanDescriptor(id: string, label: string, currentValue?: boolean) {
  return {
    id,
    label,
    type: "boolean" as const,
    ...(typeof currentValue === "boolean" ? { currentValue } : {}),
  };
}

const baseCursorSettings: CursorSettings = decodeCursorSettings({
  enabled: true,
  customModels: [],
});

const sdkParameterizedModel = {
  id: "claude-opus-4-8",
  displayName: "Opus 4.8",
  parameters: [
    {
      id: "thinking",
      displayName: "Thinking",
      values: [{ value: "false" }, { value: "true" }],
    },
    {
      id: "context",
      displayName: "Context",
      values: [
        { value: "300k", displayName: "300K" },
        { value: "1m", displayName: "1M" },
      ],
    },
    {
      id: "effort",
      displayName: "Effort",
      values: [
        { value: "low", displayName: "Low" },
        { value: "high", displayName: "High" },
      ],
    },
    {
      id: "fast",
      displayName: "Fast",
      values: [{ value: "false" }, { value: "true", displayName: "Fast" }],
    },
  ],
  variants: [
    {
      displayName: "Opus 4.8",
      isDefault: true,
      params: [
        { id: "thinking", value: "true" },
        { id: "context", value: "1m" },
        { id: "effort", value: "high" },
        { id: "fast", value: "false" },
      ],
    },
  ],
} satisfies SDKModel;

describe("Cursor SDK model discovery", () => {
  it("maps native SDK parameter ids and default variant values to model capabilities", () => {
    expect(buildCursorCapabilitiesFromSdkModel(sdkParameterizedModel)).toEqual(
      createModelCapabilities({
        optionDescriptors: [
          selectDescriptor("effort", "Effort", [
            { id: "low", label: "Low" },
            { id: "high", label: "High", isDefault: true },
          ]),
          selectDescriptor("contextWindow", "Context", [
            { id: "300k", label: "300K" },
            { id: "1m", label: "1M", isDefault: true },
          ]),
          booleanDescriptor("fastMode", "Fast", false),
          booleanDescriptor("thinking", "Thinking", true),
        ],
      }),
    );
  });
});

describe("checkCursorProviderStatus", () => {
  it.effect("uses the SDK catalog when CURSOR_API_KEY is configured", () =>
    Effect.gen(function* () {
      const provider = yield* checkCursorProviderStatus(
        {
          ...baseCursorSettings,
          customModels: ["internal/cursor-model"],
        },
        { CURSOR_API_KEY: "test-cursor-key" },
      ).pipe(
        Effect.provide(
          CursorSdkCatalog.layerTest((apiKey) => {
            expect(apiKey).toBe("test-cursor-key");
            return Effect.succeed({
              user: {
                apiKeyName: "test-key",
                userEmail: "cursor@example.com",
                createdAt: "2026-01-01T00:00:00.000Z",
              },
              models: [sdkParameterizedModel],
            });
          }),
        ),
      );

      expect(provider).toMatchObject({
        status: "ready",
        slashCommands: [COMPACT_SLASH_COMMAND],
        auth: {
          status: "authenticated",
          type: "api-key",
          label: "Grok Build API key (test-key)",
          email: "cursor@example.com",
        },
        models: [
          { slug: "claude-opus-4-8", isCustom: false },
          { slug: "internal/cursor-model", isCustom: true },
        ],
      });
    }),
  );

  it.effect("reports the bundled Cursor SDK version once the SDK answers", () =>
    Effect.gen(function* () {
      const provider = yield* checkCursorProviderStatus(baseCursorSettings, {
        CURSOR_API_KEY: "test-cursor-key",
      }).pipe(
        Effect.provide(
          CursorSdkCatalog.layerTest(() =>
            Effect.succeed({
              user: {
                apiKeyName: "test-key",
                createdAt: "2026-01-01T00:00:00.000Z",
              },
              models: [sdkParameterizedModel],
            }),
          ),
        ),
      );

      expect(provider.status).toBe("ready");
      expect(provider.version).toMatch(/^\d+\.\d+\.\d+/);
    }),
  );

  it.effect("surfaces SDK authentication failures", () =>
    Effect.gen(function* () {
      const provider = yield* checkCursorProviderStatus(baseCursorSettings, {
        CURSOR_API_KEY: "invalid-test-key",
      }).pipe(
        Effect.provide(
          CursorSdkCatalog.layerTest(() =>
            Effect.fail(
              new CursorSdkCatalog.CursorSdkCatalogError({
                authenticationFailure: true,
                cause: new Error("unauthorized"),
              }),
            ),
          ),
        ),
      );

      expect(provider).toMatchObject({
        status: "error",
        auth: { status: "unauthenticated" },
        message: "Cursor SDK authentication failed. Check CURSOR_API_KEY.",
      });
    }),
  );

  it.effect.each([
    {
      name: "keeps models when /v1/me is blocked",
      meFailure: new CursorSdkError("[feature_unavailable] Not available for this team.", {
        code: "feature_unavailable",
        status: 403,
      }),
      expected: {
        status: "ready",
        auth: { status: "authenticated", type: "api-key", label: "Grok Build API key" },
        models: [{ slug: "claude-opus-4-8", isCustom: false }],
      },
    },
    {
      name: "keeps the paid-plan message when /v1/me returns plan_required",
      meFailure: new CursorSdkError("[plan_required] Not available for free users.", {
        code: "plan_required",
        status: 403,
      }),
      expected: {
        status: "error",
        auth: { status: "unknown" },
        message:
          "Grok Build needs a paid plan to run in T3 Code. Upgrade the account that owns CURSOR_API_KEY or use a key from a paid account.",
      },
    },
    {
      name: "fails when /v1/me has a server error",
      meFailure: new CursorSdkError("[unknown] Service unavailable", {
        code: "unknown",
        status: 503,
      }),
      expected: {
        status: "error",
        auth: { status: "unknown" },
        message: "Cursor SDK catalog request failed. Check server logs for details.",
      },
    },
  ])("$name", ({ meFailure, expected }) =>
    Effect.gen(function* () {
      const catalog = yield* CursorSdkCatalog.makeCursorSdkCatalog({
        readUser: () =>
          Effect.fail(
            new CursorSdkCatalog.CursorSdkCatalogError({
              authenticationFailure: meFailure.status === 401,
              ...(meFailure.status === undefined ? {} : { status: meFailure.status }),
              ...(meFailure.code === undefined ? {} : { code: meFailure.code }),
              cause: meFailure,
            }),
          ),
        readModels: () => Effect.succeed([sdkParameterizedModel]),
      });
      const provider = yield* checkCursorProviderStatus(baseCursorSettings, {
        CURSOR_API_KEY: "enterprise-key",
      }).pipe(Effect.provideService(CursorSdkCatalog.CursorSdkCatalog, catalog));

      expect(provider).toMatchObject(expected);
    }),
  );

  it.effect("does not report a single slow catalog read as a provider error", () =>
    Effect.gen(function* () {
      let reads = 0;
      const fiber = yield* checkCursorProviderStatus(baseCursorSettings, {
        CURSOR_API_KEY: "test-cursor-key",
      }).pipe(
        Effect.provide(
          CursorSdkCatalog.layerTest(() => {
            reads += 1;
            return reads === 1
              ? Effect.never
              : Effect.succeed({
                  user: {
                    apiKeyName: "test-key",
                    userEmail: "cursor@example.com",
                    createdAt: "2026-01-01T00:00:00.000Z",
                  },
                  models: [sdkParameterizedModel],
                });
          }),
        ),
        Effect.forkChild({ startImmediately: true }),
      );
      yield* TestClock.adjust("1 minute");
      const provider = yield* Fiber.join(fiber);

      expect(provider.status).not.toBe("error");
    }),
  );

  it.effect("requires a Cursor API key without probing any external Cursor binary", () =>
    Effect.gen(function* () {
      const provider = yield* checkCursorProviderStatus(baseCursorSettings).pipe(
        Effect.provide(
          CursorSdkCatalog.layerTest(() =>
            Effect.die("SDK catalog must not be used without CURSOR_API_KEY"),
          ),
        ),
      );

      expect(provider).toMatchObject({
        installed: true,
        status: "error",
        auth: { status: "unauthenticated" },
        message: "Sign in with Grok Build or add CURSOR_API_KEY in provider settings.",
      });
    }),
  );
});

it.effect("Cursor Cloud reports its sign-in as one cloud account, and none it could not read", () =>
  Effect.gen(function* () {
    const check = (user: CursorSdkCatalog.CursorSdkCatalogSnapshot["user"]) =>
      checkCursorCloudStatus({
        settings: { ...decodeCursorCloudSettings({}), enabled: true },
        apiKey: "key",
        credential: "api-key",
        environment: {},
        readCatalog: () => Effect.succeed({ user, models: [sdkParameterizedModel] }),
      });
    const user = { apiKeyName: "key", createdAt: "2026-01-01T00:00:00.000Z" };
    // Two servers must agree on the id however each account was typed.
    expect((yield* check({ ...user, userEmail: "Me@Example.com" })).cloudAccounts).toEqual([
      { id: "me@example.com", label: "Me@Example.com" },
    ]);
    const unnamed = yield* check(undefined);
    expect(unnamed).not.toHaveProperty("cloudAccounts");

    // Cursor refused the account lookup but listed models.
    const remember = makeCursorCloudAccountMemory();
    const named = yield* check({ ...user, userEmail: "me@example.com" });
    remember("key", named);
    expect(remember("key", unnamed).cloudAccounts).toEqual(named.cloudAccounts);
    // A failed check says no more about whose key it is.
    const failed = { ...unnamed, status: "error", auth: { status: "unknown" } } as const;
    expect(remember("key", failed).cloudAccounts).toEqual(named.cloudAccounts);
    // Signed out, the account is still the last one known. Under another key it is not.
    expect(remember(undefined, failed)).not.toHaveProperty("cloudAccounts");
    expect(remember("other-key", failed).cloudAccounts).toEqual([]);
    expect(remember("other-key", unnamed).cloudAccounts).toEqual([]);
    // A restarted server holds the account from before, and a first check cannot tell whose key
    // it runs under, so it leaves that alone.
    const restarted = makeCursorCloudAccountMemory();
    expect(restarted("key", failed)).not.toHaveProperty("cloudAccounts");
    expect(restarted("key", failed)).not.toHaveProperty("cloudAccounts");
    expect(restarted("other-key", failed).cloudAccounts).toEqual([]);
  }),
);
