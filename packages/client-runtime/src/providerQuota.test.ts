import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProviderUsageWindow } from "@t3tools/contracts/providerUsageLimits";
import type { ServerProvider } from "@t3tools/contracts/server";
import { describe, expect, it } from "vite-plus/test";
import { accountOut, blockedSelection, modelQuota, quotaStale } from "./providerQuota.ts";

const checkedAt = "2026-12-21T12:00:00.000Z";
const now = Date.parse(checkedAt);
const weekly = { id: "seven_day", kind: "weekly", label: "Weekly", usedPercent: 80 } as const;
const fable = { ...weekly, id: "seven_day_fable", label: "Fable", usedPercent: 100 };
const opus = { ...weekly, id: "seven_day_opus", label: "Opus", usedPercent: 60 };
function account(windows: readonly ServerProviderUsageWindow[], id = "claude"): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(id),
    driver: ProviderDriverKind.make("claudeAgent"),
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt,
    models: [],
    slashCommands: [],
    skills: [],
    usageLimits: { checkedAt, windows },
  };
}

describe("new thread subscription limits", () => {
  it("keeps scoped limits independent while enforcing the tightest shared window and exact instance", () => {
    const provider = account([weekly, opus, fable]);
    const other = account([weekly], "second");
    const models = ["claude-opus-5-5", "claude-fable-5-2"];
    expect(modelQuota(provider, "claude-opus-5-5", now).remaining).toBe(20);
    expect(modelQuota(provider, "claude-fable-5-2", now).out).toBe(true);
    expect(accountOut(provider, models, now)).toBe(false);
    expect(accountOut(account([{ ...weekly, usedPercent: 100 }]), models, now)).toBe(true);
    expect(accountOut(account([fable, { ...opus, usedPercent: 100 }]), models, now)).toBe(true);
    const pick = { instanceId: other.instanceId, model: "claude-fable-5-2" };
    expect(blockedSelection([provider, other], [pick], now)).toBeNull();
    expect(
      blockedSelection([provider, other], [pick, { ...pick, instanceId: provider.instanceId }], now)
        ?.window,
    ).toBe(fable);
  });

  it("expires each blocking window independently, even after partial updates and failed probes", () => {
    const provider = account([
      fable,
      { ...opus, usedPercent: 100, resetsAt: "2026-12-21T12:01:00.000Z" },
    ]);
    expect(modelQuota(provider, "opus", now + 60000).out).toBe(false);
    expect(modelQuota(provider, "fable", now + 299999).out).toBe(true);
    expect(modelQuota(provider, "fable", now + 300000).remaining).toBeNull();
    const sparse = account([{ ...fable, checkedAt: "2026-12-21T11:55:00.000Z" }, weekly]);
    expect(quotaStale(sparse, now)).toBe(true);
    expect(modelQuota(sparse, "fable", now).remaining).toBe(20);
    expect(
      modelQuota(
        {
          ...provider,
          usageLimits: { checkedAt, windows: [fable], unavailable: { reason: "probeFailed" } },
        },
        "fable",
        now,
      ).remaining,
    ).toBeNull();
    expect(modelQuota(account([{ ...fable, usedPercent: 99.9 }]), "fable", now).out).toBe(false);
  });
});
