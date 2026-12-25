import { useDeadlinePassed } from "../../lib/clock";
import { useAtomValue } from "@effect/atom-react";
import {
  compactQuotaLabels,
  blockedSelection,
  quotaDeadlines,
  quotaStale,
} from "@t3tools/client-runtime/providerQuota";
import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { limitsRefreshFailedAtom } from "@t3tools/client-runtime/state/usage";
import { useMessages } from "gt-react-native";
import { useEffect, useState } from "react";

import { appAtomRegistry } from "../../state/atom-registry";
import { serverEnvironment } from "../../state/server";
import { readEnvironmentScope, useEnvironmentScope } from "../../state/session";
import { refreshEnvironmentLimits } from "./usageLimitsRefresh";

export function selectionOut(environmentId: EnvironmentId, selection: ModelSelection) {
  const config = appAtomRegistry.get(serverEnvironment.configValueAtom(environmentId));
  if (
    !config ||
    !readEnvironmentScope(environmentId, AuthOrchestrationReadScope) ||
    appAtomRegistry.get(limitsRefreshFailedAtom(environmentId))
  )
    return false;
  return blockedSelection(config.providers, [selection], Date.now()) !== null;
}

export function useModelQuota(environmentId: EnvironmentId | null, opening?: object) {
  const m = useMessages();
  const allowed = useEnvironmentScope(environmentId, AuthOrchestrationReadScope);
  const failed = useAtomValue(limitsRefreshFailedAtom(environmentId));
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const providers = config?.providers ?? [];
  const [now, setNow] = useState(Date.now);
  const deadlines = allowed && !failed ? providers.flatMap(quotaDeadlines) : [];
  const next = Math.min(...deadlines.filter((t) => t > now));
  if (useDeadlinePassed(next)) setNow(() => Math.max(next, Date.now()));
  const refresh = () => {
    if (environmentId && readEnvironmentScope(environmentId, AuthOrchestrationReadScope))
      void refreshEnvironmentLimits(appAtomRegistry, environmentId);
  };
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- refresh stale server readings when the native picker opens
  useEffect(() => {
    if (!opening || !environmentId || !allowed) return;
    const snapshot = appAtomRegistry.get(serverEnvironment.configValueAtom(environmentId));
    if (
      appAtomRegistry.get(limitsRefreshFailedAtom(environmentId)) ||
      snapshot?.providers.some((p) => quotaStale(p, Date.now()))
    ) {
      void refreshEnvironmentLimits(appAtomRegistry, environmentId, { automatic: true });
    }
  }, [opening, environmentId, allowed]);
  return {
    ...compactQuotaLabels(providers, allowed && !failed, now, m),
    refresh: allowed ? refresh : null,
  };
}
