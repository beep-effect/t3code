import {
  HOST_PRESSURE_KINDS,
  type HostPressure,
  type HostPressureKind,
} from "@t3tools/contracts/resourceTelemetry";
import * as Effect from "effect/Effect";
import * as Metric from "effect/Metric";

import { increment, metricAttributes } from "../observability/Metrics.ts";
import type { PressureLevels, PressureSample } from "./HostResources.ts";

const rank = { none: 0, elevated: 1, severe: 2 };
const levelGauge = Metric.gauge("t3_host_pressure_level", { attributes: { unit: "{level}" } });
const episodes = Metric.counter("t3_host_pressure_episodes_total", { incremental: true });
const bytes = (name: string) => Metric.gauge(name, { attributes: { unit: "By" } });
const percent = (name: string) => Metric.gauge(name, { attributes: { unit: "%" } });
const gauges = {
  cpuCount: Metric.gauge("t3_host_cpu_count", { attributes: { unit: "{cpu}" } }),
  cpuUtilization: Metric.gauge("t3_host_cpu_utilization_ratio", { attributes: { unit: "1" } }),
  load: Metric.gauge("t3_host_load_1m", { attributes: { unit: "{task}" } }),
  availableMemoryBytes: bytes("t3_host_memory_available_bytes"),
  totalMemoryBytes: bytes("t3_host_memory_total_bytes"),
  swapFreeBytes: bytes("t3_host_swap_free_bytes"),
  diskFreeBytes: bytes("t3_host_disk_free_bytes"),
  cpuSome: percent("t3_host_psi_cpu_some_avg60_percent"),
  memorySome: percent("t3_host_psi_memory_some_avg10_percent"),
  memoryFull: percent("t3_host_psi_memory_full_avg10_percent"),
  ioFull: percent("t3_host_psi_io_full_avg60_percent"),
  agentsMemoryFull: percent("t3_host_psi_agents_memory_full_avg10_percent"),
};

// `increase()` misses a counter's first event unless the series already exists at zero.
export const registerEpisodes = Effect.gen(function* () {
  for (const kind of HOST_PRESSURE_KINDS) {
    for (const level of ["elevated", "severe"]) {
      yield* increment(episodes, { kind, level }, 0);
    }
  }
});

export const recordGauges = Effect.fnUntraced(function* (
  levels: PressureLevels,
  unread: Record<HostPressureKind, number>,
  values: Record<keyof typeof gauges, number | null>,
) {
  for (const kind of HOST_PRESSURE_KINDS) {
    const gauge = Metric.withAttributes(levelGauge, metricAttributes({ kind }));
    yield* unread[kind] === 0 ? Metric.update(gauge, rank[levels[kind]]) : Metric.remove(gauge);
  }
  for (const key of Object.keys(gauges) as Array<keyof typeof gauges>) {
    const value = values[key];
    yield* value !== null && Number.isFinite(value)
      ? Metric.update(gauges[key], value)
      : Metric.remove(gauges[key]);
  }
});

export const recordChanges = Effect.fnUntraced(function* (
  previous: PressureLevels,
  pressure: HostPressure,
  sample: PressureSample,
) {
  for (const kind of HOST_PRESSURE_KINDS) {
    const level = pressure[kind];
    const previousLevel = previous[kind];
    if (rank[level] > rank[previousLevel]) yield* increment(episodes, { kind, level });
    else if (level !== "none" || previousLevel === "none") continue;
    yield* Effect.logInfo("host pressure changed").pipe(
      Effect.annotateLogs({
        kind,
        level,
        previousLevel,
        ...Object.fromEntries(Object.entries(sample).filter(([, value]) => value !== null)),
        heaviestAgents: pressure.heaviestAgents.map(({ agent, memoryBytes, cpuCores }) => ({
          agent: /^[\w.-]+$/.test(agent) ? agent : "other",
          memoryBytes,
          cpuCores,
        })),
      }),
    );
  }
});
