import { expect, it } from "vite-plus/test";
import { resolveAdjacentProjectThread } from "./threadList.ts";

const latest: Record<string, string | null> = { a: "a1", b: null, c: "c1", d: "d1" };
const step = (currentProjectKey: string | null, direction: "previous" | "next") =>
  resolveAdjacentProjectThread({
    projectKeys: ["a", "b", "c", "d"],
    currentProjectKey,
    direction,
    latestThread: (key) => latest[key] ?? null,
  });

it("steps to the neighbouring project, skips empty ones and wraps around", () => {
  expect(step("a", "next")).toBe("c1");
  expect(step("c", "previous")).toBe("a1");
  expect(step("d", "next")).toBe("a1");
  expect(step("a", "previous")).toBe("d1");
  expect(step(null, "next")).toBe("a1");
  expect(step(null, "previous")).toBe("d1");
});

it("returns nothing when no other project has a thread", () => {
  expect(
    resolveAdjacentProjectThread({
      projectKeys: ["a", "b"],
      currentProjectKey: "a",
      direction: "next",
      latestThread: (key) => (key === "a" ? "a1" : null),
    }),
  ).toBeNull();
});
