---
name: quality-review-fix-loop
description: Close out T3 Code work with a quality loop - green baseline commit, read-only reviewer panel, fixer agents, waivers, zero required blockers. Use when asked to run the quality loop, close an initiative, or repeat review and fixes until no required findings remain.
---

# Quality review fix loop

Use near the end of a piece of work. The goal is not endless polishing. It is a green, committed,
review-ready branch with zero required blockers in the chosen scope.

## Inputs

Fill in or infer before starting:

- `repo_root`: `git rev-parse --show-toplevel`
- `initiative_summary`: one paragraph on the work being closed
- `base_ref`: `origin/main` unless the user says otherwise
- `review_scope`: changed files plus the contracts, clients, providers, docs and tests they
  directly affect
- `loop_budget`: 3 reviewer/fixer rounds before escalating
- `commit_policy`: a green baseline commit before the loop, then local follow-up commits for fixes
- `publish_policy`: local commits only, unless the user asks to push, open a PR or answer review
  threads

## Source of truth

Review against the repo's rules, never generic taste:

- [AGENTS.md](../../../AGENTS.md), especially "Hit every surface", "Verifying" and "Taste"
- the `docs/internals/` pages its "Internal docs by area" table names for the changed areas
- the CI review checks in `.macroscope/check-run-agents/`
- `.repos/effect/LLMS.md` for Effect code

Pre-existing problems are context, not blockers, unless this work touched them, made them worse or
depends on them.

## Quality commands

Run from `repo_root`:

```sh
vp run check:changed          # the baseline: CI's fast checks for this branch's changes
vp run check <paths>          # format, lint, types and Effect rules while iterating
vp test run <files>           # focused tests
```

Do not run repo-wide checks (`vp run -r test`); CI owns the full suite. Use `vp run check`, not
plain `vp lint` or `vp check`. When a diff changes `apps/*/src/i18n`, also run `vp run i18n:check`.
When it changes model-facing text, run the evals that `evals/README.md` names. Warnings count: the
baseline is not green while relevant ones remain.

## Operating rules

- Inspect the worktree first. Never revert changes you did not make.
- Reviewers are read-only: they inspect, run commands that change nothing, and report.
- Fixers edit only their assigned files and are told that other agents share the checkout.
- Only the primary agent starts dev servers, browsers or devices. Kill only processes you started.
- A blocker needs concrete evidence and a concrete fix. Optional improvements go to the backlog.
- Prefer the smallest fix. Do not add a test that misses the keep bar in
  [testing](../../../docs/internals/15_testing.md), and do not widen the scope.
- Keep the inventory, waivers and backlog in a scratch file outside the worktree. Never commit them.

## Phases

**0. Ground.** Record branch, dirty files and `base_ref`. Capture the changed surface with
`git status --short`, `git diff --name-status <base_ref>...HEAD` and `--stat`. Summarize the work in
3 to 6 bullets: intent, surfaces, wire changes, risks, unrelated dirty files. Read the source of
truth for those surfaces.

**1. Baseline.** Run the quality commands, fix every relevant failure and warning, and rerun until
green. Commit with a Conventional Commit message. Record the SHA, the commands and any failure you
verified as out of scope. Do not start the panel before this commit.

**2. Review.** Pick the roles in [reviewer-roles.md](references/reviewer-roles.md) that match the
changed surface and launch them in parallel. Give each the summary, base commit, changed files,
source of truth and the item format in [templates.md](references/templates.md).

**3. Triage and fix.** Merge the findings into one inventory. Remove duplicates, check each finding
against the source, and reject those without evidence. Move pre-existing problems to the backlog.
Group blockers by files owned and give each group to one fixer, using the fixer prompt in
[templates.md](references/templates.md). Groups must not overlap.

**4. Verify.** Read each patch, run its acceptance commands, rerun the baseline and commit. For
user-visible changes the primary agent walks the flow once in a real client with
[test-t3-app](../test-t3-app/SKILL.md) or [test-t3-mobile](../test-t3-mobile/SKILL.md). Then run the
panel again on the new commit.

Repeat phases 2 to 4 until no required blocker remains, every remaining blocker has a waiver, or
`loop_budget` is spent. A waiver is the user's decision: ask for it, never grant it yourself. When
the budget is spent, stop and report the remaining blockers, why they remain, the options and your
recommendation.

Finish with the final response format in [templates.md](references/templates.md). Do not call the
branch ready while a required blocker has no waiver or the baseline is red.
