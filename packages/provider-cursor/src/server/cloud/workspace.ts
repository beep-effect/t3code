import { spawnAndCollect } from "@t3tools/provider-core/server/snapshotProbe";
import { cloneUrlForProtocol, withoutRemoteUrlCredentials } from "@t3tools/shared/cloneUrl";
import { parseGitRemoteRepository } from "@t3tools/shared/git";
import { isSshRemoteUrl } from "@t3tools/shared/sourceControl";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as ChildProcess from "effect/process/ChildProcess";

import { CursorCloudError } from "./errors.ts";
import type { CursorCloudStartingPoint } from "./model.ts";

const run = Effect.fnUntraced(
  function* (command: string, args: ReadonlyArray<string>, cwd: string) {
    const result = yield* spawnAndCollect(command, ChildProcess.make(command, args, { cwd }));
    return result.code === 0 ? result.stdout : null;
  },
  Effect.orElseSucceed(() => null),
);

const refuse = (message: string) => new CursorCloudError({ reason: "invalid_request", message });

const lines = (output: string | null) =>
  (output ?? "").split("\n").flatMap((line) => (line.length > 0 ? [line] : []));

// A leading `-` on the user or host would be read by ssh as an option.
const SSH_REMOTE = /^((?:ssh:\/\/)?(?:[^-@/:][^@/:]*@)?)([a-z0-9][a-z0-9._-]*)([:/].*)$/isu;
const SSH_HOST_NAME = /^[a-z0-9][a-z0-9.-]*[a-z][a-z0-9.-]*$/iu;

/** The https address Cursor can clone, or null for a remote on this machine. */
const publicRepositoryUrl = Effect.fnUntraced(function* (remoteUrl: string, cwd: string) {
  let url = withoutRemoteUrlCredentials(remoteUrl);
  if (parseGitRemoteRepository(url) === null) return null;
  const ssh = isSshRemoteUrl(url) ? SSH_REMOTE.exec(url) : null;
  if (ssh) {
    const [, user = "", host = "", path = ""] = ssh;
    // `ssh -G` only prints what the user's ssh config says about a name such as `github.com-work`.
    const hostName = lines(yield* run("ssh", ["-G", host], cwd))
      .find((line) => line.startsWith("hostname "))
      ?.slice("hostname ".length)
      .trim();
    // A dotted name that maps to an unrelated one is a server whose SSH and web addresses differ.
    const isAlias = hostName && (!host.includes(".") || host.includes(hostName));
    if (isAlias && SSH_HOST_NAME.test(hostName)) url = `${user}${hostName}${path}`;
  }
  const https = cloneUrlForProtocol(url, "https");
  return https?.replace(/^http:/, "https:").replace(/(?:\.git)?\/*$/, "") ?? null;
});

/**
 * Finds the repository and commit a new cloud agent starts from. The agent only sees what is on
 * the remote, so a commit that is not there is refused instead of silently starting elsewhere.
 */
export const resolveCursorCloudStartingPoint = Effect.fn("CursorCloud.resolveStartingPoint")(
  function* (input: {
    readonly cwd: string;
    /** The branch chosen for the thread. `null` starts from what is checked out in `cwd`. */
    readonly branch: string | null;
  }) {
    const git = (...args: ReadonlyArray<string>) => run("git", args, input.cwd);

    const remotes: Record<string, string> = {};
    for (const line of lines(yield* git("remote", "-v"))) {
      const [, name, url] = /^([^\t]+)\t(.*) \(fetch\)/.exec(line) ?? [];
      const repositoryUrl = url ? yield* publicRepositoryUrl(url, input.cwd) : null;
      if (name && repositoryUrl) remotes[name] = repositoryUrl;
    }
    const names = Object.keys(remotes);
    if (names.length === 0) {
      return yield* refuse(
        "Cursor Cloud needs a project whose Git remote is on a host such as GitHub.",
      );
    }

    const chosen =
      input.branch ?? (yield* git("symbolic-ref", "--quiet", "--short", "HEAD"))?.trim() ?? null;
    const localRefs = chosen
      ? yield* git(
          "for-each-ref",
          "--format=%(refname)%09%(objectname)%09%(upstream:remotename)",
          `refs/heads/${chosen}`,
        )
      : "";
    // Git succeeds with no output for a branch that is not there.
    if (localRefs === null) {
      return yield* refuse(`T3 Code could not read the branch ${chosen} with Git. Try again.`);
    }
    const local = lines(localRefs).find((line) => line.startsWith(`refs/heads/${chosen}\t`));
    const [, branchTip, upstreamRemote] = local?.split("\t") ?? [];
    // Pickers also offer remote branches, spelled `origin/main`.
    const remoteOfChoice =
      chosen && !branchTip ? names.find((name) => chosen.startsWith(`${name}/`)) : undefined;
    const branch = remoteOfChoice ? chosen!.slice(remoteOfChoice.length + 1) : chosen;

    // `%(push:remotename)` is no help: without these settings it names the tracked remote.
    const pushRemote = (
      (chosen && (yield* git("config", "--get", `branch.${chosen}.pushRemote`))) ||
      (yield* git("config", "--get", "remote.pushDefault"))
    )?.trim();
    // A fork's `main` often tracks the original repository, which the agent cannot push to, so
    // `origin` goes before the tracked remote.
    const preferred = remoteOfChoice
      ? [remoteOfChoice]
      : [pushRemote, "origin", upstreamRemote, ...(names.length === 1 ? names : [])].flatMap(
          (name) => (name && remotes[name] ? [name] : []),
        );
    const remote = preferred[0];
    if (!remote) {
      return yield* refuse(
        "Cursor Cloud could not tell which Git remote to use. Name one of them origin.",
      );
    }

    const status = yield* git("--no-optional-locks", "status", "--porcelain");
    const point = (name: string, ref: string, label: string): CursorCloudStartingPoint => ({
      repositoryUrl: remotes[name]!,
      ref,
      label,
      hasLocalChanges: status === null || status.length > 0,
    });

    const commit = branchTip ?? (chosen ? null : (yield* git("rev-parse", "HEAD"))?.trim());
    // A branch this checkout does not know may still be on the remote, and Cursor says if it is not.
    if (branch && !commit) return point(remote, branch, branch);

    if (commit) {
      const branchesWithCommit = Effect.fnUntraced(function* (...patterns: ReadonlyArray<string>) {
        return lines(
          yield* git("for-each-ref", `--contains=${commit}`, "--format=%(refname)", ...patterns),
        );
      });
      for (const name of Arr.dedupe(preferred)) {
        const prefix = `refs/remotes/${name}/`;
        if (branch && (yield* branchesWithCommit(prefix + branch)).includes(prefix + branch)) {
          return point(name, branch, branch);
        }
        const [other] = [
          ...(yield* branchesWithCommit(`${prefix}HEAD`)),
          ...(yield* branchesWithCommit("--count=1", prefix)),
        ];
        if (other) {
          const head = yield* git("symbolic-ref", "--quiet", "--short", `${prefix}HEAD`);
          const from = other === `${prefix}HEAD` ? head?.trim().slice(name.length + 1) : null;
          const label = from ?? other.slice(prefix.length);
          return point(name, commit, `${label} at ${commit.slice(0, 7)}`);
        }
      }
    }
    return yield* refuse(
      `Push ${branch ?? "this commit"} to ${remote} first. Cursor's cloud agent can only see pushed commits.`,
    );
  },
);
