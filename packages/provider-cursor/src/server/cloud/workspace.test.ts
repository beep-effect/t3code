import { assert, describe, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { spawnAndCollect } from "@t3tools/provider-core/server/snapshotProbe";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as ChildProcess from "effect/process/ChildProcess";

import { linkToGitHub } from "./fakeCursorCloud.ts";
import { resolveCursorCloudStartingPoint } from "./workspace.ts";

const checkout = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-cursor-cloud-" });
  const git = (...args: ReadonlyArray<string>) =>
    spawnAndCollect("git", ChildProcess.make("git", args, { cwd })).pipe(
      Effect.filterOrFail(
        (result) => result.code === 0,
        (result) => new Error(`git ${args.join(" ")}: ${result.stderr}`),
      ),
      Effect.map((result) => result.stdout.trim()),
      Effect.orDie,
    );
  const commit = (message: string) =>
    git(
      "-c",
      "user.name=T3",
      "-c",
      "user.email=t3@example.com",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "--quiet",
      "--allow-empty",
      "-m",
      message,
    ).pipe(Effect.andThen(git("rev-parse", "HEAD")));
  yield* linkToGitHub(cwd);
  const pushed = yield* commit("Pushed");
  yield* git("update-ref", "refs/remotes/origin/main", pushed);
  return {
    git,
    commit,
    pushed,
    start: (branch: string | null) => resolveCursorCloudStartingPoint({ cwd, branch }),
  };
});

describe("resolveCursorCloudStartingPoint", () => {
  it.effect("starts from what the remote has, and refuses what it does not have", () =>
    Effect.gen(function* () {
      const { git, commit, pushed, start } = yield* checkout;
      const label = `main at ${pushed.slice(0, 7)}`;
      const origin = "https://github.com/acme/widgets";

      assert.include(yield* start(null), { repositoryUrl: origin, ref: "main", label: "main" });
      assert.include(yield* start("origin/release/1"), { repositoryUrl: origin, ref: "release/1" });

      yield* git("checkout", "--quiet", "-b", "t3code/new-worktree");
      assert.include(yield* start(null), { ref: pushed, label });
      yield* git("checkout", "--quiet", "--detach");
      assert.include(yield* start(null), { ref: pushed, label });

      yield* git("checkout", "--quiet", "main");
      yield* commit("Not pushed");
      const error = yield* Effect.flip(start("main"));
      assert.include(error.message, "Push main to origin first.");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("uses the user's fork when main follows the original repository", () =>
    Effect.gen(function* () {
      const { git, pushed, start } = yield* checkout;
      yield* git("remote", "add", "upstream", "git@github.com:original/widgets.git");
      yield* git("update-ref", "refs/remotes/upstream/main", pushed);
      yield* git("branch", "--quiet", "--set-upstream-to=upstream/main", "main");

      assert.include(yield* start("main"), {
        repositoryUrl: "https://github.com/acme/widgets",
        ref: "main",
      });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
