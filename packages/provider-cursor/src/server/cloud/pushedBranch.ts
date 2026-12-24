import { normalizeGitRemoteUrl } from "@t3tools/shared/git";

import type { CursorCloudRun } from "./model.ts";
import type { CursorCloudRunView } from "./projection.ts";

const PUSHED_BRANCH = /^\s*(?:\* \[new branch\]|\+?\s*[0-9a-f]+\.{2,3}[0-9a-f]+)\s+\S+\s+-> (\S+)/;
const REMOTE = /^(To|From) (\S+)$/;

// Cursor leaves out the scheme.
const repositoryKey = (url: string) =>
  normalizeGitRemoteUrl(url.includes("://") ? url : `https://${url}`);

/**
 * The last branch a run pushed to its repository. Cursor documents `branch` on the run but leaves it
 * out in practice (December 2026), so this falls back to what git reported in the agent's shell.
 */
export function pushedBranch(run: CursorCloudRun, view: CursorCloudRunView): string | null {
  const named = run.branches.findLast((entry) => entry.branch !== null)?.branch;
  if (named) return named;
  const repositories = run.branches.map((entry) => repositoryKey(entry.repositoryUrl));
  let pushed: string | null = null;
  for (const { content } of view.rows) {
    if (content.type !== "command_execution" || !/\bpush\b/.test(content.input)) continue;
    // Agents often keep only the last lines, without the one that names the remote.
    let toRepository = true;
    for (const line of (content.output ?? "").split(/\r?\n/)) {
      const [, direction, url = ""] = REMOTE.exec(line) ?? [];
      if (direction) {
        toRepository = direction === "To" && repositories.includes(normalizeGitRemoteUrl(url));
      }
      const branch = PUSHED_BRANCH.exec(line)?.[1];
      if (branch && toRepository) pushed = branch;
    }
  }
  return pushed;
}
