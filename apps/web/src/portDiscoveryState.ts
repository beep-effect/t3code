import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  groupLocalServers,
  type LocalServerGroups,
} from "@t3tools/client-runtime/state/local-servers";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  CONFIGURED_LOCAL_SERVER_URLS_MAX_ITEMS,
  PREVIEW_URL_MAX_LENGTH,
} from "@t3tools/contracts/preview";
import { isLoopbackHost } from "@t3tools/shared/preview";
import { useShallow } from "zustand/react/shallow";

import { useBrowserHistoryStore } from "./browserHistoryStore";
import { previewEnvironment } from "./state/preview";
import { useEnvironmentQuery } from "./state/query";

const EMPTY_GROUPS: LocalServerGroups = {
  own: [],
  configured: [],
  otherThreads: [],
  leftRunning: [],
};

export function boundConfiguredLocalServerUrls(
  urls: ReadonlyArray<string> | undefined,
): ReadonlyArray<string> {
  const bounded: string[] = [];
  const seen = new Set<string>();
  for (const raw of urls ?? []) {
    if (raw.length === 0 || raw.length > PREVIEW_URL_MAX_LENGTH || raw.trim().length !== raw.length)
      continue;
    try {
      const url = new URL(raw);
      if (url.protocol !== "http:" && url.protocol !== "https:") continue;
      if (!isLoopbackHost(url.hostname) || url.href.length > PREVIEW_URL_MAX_LENGTH) continue;
      const resourceUrl = new URL(url.href);
      resourceUrl.hash = "";
      if (seen.has(resourceUrl.href)) continue;
      seen.add(resourceUrl.href);
      bounded.push(url.href);
      if (bounded.length >= CONFIGURED_LOCAL_SERVER_URLS_MAX_ITEMS) break;
    } catch {}
  }
  return bounded;
}

/** The environment's local servers as started apps, grouped as `threadId` sees them. */
export function useLocalServerGroups(input: {
  readonly environmentId: EnvironmentId | null;
  readonly threadId: ThreadId | null;
  readonly configuredUrls?: ReadonlyArray<string> | undefined;
}): LocalServerGroups {
  const { environmentId, threadId } = input;
  const configuredUrls = boundConfiguredLocalServerUrls(input.configuredUrls);
  const list = useEnvironmentQuery(
    environmentId === null
      ? null
      : previewEnvironment.discoveredServers({
          environmentId,
          input: configuredUrls.length ? { configuredUrls } : {},
        }),
  ).data;
  const { byProjectKey, projectKeyByThreadKey } = useBrowserHistoryStore(
    useShallow((state) => ({
      byProjectKey: state.byProjectKey,
      projectKeyByThreadKey: state.projectKeyByThreadKey,
    })),
  );
  if (environmentId === null || list === null) return EMPTY_GROUPS;
  return groupLocalServers({
    list,
    threadId,
    visitedPages: (ownerThreadId) => {
      const visitingThreadId = ownerThreadId ?? threadId;
      if (visitingThreadId === null) return undefined;
      const projectKey =
        projectKeyByThreadKey[scopedThreadKey(scopeThreadRef(environmentId, visitingThreadId))];
      return projectKey === undefined ? undefined : byProjectKey[projectKey];
    },
  });
}
