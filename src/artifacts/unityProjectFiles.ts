import { createHash } from "node:crypto";
import { Budget } from "../domain/budget.js";
import {
  UNITY_TABLE_BYTES,
  UNITY_REPRESENTATION_BYTES,
} from "../domain/unityfsFormat.js";
import type { UnityProjectSources } from "../domain/unityProject.js";
import {
  ArtifactFileSource,
  ArtifactReaderFailure,
  abortIfNeeded,
  artifactFixedLimitFailure,
  type ArtifactResourceOwner,
} from "../resources/index.js";

export async function readUnityProjectFiles(
  sources: UnityProjectSources,
  owners: ArtifactResourceOwner[],
  signal?: AbortSignal,
) {
  const files = new Map<string, { sha256: string; bytes: Buffer }>();
  const input = new Budget(UNITY_TABLE_BYTES);
  const records = new Budget(UNITY_REPRESENTATION_BYTES);
  async function read(path: string) {
    if (files.has(path)) return;
    abortIfNeeded(signal);
    const file = new ArtifactFileSource(path, "Unity project source");
    owners.push({
      kind: "lease",
      resource: path,
      lease: { release: () => file.close() },
    });
    const { initial, handle } = await file.readSelectedPath(signal);
    const allowance = !input.tryCharge(initial.size)
      ? input
      : !records.tryCharge(1024 + path.length * 8)
        ? records
        : undefined;
    if (allowance !== undefined)
      throw artifactFixedLimitFailure(
        {
          name:
            "Unity project " +
            (allowance === input ? "input" : "file record") +
            " allowance",
          kind: "bytes",
          limit: allowance.maximum,
          unit: "bytes",
          narrowing:
            "Select fewer asset_paths or script_meta_paths, or omit project_sources to read only the build.",
        },
        "The selected Unity project files exceed the " +
          String(allowance.maximum) +
          "-byte allowance at " +
          path +
          ".",
      );
    const bytes = Buffer.alloc(initial.size);
    for (let at = 0; at < bytes.length;) {
      abortIfNeeded(signal);
      const { bytesRead } = await handle.read(bytes, at, bytes.length - at, at);
      if (bytesRead === 0)
        throw new ArtifactReaderFailure(
          "integrity",
          "Unity project file changed while reading " + path,
          { integrityCheck: "container-identity" },
        );
      at += bytesRead;
    }
    await file.readSelectedPath(signal);
    await file.close();
    owners.pop();
    files.set(path, {
      bytes,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    });
  }
  await read(sources.scene_path);
  for (const path of sources.script_meta_paths) await read(path);
  for (const path of sources.asset_paths ?? []) {
    await read(path);
    await read(path + ".meta");
  }
  abortIfNeeded(signal);
  return files;
}
