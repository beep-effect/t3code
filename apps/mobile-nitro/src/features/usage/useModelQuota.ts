import { useDeadlinePassed } from "../../state/threadList.ts";
import { useAtomValue } from "@effect/atom-react";
import {
  compactQuotaLabels,
  quotaDeadlines,
  quotaStale,
} from "@t3tools/client-runtime/providerQuota";
import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { limitsRefreshFailedAtom } from "@t3tools/client-runtime/state/usage";
import { useEffect, useState } from "react";
import { useMessages } from "../../i18n/messages.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import {
  serverEnvironment,
  readEnvironmentScope,
  useEnvironmentScope,
} from "../../state/server.ts";
import { refreshEnvironmentLimits } from "./usageLimitsRefresh.ts";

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
