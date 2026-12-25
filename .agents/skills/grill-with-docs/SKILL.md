---
name: grill-with-docs
description: Grill a T3 Code plan or design against the repo's internal docs, glossary, code and tests, and update the owning doc as decisions settle. Use when stress-testing an architecture, wire-contract, provider or multi-client change before implementing it.
---

# Grill with docs

Run a [grilling](../grilling/SKILL.md) session over the plan, with this repo's docs and code as
the evidence. That skill owns how rounds work and how questions reach the user. This one says what
to read, what to challenge and where answers go.

## Ground the plan first

1. Read [AGENTS.md](../../../AGENTS.md), including "Hit every surface" and "Taste".
2. Read the [glossary](../../../docs/internals/00_glossary.md) and the pages that the
   "Internal docs by area" table in AGENTS.md names for the areas the plan touches.
3. Read the affected code, contracts and tests. Look up every fact you can; ask only for decisions.

If code and docs disagree, say so plainly and settle which one is wrong before building on either.

## Challenge the plan

Ask only questions whose answer would change the plan. Usual branches:

- **Smallest model.** What constraint is real? Which part could be left out? What existing
  machinery can be removed instead of extended?
- **Ownership.** Does this belong in the provider adapter, orchestration, `packages/contracts`,
  `packages/client-runtime`, `packages/shared` or one app? Complexity stays at the adapter
  boundary, orchestration stays pure and shared client logic is never copied into an app.
- **Vocabulary.** Does a term match the glossary? Challenge a word used for two things, or a new
  word for something already named.
- **Surfaces.** Web, desktop, both mobile clients, every entry point, every provider adapter,
  agents through MCP, and translations. "Not supported here" is a decision to put to the user.
- **Connections.** Local, relay and tunnel; several devices and environments; an older client or
  server on the other end of a contract change.
- **Failure and reverse states.** Restart in the middle, reconnect, cancel, retry, and the way back
  out of every state.
- **Cost.** WebSocket traffic, list rendering, repainting, memory and agent context size.
- **Proof.** What would show it works, and does any test clear the keep bar in
  [testing](../../../docs/internals/15_testing.md)?

Test each answer with a concrete scenario from the code, not in the abstract.

## Record answers where they belong

Update a doc as soon as its decision settles, and only the doc that owns it:

- New or changed shared term: the [glossary](../../../docs/internals/00_glossary.md).
- Architectural decision, cross-component constraint or hidden trap: the matching page in
  `docs/internals/`. Rewrite the affected text instead of appending another account.
- A local reason the code cannot show: a short comment, written with the implementation.
- User-visible behavior: `docs/user/`, when the feature ships.
- Everything else, including rejected options: the PR description.

Follow the "Documentation" section of AGENTS.md: most decisions need no doc change. Do not add a
`CONTEXT.md`, an ADR directory, or committed plans and research notes.

Finish when no open decision remains and the user confirms the shared understanding. That
confirmation does not by itself authorize implementation.
