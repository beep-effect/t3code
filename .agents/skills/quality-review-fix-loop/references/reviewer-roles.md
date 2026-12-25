# Reviewer roles

Read-only panel for phase 2. Launch the roles that match the changed surface. Quality gate,
correctness and simplicity always run.

## Reviewer contract

Every reviewer must:

- stay read-only and start no dev server, browser or device
- read the linked doc before judging the code
- cite the rule and concrete file or command evidence for each finding
- classify each finding as `blocking`, `non-blocking`, `question` or `note`
- separate problems this work introduced from pre-existing ones
- include a suggested fix and acceptance commands
- return `0 required findings` when no blocker remains

## Roles

1. **Quality gate.** Failed or skipped checks, warnings, generated files out of date, agent context
   budget.
2. **Correctness.** Logic errors, races, restart and reconnect, cancellation, lost or duplicated
   events, missing reverse states.
3. **Simplicity and reuse.** Machinery without a real constraint, scope creep, copies of logic that
   exists in `packages/shared` or `packages/client-runtime`, low-value comments.
4. **Architecture and contracts.** Ownership boundaries, pure orchestration, wire changes in
   `packages/contracts`, compatibility with older clients and servers. Read
   [01_architecture.md](../../../../docs/internals/01_architecture.md).
5. **Effect services.** Service shape, typed errors, resource handling, concurrency, thin handlers.
   Read [02_effect-services.md](../../../../docs/internals/02_effect-services.md).
6. **Providers.** Every adapter has a decision and provider quirks stay inside the adapter. Read
   [03_providers.md](../../../../docs/internals/03_providers.md).
7. **Surface parity.** Entry points, web, desktop, both mobile clients, MCP tools, connection modes
   and translations. Read [18_client-parity.md](../../../../docs/internals/18_client-parity.md) and
   [14_i18n.md](../../../../docs/internals/14_i18n.md).
8. **UI.** Shared primitives, justified effects, layout and accessibility. Read
   [10_web-ui.md](../../../../docs/internals/10_web-ui.md) or
   [11_mobile-layout.md](../../../../docs/internals/11_mobile-layout.md).
9. **Performance.** WebSocket payloads, rerenders, continuous animation, unbounded memory or
   queries. Read
   [16_performance-regressions.md](../../../../docs/internals/16_performance-regressions.md).
10. **Security.** Auth scopes, permission gates, secrets, untrusted input. Read
    [SECURITY.md](../../../../SECURITY.md) and
    [04_environment-auth.md](../../../../docs/internals/04_environment-auth.md).
11. **Tests.** Behavior proven, no sleeps or polling, and no test that misses the keep bar. Read
    [15_testing.md](../../../../docs/internals/15_testing.md).
12. **Docs.** Guidance made wrong by the change, and new docs that only narrate code. Read the
    "Documentation" section of [AGENTS.md](../../../../AGENTS.md).
