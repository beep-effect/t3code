# Maintenance, power, and diagnostics

## Background activity and power

Configure under **Settings → Maintenance** (per environment):

- **Background activity**: Choose **Balanced**, **Performance**, or **Battery saver**—or expand **Advanced** to customize pausing on host lock / low-power / battery, **Git fetch interval**, and provider health check intervals.
- **Keep awake while agents work**: Prevents the host OS from sleeping while an agent turn or background agent is running, or while a pull request watch waits on running checks to resume its thread.
- **Continue threads after restarts**: Automatically resumes supported active threads after an update, crash, or reboot ([details](./updating.md#continue-threads-after-restarts)).
- **Provider update checks**: Enables checking for newer provider CLIs and updated model catalogs.
- **Artifacts and logs / Delete now**: Manage disk cleanup ([Storage cleanup](./project-settings.md#storage-cleanup)) and database compaction ([Reclaim database space](./background-service.md#reclaim-database-space)).

## Diagnostics view

Open **Settings → Maintenance → Diagnostics** (select an environment) to inspect:

- **Machine load**: when the machine was starved in the last day, and what was running at the time ([details](#machine-load))
- Live server logs and recent failures
- Trace spans and CPU/memory resource history
- Running child processes (with controls to signal or stop them)
- **OpenTelemetry export** (OTLP HTTP endpoints; see [Export diagnostics](./telemetry.md#export-diagnostics-to-your-own-opentelemetry-receiver))

On mobile, startup crashes from the last 7 days are recorded under **Settings → Diagnostics** for bug reports.

### Machine load

**Machine load** starts with one sentence about the last 1, 6, or 24 hours, then shows the figures behind it. Open a starved period to see the largest agents and the turns that were running, with how each turn ended and what it used. On a phone, the section is on the environment's page in **Settings**.

- **Starved** means that work stood still because memory, CPU, or storage ran short. A machine at 100% CPU that keeps up is busy, not starved.
- **Running at the time** does not mean that the agent caused the shortage.
- **Killed processes** counts processes that the system stopped for lack of memory. An agent can also reach its own memory limit while the machine still has free memory.
- **Estimated API cost** is approximately what the tokens cost at API prices. It is not a bill. Turns without a known price are listed as unpriced and left out. The section covers only turns that T3 Code ran, so its totals differ from **Usage**.

The server takes about one reading a minute while it runs, or fewer under **Battery saver**. It keeps the last 24 hours on that machine, and has no readings for the time when it was stopped. Linux reports the most detail. macOS reports memory shortage but not waiting for CPU or storage. A figure that the system does not report shows **Not measured**, never zero. An environment on an older version asks you to update it.

To read the same report from a terminal, run [`t3 usage load`](./usage.md#read-usage-from-the-cli) on the host.

## Inspect local trace files (`t3 trace`)

Summarize latency, rates, interrupts, and failures from the server's rotated trace files directly from the host terminal:

```sh
t3 trace summary                    # Top 25 busiest spans
t3 trace summary --since 30m        # Spans ended in the last 30 minutes
t3 trace summary --since 2h --limit 50
```

Pass `--base-dir <path>` (or set `T3CODE_HOME`) for a non-default data directory.

## Triage an issue

Open the command palette (`Cmd/Ctrl+K`) → **Triage an issue**. Describe the problem in the new thread. The agent can inspect local logs and draft a bug report. Check for private details before sharing.

If the app won't start or in-app triage fails, run:

```sh
npx t3 triage
# Or choose a specific CLI agent and model:
npx t3 triage --agent codex --model <model-id>
npx t3 triage --agent antigravity
```

Supports Claude Code, Codex, and standalone Antigravity (`agy` on `PATH` with its own sign-in; T3's managed ACP runtime does not include the standalone terminal CLI).
