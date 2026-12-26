import type { HomeProjectScope } from "@t3tools/client-runtime/state/home-project-scopes";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  resolveAdjacentProjectThread,
  resolveAdjacentThreadId,
  type ThreadTraversalDirection,
} from "@t3tools/client-runtime/state/thread-list";
import { threadSelectionKey } from "@t3tools/client-runtime/state/thread-selection";
import { effectiveSnoozed } from "@t3tools/client-runtime/state/thread-settled";
import { resolveThreadActivityTimestamp } from "@t3tools/client-runtime/state/thread-sort";
import * as Arr from "effect/Array";
import * as HashMap from "effect/HashMap";
import * as Option from "effect/Option";

type Thread = EnvironmentThreadShell;

/** What Chats last showed. It stays put while a thread covers the list on a phone. */
export interface DisplayedThreadOrder {
  readonly threads: ReadonlyArray<Thread>;
  readonly projects: ReadonlyArray<Pick<HomeProjectScope, "key" | "projectRefs">>;
}

let displayed: DisplayedThreadOrder | null = null;

export function publishDisplayedThreadOrder(order: DisplayedThreadOrder): void {
  displayed = order;
}

export function readDisplayedThreadOrder(): DisplayedThreadOrder | null {
  return displayed;
}

interface TraversalInput {
  readonly order: DisplayedThreadOrder | null;
  readonly live: ReadonlyArray<Thread>;
  readonly currentKey: string | null;
  readonly direction: ThreadTraversalDirection;
  readonly now: string;
}

const projectKey = (ref: Pick<Thread, "environmentId" | "projectId">) =>
  `${ref.environmentId}:${ref.projectId}`;

const activityMs = (thread: Thread) =>
  Date.parse(resolveThreadActivityTimestamp(thread) ?? "") || 0;

const isOpen = (thread: Thread, now: string) =>
  thread.archivedAt === null &&
  thread.settledOverride !== "settled" &&
  !effectiveSnoozed(thread, { now });

const openByActivity = (input: TraversalInput) =>
  input.live
    .filter((thread) => isOpen(thread, input.now))
    .sort((left, right) => activityMs(right) - activityMs(left));

export function adjacentThread(input: TraversalInput): Thread | null {
  const { currentKey, direction, live, now, order } = input;
  const liveByKey = HashMap.fromIterable(
    live.map((thread) => [threadSelectionKey(thread), thread] as const),
  );
  const listed =
    order === null
      ? openByActivity(input)
      : order.threads.flatMap((shown) => {
          const key = threadSelectionKey(shown);
          const thread = Option.getOrNull(HashMap.get(liveByKey, key));
          if (thread === null || thread.archivedAt !== null) return [];
          // A thread settled or snoozed since the list was on screen has left its place there.
          const parkedSince = isOpen(shown, now) && !isOpen(thread, now);
          return parkedSince && key !== currentKey ? [] : [thread];
        });
  const nextKey = resolveAdjacentThreadId({
    threadIds: listed.map(threadSelectionKey),
    currentThreadId: currentKey,
    direction,
  });
  return nextKey === null ? null : Option.getOrNull(HashMap.get(liveByKey, nextKey));
}

export function adjacentProjectThread(input: TraversalInput): Thread | null {
  const { currentKey, direction, live, order } = input;
  const open = openByActivity(input);
  const projects =
    order?.projects.map((scope) => ({
      key: scope.key,
      members: scope.projectRefs.map(projectKey),
    })) ?? Arr.dedupe(open.map(projectKey)).map((key) => ({ key, members: [key] }));
  const current = live.find((thread) => threadSelectionKey(thread) === currentKey);
  const currentProject =
    current && projects.find(({ members }) => members.includes(projectKey(current)));
  return resolveAdjacentProjectThread({
    projectKeys: projects.map(({ key }) => key),
    currentProjectKey: currentProject?.key ?? null,
    direction,
    latestThread: (key) => {
      const members = projects.find((project) => project.key === key)?.members ?? [];
      return open.find((thread) => members.includes(projectKey(thread))) ?? null;
    },
  });
}
