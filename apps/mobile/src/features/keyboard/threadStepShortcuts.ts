import {
  buildBoringProjectFolderScopes,
  type HomeProjectScope,
} from "@t3tools/client-runtime/state/home-project-scopes";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  resolveAdjacentProjectThread,
  resolveAdjacentThreadId,
} from "@t3tools/client-runtime/state/thread-list";
import { effectiveSnoozed } from "@t3tools/client-runtime/state/thread-settled";
import { getThreadSortTimestamp } from "@t3tools/client-runtime/state/thread-sort";
import {
  isListedThreadLineage,
  isProviderNativeSubagentThread,
} from "@t3tools/contracts/orchestrationV2";

import { rootNavigationRef } from "../../lib/rootNavigation";
import { scopedProjectKey, scopedThreadKey } from "../../lib/scopedEntities";
import { appAtomRegistry } from "../../state/atom-registry";
import { environmentThreadShells } from "../../state/threads";
import type { ThreadListRowItem } from "../threads/threadList";
import { THREAD_STEP_COMMANDS, useHardwareKeyboardCommand } from "./hardwareKeyboardCommands";

type ThreadShortcutListItem = ThreadListRowItem | { readonly type: "list-show-more" };

function openThreadKey(): string | null {
  const routes = rootNavigationRef.getRootState()?.routes ?? [];
  for (const { params } of [...routes].reverse()) {
    const { environmentId, threadId } = (params ?? {}) as Partial<
      ReactNavigation.RootParamList["Thread"]
    >;
    if (environmentId && threadId) return `${environmentId}:${threadId}`;
  }
  return null;
}

const threadKeyOf = (thread: EnvironmentThreadShell) =>
  scopedThreadKey(thread.environmentId, thread.id);

/** The thread that a "previous" or "next" shortcut opens, or null when there is no other. */
export function threadStepTarget(
  command: (typeof THREAD_STEP_COMMANDS)[number],
  list: {
    readonly items: ReadonlyArray<ThreadShortcutListItem>;
    readonly projectScopes: ReadonlyArray<HomeProjectScope>;
    readonly threads: ReadonlyArray<EnvironmentThreadShell>;
    readonly filterScope: HomeProjectScope | null;
  },
  // A list covered by a thread keeps its old rows, so their state comes from the live threads.
  live: ReadonlyArray<EnvironmentThreadShell>,
  currentKey: string | null,
  now: string,
): EnvironmentThreadShell | null {
  const direction = command.endsWith(".previous") ? "previous" : "next";
  const open = live.filter((thread) => thread.archivedAt === null);
  if (command === "thread.previous" || command === "thread.next") {
    const byKey = new Map(open.map((thread) => [threadKeyOf(thread), thread] as const));
    const threadIds = list.items.flatMap((item) => {
      if (item.type !== "list-thread") return [];
      const key = threadKeyOf(item.item.thread);
      return byKey.has(key) ? [key] : [];
    });
    const key = resolveAdjacentThreadId({ threadIds, currentThreadId: currentKey, direction });
    return key === null ? null : (byKey.get(key) ?? null);
  }

  const scopes = buildBoringProjectFolderScopes(list);
  const scopeKeyByProject = new Map(
    scopes.flatMap((scope) =>
      scope.projectRefs.map(
        (ref) => [scopedProjectKey(ref.environmentId, ref.projectId), scope.key] as const,
      ),
    ),
  );
  const latest = new Map<string, EnvironmentThreadShell>();
  let currentProjectKey: string | null = null;
  for (const thread of open) {
    const scopeKey = scopeKeyByProject.get(
      scopedProjectKey(thread.environmentId, thread.projectId),
    );
    if (scopeKey === undefined) continue;
    if (threadKeyOf(thread) === currentKey) currentProjectKey = scopeKey;
    if (
      !isListedThreadLineage(thread.lineage) ||
      isProviderNativeSubagentThread(thread.source) ||
      thread.settledOverride === "settled" ||
      effectiveSnoozed(thread, { now })
    )
      continue;
    const best = latest.get(scopeKey);
    if (
      best === undefined ||
      getThreadSortTimestamp(thread, "updated_at") > getThreadSortTimestamp(best, "updated_at")
    )
      latest.set(scopeKey, thread);
  }
  return resolveAdjacentProjectThread({
    projectKeys: scopes.map((scope) => scope.key),
    currentProjectKey,
    direction,
    latestThread: (key) => latest.get(key) ?? null,
  });
}

/** Opens the previous or next thread of the displayed list, or the newest one of a neighbouring project. */
export function useThreadStepShortcuts(
  list: Parameters<typeof threadStepTarget>[1],
  onSelectThread: (thread: EnvironmentThreadShell) => void,
): void {
  useHardwareKeyboardCommand(THREAD_STEP_COMMANDS, (command) => {
    const step = THREAD_STEP_COMMANDS.find((candidate) => candidate === command);
    if (step === undefined) return false;
    const target = threadStepTarget(
      step,
      list,
      appAtomRegistry.get(environmentThreadShells.threadShellsAtom),
      openThreadKey(),
      new Date().toISOString(),
    );
    if (target !== null) onSelectThread(target);
    return true;
  });
}
