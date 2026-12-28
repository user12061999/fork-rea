import type { AnalysisPartialObservation } from "../domain/analysisErrorBase.js";
import {
  ArtifactResourceScope,
  type ArtifactCleanupAttempt,
  type ArtifactResourceOwner,
} from "../resources/index.js";

export const readWithPageResources = async <T>(
  scope: ArtifactResourceScope | undefined,
  read: (owners: ArtifactResourceOwner[]) => Promise<T>,
  observe: ((page: T) => AnalysisPartialObservation | undefined) | undefined,
): Promise<T> => {
  const resources = scope ?? new ArtifactResourceScope();
  return resources.run(async () => {
    const owners: ArtifactResourceOwner[] = [];
    let outcome:
      | { kind: "completed"; value: T }
      | { kind: "failed"; cause: unknown };
    try {
      outcome = { kind: "completed", value: await read(owners) };
    } catch (cause) {
      outcome = { kind: "failed", cause };
    }
    const failures: Extract<ArtifactCleanupAttempt, { kind: "failed" }>[] = [];
    for (const owner of owners.reverse()) {
      const released = await resources.release(owner);
      if (released.kind === "failed") failures.push(released);
    }
    const [first, ...rest] = failures;
    if (first !== undefined)
      throw resources.cleanupFailure(
        outcome,
        [first, ...rest],
        outcome.kind === "completed" ? observe?.(outcome.value) : undefined,
      );
    if (outcome.kind === "failed") throw outcome.cause;
    return outcome.value;
  });
};
