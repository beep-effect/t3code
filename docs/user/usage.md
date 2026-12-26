# Usage and limits

Track token usage, cache hit rates, estimated API-equivalent costs, and pooled subscription quotas across all connected environments.

- **Open Usage**: Click **Usage** in the sidebar, press `mod+u` (web/desktop outside terminals), or pick **Usage** on mobile.
- **Quick shortcuts** (web/desktop on Usage): `C` (Cost), `T` (Tokens), `L` (Limits), `mod+Shift+1/2/3/4` (24h / 7d / 30d / 90d), `Esc` (back).

## Understand your usage

Usage aggregates history across Codex, Claude Code, Grok Build, OpenCode, Antigravity, GitHub Copilot, Pi, and Muse Code from your selected environments. Estimates reflect API-equivalent rates (not your subscription bill); **Premium** shows Fast/Ultrafast surcharge, and **Other** shows unsplit provider-reported costs.

- **Cache savings** compare the price of cached input with the full input price. A provider can report the total charge even when those rates are missing. Usage then shows **Unavailable** for savings. A partial amount covers only the cached input with known rates.
- **Show in Usage**: T3 Code reads an agent's local history only for agents you have turned on and allowed. The first time you open Usage, it asks which agents to include; change your answer per agent with **Show in Usage** in **Settings → Providers**. Grok Build, OpenCode Go, and Antigravity limits, Claude reset credits, and matching Claude limits to your account read the agent's sign-in, so they also wait for this permission.
- **Retention**: Servers keep scanned usage history for **92 days** by default (preserving Claude history after Claude's 30-day cleanup). Change `usageHistoryRetentionDays` in `<t3-home>/userdata/settings.json` (e.g. `365` or `"unlimited"`; views show up to 90 days).
- **Legacy Grok Build ACP**: Usage history stays visible for instances previously granted usage access.
- **Custom data directories**: Honors `CODEX_HOME`, `CLAUDE_CONFIG_DIR`, `GROK_HOME`, `COPILOT_HOME`, `PI_CODING_AGENT_DIR` / `PI_CODING_AGENT_SESSION_DIR`, `OPENCODE_DATA_DIR`, `ANTIGRAVITY_DATA_DIR`, and `XDG_DATA_HOME` (Muse). Use absolute or `~/` paths. Set `T3CODE_HOST_ID` to pin a container's host identity.
- **Exclusions**: Codex and Claude Code 2.0.63+ text-generation runs (titles, commits, PR text, review guides) are not included.

## See your year in Wrapped

**T3 Code Wrapped 2026** is a short story about your year: your models, your hours, and what your agents did across all your computers. It ends with a card you can share.

- **Open it**: Click the gift in the sidebar, run **Open Wrapped 2026** from the command palette, or type `/wrapped` in the composer. On mobile, it is at the top of **Usage**.
- **All your computers**: Every connected environment counts. One that is offline still counts if this device read it before. An environment on an older T3 Code is read from its threads, so some numbers are missing.
- **Other tools**: Wrapped can compare T3 Code with what your agents cost everywhere. That uses the same permission as Usage, so it asks first. Changing it later in **Settings → Providers** changes both.
- **Prices** are API-equivalent estimates, not what you paid, and start when T3 Code began storing token counts.
- **Privacy**: Rankings are looked up on your device, so Wrapped itself sends no numbers anywhere. The card has no project names, computer names, or prices.

## Read usage from the CLI

Run these commands on the machine hosting your T3 Code server. Each prints one JSON object for the running local environment. Use `--base-dir /path/to/t3-home` or `T3CODE_HOME` to select another local server.

```sh
t3 usage limits
t3 usage tokens
t3 usage cost --since 2026-09-01 --until 2026-09-26
t3 usage load --hours 6
```

`limits` reads cached quotas, or asks every provider first with `--refresh`, even when no T3 Code window is open. A Claude reading from the last few minutes is reused. The report counts duplicate accounts once, and reports remaining percentages, reset times, and when each account was checked. HTTP quotas appear under `quotaSources`. Check `notices` for failed readings. A failed refresh can also leave the last reading in place without a notice, so compare the checked times. The command never spends reset credits.

`tokens` and `cost` report daily totals by model. Each date defaults to today in UTC. Both dates are inclusive. Token totals count reasoning tokens once. Costs estimate what the same usage would cost at API rates. In `cost`, check `cacheSavingsStatus` before using `cacheSavingsUsd`. Check `unpricedRecords` for records with no known price and `accessRequests` for providers awaiting usage access in the app.

`load` reports when the machine was short of memory, CPU, or storage in the last hours (1 to 24, default 24), which processes were killed for lack of memory, and which agents and turns were running at the time. T3 Code takes about one reading a minute while the server runs, or fewer under **Battery saver**, and keeps 24 hours of them. `null` means the figure was not reported. `estimatedCostUsd` is an approximate price at API rates for turns that T3 Code ran, so it differs from `cost`, which also counts work outside it.

## Custom model prices and filtering

- **Custom prices & model mapping**: Open the environment dropdown on **Usage → Model prices** (or click **Set price** on an unpriced model) to set USD per million input/output/cache tokens, or set **Map to** to merge a preview/alias model ID into a target model's totals.
- **Filter models**: Add `usageModelFilter` to `<t3-home>/userdata/settings.json` (applied before **Map to**):

```json
{
  "usageModelFilter": {
    "include": [{ "provider": "claude", "model": "orbit-1" }, { "model": "orbit-2" }],
    "exclude": [{ "model": "drift-9" }]
  }
}
```

## Choose an account for a new thread

If you have several accounts for the same provider, **Settings → Providers** and **Favorites** in the model picker show the signed-in email when available. On desktop and web, hover over or focus a provider to see its full name and account. On mobile, open the provider tab for details.

The picker shows how much of the tightest applicable limit remains. For example, if your weekly allowance has 30% left and Fable has 10% left, Fable shows **10% left**. If Fable runs out, you can still choose Opus when its own and shared limits allow it.

**Out** disables a choice without moving its keyboard shortcut. If your selected model runs out before your first message, your draft stays in place. Choose another model or wait for a reset. Use **Refresh limits** to check again without spending a reset credit. Open **Usage → Limits** to redeem a banked reset.

A reading stops blocking a choice after five minutes, at its reset time, or when a refresh fails. **Unknown** means T3 cannot confirm the allowance. The provider may still decline a request.

## Subscription limits

**Usage → Limits** pools subscription quotas per provider across connected environments and hubs (deduplicating the same account signed in on multiple machines).

- **In chat**: Run `/usage-limits` in the composer to view the current model's snapshot without running the agent, or enable **Settings → Appearance → Thread details → Usage limits** (web/desktop). Drag the grip at an item's left edge to move it on the thread details card.
- **Reset credits**: Click an account segment/row to inspect plan details and redeem banked Codex/Claude reset credits via **Use reset** (Claude resets unavailable on macOS Keychain logins).
- **Provider notes**:
  - **OpenCode**: OpenCode 2 servers with usage reporting show Go allowances and Console budgets for the connected workspace. Local servers can also report Go usage from a Go API key (`OPENCODE_API_KEY`).
  - **Grok Build**: Reports monthly Auto + API quotas via `CURSOR_AUTH_TOKEN` or default-endpoint sign-in/`CURSOR_API_KEY`.
  - **Antigravity**: Google sign-ins report the Gemini and Claude/GPT 5-hour and weekly limits through `agy usage`, which needs Antigravity 1.5.22 or newer. The same Google account is not matched across environments, so it can appear once per environment. Managed accounts for which Google returns no quota numbers show a single note with a link instead.
  - **Muse Code**: Reports session/weekly limits after running in a thread (not persisted across restarts).
  - Pure API-key accounts generally do not report subscription limits.
- **Mobile widget**: Add the **Subscription usage** widget on iOS or Android to monitor Codex and Claude quotas from your home screen.

## Connect a CLIProxyAPI hub

Open **Settings → Providers → Usage sources → Add source → CLIProxyAPI hub** (**Add usage source** on mobile), choose the environment, and enter the hub URL and management key. Pools Codex, Claude, and Grok accounts under **Usage → Limits** (including Codex **Use reset**). Configure the provider's endpoint to the same URL if you want threads to display that hub's limits.

If Claude threads run through the hub, also [set it up to keep Claude's prompt cache](./providers-claude.md#openrouter-and-local-routers).

## Connect an HTTP quota source

Open **Settings → Providers → Usage sources → Add source → HTTP quota source** (**Add usage source** on mobile) with a GET endpoint (and optional bearer token) returning:

```json
{
  "version": 1,
  "accounts": [
    {
      "id": "primary",
      "label": "My coding plan",
      "providerInstanceId": "work-codex",
      "windows": [
        {
          "id": "monthly",
          "kind": "monthly",
          "label": "Monthly budget",
          "usedPercent": 35,
          "resetsAt": "2026-12-01T00:00:00Z"
        }
      ]
    }
  ]
}
```

`kind` is `session`, `weekly`, `monthly`, or `other`. Setting `providerInstanceId` binds the quota windows to that instance's thread details card.

## Automatic failover across accounts

When you have multiple provider instances (for example, several subscriptions or API accounts), you can configure the server to continue a usage-limited thread on the next available account automatically—even when no client is connected.

Add `usageLimitFailover` to `<t3-home>/userdata/settings.json` (changes reload automatically):

```json
{
  "usageLimitFailover": {
    "enabled": true,
    "waitForReset": true,
    "pools": [
      {
        "name": "claude",
        "members": [
          { "instanceId": "claude-a", "model": "claude-sonnet-4-6" },
          { "instanceId": "claude-b", "model": "claude-sonnet-4-6" }
        ]
      },
      {
        "name": "codex",
        "members": [
          { "instanceId": "codex-a", "model": "gpt-5.4" },
          { "instanceId": "codex-b", "model": "gpt-5.4" }
        ]
      }
    ]
  }
}
```

- **Selection order**: When a run hits a usage limit, the server tries other usable members of the same pool first (picking the one with the most remaining usage when known, otherwise listed order), then walks the remaining pools in circular order.
- **Model after a switch**: A switch to another account of the same provider keeps the thread's model and its options when that account offers the model. Otherwise the thread continues on the model listed for the member, as it does when the switch crosses to another provider.
- **Same-home resume and handoff**: Switching between instances that share a provider home resumes natively; switching across drivers hands off context automatically and releases any held queue.
- **When every account is spent**: With `waitForReset: true` (the default), the server schedules the thread to resume on the account with the earliest reset time a provider reported, and posts a notice on the thread timeline. An account that failed without reporting a reset, such as an API account with no credit left, is skipped for a while (1 hour, or 6 hours for a spent balance or quota) and is never waited on. If no account reports a reset, the thread stays failed and the server tries again when a skipped account's time is up.
- **What counts as a usage limit**: A spent subscription allowance, a spent credit balance or quota, and an HTTP 429 reported as the error's code. A crash, a timeout, or a per-minute throttle message does not switch accounts.
- **What it leaves alone**: A thread you stopped, a snoozed, archived or settled thread, a subagent thread (limit recovery resumes those), a thread on an instance listed in no pool, and a failure older than 24 hours.
- **Missed failures**: The server re-checks failed threads every two minutes, so a limit that landed during a restart is still picked up.
- **Queued messages**: After a switch, messages you queued behind the limit are sent, as when you press Resume.
- **A mistake in the file**: A pool or member that does not parse is dropped; the rest of the settings file still loads.

## Resume after a provider error

A provider can drop out in the middle of a turn: its process exits, it stops answering, or its connection closes. The server can resume such a turn once by itself, so an unattended thread keeps going.

List the provider instances that should do this in `<t3-home>/userdata/settings.json` (changes reload automatically):

```json
{
  "providerErrorRetryInstances": ["codex", "claude-a"]
}
```

The server waits one minute, then resumes the provider's session and adds a notice to the thread. It does not send your message again. If the resumed turn fails too, the thread stays failed for you to look at.

- **What it does not retry**: Sign-in errors, usage limits, and requests the provider refused. It also skips a turn that failed before the provider received your message.
- **What it leaves alone**: A thread you stopped or continued yourself, a snoozed, archived or settled thread, a thread with an open question or approval, and a subagent thread. A retry still waiting when the server restarts is dropped.
- **Repeated steps**: The agent decides how to go on from its own session, so a command that was running when the provider dropped out can run again.
