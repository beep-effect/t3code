import { appAtomRegistry } from "~/rpc/atomRegistry";
import { accountEmail, quotaStale } from "@t3tools/client-runtime/providerQuota";
import { refreshAccountLimits } from "@t3tools/client-runtime/state/usage";
import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerProviderUsageWindow } from "@t3tools/contracts/providerUsageLimits";
import type { ServerProvider } from "@t3tools/contracts/server";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT, useMessages, part, plural } from "gt-react";
import { useEffect, useEffectEvent, useState } from "react";
import { useBroadcastModeEnabled } from "~/hooks/useBroadcastMode";
import { usePrimarySettings } from "~/hooks/useSettings";
import { serverEnvironment } from "~/state/server";
import { useEnvironmentScope } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";
import { formatUpcomingTimestamp } from "~/timestampFormat";
import { InlineButton } from "../ui/button";
import { readUsagePagePreferences, saveUsagePagePreferences } from "../usage/usagePagePreferences";

export function usePickerEmail(provider: ServerProvider | undefined) {
  const broadcasting = useBroadcastModeEnabled();
  const email = accountEmail(provider);
  return broadcasting && email ? "••••••" : email;
}

export function ModelPickerQuotaDetails({
  provider,
  windows,
  now,
}: {
  provider: ServerProvider;
  windows: readonly ServerProviderUsageWindow[];
  now: number;
}) {
  const gt = useGT();
  const m = useMessages();
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const credits = provider.usageLimits?.needsUsageAccess
    ? undefined
    : provider.usageLimits?.resetCredits;
  return (
    <div className="space-y-1 text-xs">
      {windows.length === 0 ? <T>Usage unknown</T> : null}
      {windows.map((window) => {
        const remaining = 100 - window.usedPercent;
        const percent = remaining > 0 && remaining < 1 ? "<1" : String(Math.round(remaining));
        const time =
          window.resetsAt &&
          formatUpcomingTimestamp(window.resetsAt, timestampFormat, now, undefined, m);
        return (
          <div key={window.id}>
            <div>{gt`${{ label: window.label }} · ${{ percent }}% left`}</div>
            {time ? <div>{gt`Resets automatically ${{ time }}`}</div> : null}
          </div>
        );
      })}
      {credits?.options?.length ? (
        credits.options.map(({ creditId, label, availableCount }) => (
          <div key={creditId}>{gt`${{ label }} · ${{ count: availableCount }} banked`}</div>
        ))
      ) : credits ? (
        <div>{gt`${plural(
          { count: credits.availableCount },
          {
            one: part`${{ count: credits.availableCount }} reset credit banked`,
            other: part`${{ count: credits.availableCount }} reset credits banked`,
          },
        )}`}</div>
      ) : null}
    </div>
  );
}

export function ModelPickerQuotaActions({
  preparing,
  environmentId,
  entries,
  onRequestClose,
}: {
  /** Mounted ahead of opening, which must not ask providers for their limits. */
  preparing: boolean;
  environmentId: EnvironmentId;
  entries: readonly { snapshot: ServerProvider }[];
  onRequestClose: (() => void) | undefined;
}) {
  const navigate = useNavigate();
  const canRefresh = useEnvironmentScope(environmentId, AuthOrchestrationReadScope);
  const refreshProviders = useAtomCommand(serverEnvironment.refreshProviders, {
    reportFailure: false,
  });
  const [refreshing, setRefreshing] = useState(false);
  const refresh = (automatic: boolean) =>
    refreshAccountLimits(
      appAtomRegistry,
      environmentId,
      () => refreshProviders({ environmentId, input: { limitsOnly: true, fresh: !automatic } }),
      automatic,
    );
  const refreshStale = useEffectEvent(() => {
    const now = Date.now();
    if (entries.some(({ snapshot }) => snapshot.enabled && quotaStale(snapshot, now)))
      void refresh(true);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- refresh the environment once when the picker opens or read access arrives
  useEffect(() => {
    if (canRefresh && !preparing) refreshStale();
  }, [canRefresh, preparing]);
  return (
    <div className="flex shrink-0 items-center justify-between gap-2 border-t border-border/70 px-3 py-1.5 text-xs">
      <InlineButton
        onClick={() => {
          saveUsagePagePreferences({ ...readUsagePagePreferences(), metric: "limits" });
          onRequestClose?.();
          void navigate({ to: "/usage" });
        }}
      >
        <T>Usage → Limits</T>
      </InlineButton>
      {canRefresh ? (
        <InlineButton
          disabled={refreshing}
          onClick={() => {
            setRefreshing(true);
            void refresh(false).finally(() => setRefreshing(false));
          }}
        >
          {refreshing ? <T>Refreshing…</T> : <T>Refresh limits</T>}
        </InlineButton>
      ) : null}
    </div>
  );
}
