import {
  getPromptControlledTraits,
  getTraitSelectChange,
} from "@t3tools/client-runtime/model-traits";
import type { ManagedPolicySummary } from "@t3tools/contracts/managedPolicy";
import type { ProviderOptionDescriptor } from "@t3tools/contracts/model";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { describe, expect, it } from "vite-plus/test";

import {
  applyProviderOptionSelection,
  resolveProviderOptionDescriptors,
  withImplicitFastModeSelection,
} from "../../lib/providerOptions";
import { handedBackRuntimeMode } from "../../state/thread-outbox-model";
import {
  RUNTIME_MODE_CHOICES,
  resolveNewThreadRuntimeMode,
  resolveThreadRuntimeMode,
  compatibleRuntimeModeForChoices,
  runtimeModeChoicesForSupportedModes,
  withManagedRuntimeModeLimits,
} from "./thread-settings-options";

const policy = (organization: string, maxRuntimeMode?: RuntimeMode): ManagedPolicySummary => ({
  organization,
  lockedSettings: [],
  ...(maxRuntimeMode === undefined ? {} : { limits: { maxRuntimeMode } }),
});

describe("managed runtime mode limits", () => {
  it("disables modes above the strictest target's ceiling with that target's reason", () => {
    const choices = withManagedRuntimeModeLimits(RUNTIME_MODE_CHOICES, [
      policy("Wide Corp", "auto"),
      undefined,
      policy("Narrow Corp", "auto-accept-edits"),
    ]);

    expect(choices.map((choice) => [choice.mode, choice.disabledReason])).toEqual([
      ["approval-required", undefined],
      ["auto-accept-edits", undefined],
      ["auto", "Narrow Corp limits threads to Auto-accept edits."],
      ["full-access", "Wide Corp limits threads to Auto."],
    ]);
  });

  it("drops a new thread's draft mode above the ceiling for the default", () => {
    const capped = policy("Corp", "auto");
    expect(resolveNewThreadRuntimeMode("full-access", "auto", capped)).toBe("auto");
    expect(resolveNewThreadRuntimeMode("approval-required", "auto", capped)).toBe(
      "approval-required",
    );
    expect(resolveNewThreadRuntimeMode(undefined, "auto", capped)).toBe("auto");
    expect(resolveNewThreadRuntimeMode("full-access", "auto", undefined)).toBe("full-access");
  });
});

describe("a cloud agent's access mode", () => {
  const cloud = ProviderInstanceId.make("cloud");
  const local = ProviderInstanceId.make("local");
  const withoutAuto = ProviderInstanceId.make("without-auto");
  const next = (
    instanceId: ProviderInstanceId,
    thread: { readonly on: ProviderInstanceId; readonly runtimeMode: RuntimeMode },
  ) =>
    resolveThreadRuntimeMode({
      draftMode: undefined,
      thread: {
        projectId: ProjectId.make("project"),
        runtimeMode: thread.runtimeMode,
        modelSelection: { instanceId: thread.on },
      },
      modelSelection: { instanceId },
      serverConfig: {
        settings: { ...DEFAULT_SERVER_SETTINGS, defaultRuntimeMode: "approval-required" },
        providers: [
          { instanceId: cloud, remoteWorkspace: true, supportedRuntimeModes: ["full-access"] },
          { instanceId: local },
          {
            instanceId: withoutAuto,
            supportedRuntimeModes: ["approval-required", "full-access"],
          },
        ],
      },
    });

  it("does not carry Full access over to a local model", () => {
    expect(next(cloud, { on: local, runtimeMode: "auto" })).toBe("full-access");
    expect(next(local, { on: cloud, runtimeMode: "full-access" })).toBe("approval-required");
    expect(next(local, { on: local, runtimeMode: "auto" })).toBe("auto");
    // The server narrows this turn by itself, and refuses a new mode while another turn runs.
    expect(next(withoutAuto, { on: local, runtimeMode: "auto" })).toBe("auto");
  });

  it("is handed back to a draft only when it was the user's choice", () => {
    const providers = [
      { instanceId: cloud, supportedRuntimeModes: ["full-access"] as const },
      { instanceId: local },
    ];
    const handedBack = (
      instanceId: ProviderInstanceId,
      runtimeMode: RuntimeMode,
      known?: typeof providers,
    ) => handedBackRuntimeMode({ modelSelection: { instanceId, model: "m" }, runtimeMode }, known);

    expect(handedBack(cloud, "full-access", providers)).toEqual({});
    expect(handedBack(local, "full-access", providers)).toEqual({ runtimeMode: "full-access" });
    // Without the environment's config, the provider is unknown.
    expect(handedBack(cloud, "full-access")).toEqual({});
    expect(handedBack(local, "auto")).toEqual({ runtimeMode: "auto" });
  });
});

const effortDescriptor: Extract<ProviderOptionDescriptor, { type: "select" }> = {
  id: "effort",
  label: "Reasoning",
  type: "select",
  options: [
    { id: "low", label: "Low" },
    { id: "medium", label: "Medium", isDefault: true },
    { id: "high", label: "High" },
    { id: "ultrathink", label: "Ultrathink" },
    { id: "ultracode", label: "Ultracode" },
  ],
  currentValue: "high",
  promptInjectedValues: ["ultrathink"],
};

describe("runtime choices when switching models", () => {
  it("keeps supported modes and falls back to supervised when auto is unavailable", () => {
    const choices = runtimeModeChoicesForSupportedModes([
      "approval-required",
      "auto-accept-edits",
      "full-access",
    ]);
    expect(compatibleRuntimeModeForChoices("auto", choices)).toBe("approval-required");
    expect(compatibleRuntimeModeForChoices("full-access", choices)).toBe("full-access");
  });
});

describe("fast mode switch", () => {
  // regression: #29729 Cursor reports Fast on by default, but its picker shows an unset fastMode as off
  it("shows an unset fast mode as off, saves it as off and turns it on when toggled", () => {
    const capabilities = {
      optionDescriptors: [
        { id: "fastMode", label: "Fast", type: "boolean", currentValue: true } as const,
      ],
    };
    const selection = { instanceId: ProviderInstanceId.make("cursor"), model: "composer-2.5" };
    const descriptors = resolveProviderOptionDescriptors({ capabilities, selections: undefined });
    const shown = descriptors.find((descriptor) => descriptor.id === "fastMode")?.currentValue;

    expect({
      shown,
      saved: withImplicitFastModeSelection(selection, [
        { instanceId: selection.instanceId, models: [{ slug: selection.model, capabilities }] },
      ]).options,
      afterToggle: applyProviderOptionSelection(descriptors, { id: "fastMode", value: !shown }),
    }).toEqual({
      shown: false,
      saved: [{ id: "fastMode", value: false }],
      afterToggle: [{ id: "fastMode", value: true }],
    });
  });
});

describe("prompt-controlled reasoning", () => {
  it("removes the prefix when choosing a regular effort and saves Ultracode as an option", () => {
    const descriptors = [effortDescriptor];
    const prompt = "Ultrathink:\nsolve it";
    expect(
      getTraitSelectChange(
        { ...getPromptControlledTraits(descriptors, prompt), descriptors },
        effortDescriptor,
        prompt,
        "ultracode",
      ),
    ).toEqual({ prompt: "solve it", modelOptions: [{ id: "effort", value: "ultracode" }] });
  });
});
