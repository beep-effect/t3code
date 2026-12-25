import { msg, type M } from "gt-i18n";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ServerProviderUsageWindow } from "@t3tools/contracts/providerUsageLimits";
import type { ServerProvider } from "@t3tools/contracts/server";
import { planUsageWindows, windowLimitsModel } from "@t3tools/shared/usageLimits";

const freshnessMs = 5 * 60_000;

export function accountEmail(provider: ServerProvider | undefined) {
  return provider?.auth.status === "authenticated"
    ? provider.auth.email?.trim() || undefined
    : undefined;
}

function readingDeadline(provider: ServerProvider | undefined) {
  const limits = provider?.usageLimits;
  if (!limits || limits.unavailable || limits.needsUsageAccess) return 0;
  return Date.parse(limits.checkedAt) + freshnessMs;
}

function windowDeadline(window: ServerProviderUsageWindow, deadline: number) {
  const checked = window.checkedAt ? Date.parse(window.checkedAt) + freshnessMs : deadline;
  return Math.min(deadline, checked, window.resetsAt ? Date.parse(window.resetsAt) : Infinity);
}

export function quotaDeadlines(provider: ServerProvider) {
  const deadline = readingDeadline(provider);
  return (provider.usageLimits?.windows ?? []).map((w) => windowDeadline(w, deadline));
}

export function quotaStale(provider: ServerProvider, now: number) {
  if (
    !provider.enabled ||
    provider.usageLimits?.needsUsageAccess ||
    provider.usageLimits?.unavailable?.reason === "unsupported"
  )
    return false;
  return !(readingDeadline(provider) > now) || quotaDeadlines(provider).some((t) => t <= now);
}

function applicableWindows(provider: ServerProvider, model: string, now: number) {
  const windows = planUsageWindows(provider.driver, provider.usageLimits?.windows ?? []);
  const slug = provider.models.find((entry) => entry.aliases?.includes(model))?.slug ?? model;
  const rolling = windows.some((w) => w.id === "five_hour" || w.id === "seven_day");
  const active = windows.filter((w) => {
    if (!(windowDeadline(w, readingDeadline(provider)) > now)) return false;
    if (w.modelIds && !w.modelIds.includes(slug) && !w.modelIds.includes(model)) return false;
    if (w.providerIds && !w.providerIds.includes(slug.split("/")[0] ?? "")) return false;
    switch (provider.driver) {
      case "claudeAgent":
        return !(rolling && w.id === "monthly_spend") && windowLimitsModel(w, slug);
      case "antigravity":
        if (w.id.startsWith("gemini-")) return slug.startsWith("gemini-");
        if (w.id.startsWith("3p-")) return /^(claude|gpt)-/.test(slug);
        return true;
      case "opencode":
        return !w.id.startsWith("go_") || slug.startsWith("opencode-go/");
      default:
        return true;
    }
  });
  if (provider.driver !== "cursor") return active;
  const api = active.find((w) => w.id === "apiPercentUsed");
  const auto = active.find((w) => w.id === "autoPercentUsed");
  // Cursor Auto can draw on the API pool after its own allowance is spent.
  const pool =
    /^(auto|default|grok|composer)/.test(slug) && auto && auto.usedPercent < 100 ? auto : api;
  return active.filter((w) => w === pool || (w.id === "totalPercentUsed" && !(api && auto)));
}

export function modelQuota(provider: ServerProvider | undefined, model: string, now: number) {
  const deadline = readingDeadline(provider);
  const windows: readonly ServerProviderUsageWindow[] =
    provider && deadline > now ? applicableWindows(provider, model, now) : [];
  let expiresAt = deadline > now ? deadline : null;
  let remaining: number | null = null;
  for (const window of windows) {
    if (expiresAt !== null) expiresAt = windowDeadline(window, expiresAt);
    remaining = Math.min(remaining ?? 100, Math.ceil(100 - window.usedPercent));
  }
  return { remaining, out: remaining === 0, expiresAt, windows };
}

export function accountOut(provider: ServerProvider, models: readonly string[], now: number) {
  return models.length > 0 && models.every((model) => modelQuota(provider, model, now).out);
}

export function blockedSelection(
  providers: readonly ServerProvider[],
  selections: readonly Pick<ModelSelection, "instanceId" | "model">[],
  now: number,
) {
  for (const { instanceId, model } of selections) {
    const provider = providers.find((p) => p.instanceId === instanceId);
    if (!provider) continue;
    const window = modelQuota(provider, model, now)
      .windows.filter((w) => w.usedPercent >= 100)
      .sort((a, b) => (b.resetsAt ?? "").localeCompare(a.resetsAt ?? ""))[0];
    if (window) return { provider, model, window };
  }
  return null;
}

export function compactQuotaLabels(
  providers: readonly ServerProvider[],
  confirmedUsage: boolean,
  now: number,
  m: M,
) {
  const providerFor = (key: string) => providers.find((p) => p.instanceId === key);
  const confirmed = (provider: ServerProvider | undefined) =>
    confirmedUsage ? provider : undefined;
  const out = (key: string, models: readonly string[]) => {
    const provider = confirmed(providerFor(key));
    return provider && accountOut(provider, models, now) ? m(msg("Out")) : "";
  };
  const row = (selection: ModelSelection, name: string, showAccount: boolean) => {
    const provider = providerFor(selection.instanceId);
    const quota = modelQuota(confirmed(provider), selection.model, now);
    const identity =
      showAccount &&
      provider &&
      providers.some((p) => p.driver === provider.driver && p.instanceId !== provider.instanceId)
        ? (accountEmail(provider) ?? name)
        : undefined;
    const label = quota.out
      ? m(msg("Out"))
      : quota.remaining === null
        ? m(msg("Unknown"))
        : m(msg`${{ percent: quota.remaining }}% left`);
    return { out: quota.out, label: identity ? `(${identity}) · ${label}` : label };
  };
  const details = (key: string) => {
    const provider = providerFor(key);
    const reading = confirmed(provider);
    const limits =
      reading?.usageLimits?.needsUsageAccess || reading?.usageLimits?.unavailable
        ? undefined
        : reading?.usageLimits;
    const expiry = reading ? quotaDeadlines(reading) : [];
    const windows = limits?.windows.filter((_, i) => (expiry[i] ?? 0) > now) ?? [];
    const credits = limits?.resetCredits;
    return [
      accountEmail(provider),
      provider?.unavailableReason,
      provider?.usageLimits?.unavailable?.message && confirmedUsage
        ? provider.usageLimits.unavailable.message
        : undefined,
      ...windows.map((w) => {
        const reset = w.resetsAt
          ? m(
              msg`Resets automatically ${{ time: new Intl.DateTimeFormat(undefined, { dateStyle: "short", timeStyle: "short" }).format(Date.parse(w.resetsAt)) }}`,
            )
          : null;
        return [w.label, m(msg`${{ percent: Math.ceil(100 - w.usedPercent) }}% left`), reset]
          .filter(Boolean)
          .join(" · ");
      }),
      ...(credits?.options?.length
        ? credits.options.map((c) =>
            m(msg`${{ type: c.label }} banked resets: ${{ count: c.availableCount }}`),
          )
        : credits
          ? [m(msg`Banked resets: ${{ count: credits.availableCount }}`)]
          : []),
    ]
      .filter(Boolean)
      .join("\n");
  };
  const warning = (selection: ModelSelection | null) => {
    if (!selection) return null;
    const blocked = confirmedUsage ? blockedSelection(providers, [selection], now) : null;
    if (!blocked) return null;
    const account =
      accountEmail(blocked.provider) ?? blocked.provider.displayName ?? selection.instanceId;
    const limit = blocked.window.label;
    return m(
      msg`${{ model: selection.model }} (${{ account }}) is out of ${{ limit }}. Choose another model or wait for a reset.`,
    );
  };
  return { row, out, details, warning };
}
