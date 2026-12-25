import type { ThreadTraversalDirection } from "@t3tools/client-runtime/state/thread-list";

type StepProject = (direction: ThreadTraversalDirection) => boolean;

// The sidebar owns the project order, so it lends its step to the command palette.
let current: StepProject | null = null;

export function provideProjectTraversal(step: StepProject): () => void {
  current = step;
  return () => {
    if (current === step) current = null;
  };
}

export const canStepProject = (): boolean => current !== null;

export const stepProject: StepProject = (direction) => current?.(direction) ?? false;
