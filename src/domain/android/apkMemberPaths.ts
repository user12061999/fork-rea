import { z } from "zod";

import { occurrenceIdForLocation } from "../artifactIdentity.js";
import { prefixedDigestSchema } from "../digests.js";
import { unityAssetSchema } from "../unityAsset.js";
import type {
  ProjectedComponent,
  ProjectedInventoryEntry,
} from "../mobileApplicationGraphProjection.js";
import { apkNativeLibraryAbiDirectory } from "./apkNativeLibraryPath.js";
import { unitySceneMatches } from "./unityScenes.js";

export const apkAbiDirectorySchema = z
  .string()
  .min(1)
  .nullable()
  .describe(
    "ABI directory from the stored root lib/<abi>/<name>.so path, when present",
  );

const occurrenceIds = z.array(prefixedDigestSchema("occ")).min(1);
export const unityApkAssetSchema = z.strictObject({
  occurrence_id: prefixedDigestSchema("occ"),
  path: z.string().min(1),
  inspection: unityAssetSchema,
});
export const unityApkCandidateSchema = z.discriminatedUnion("role", [
  z.strictObject({
    role: z.enum(["unity-player", "il2cpp-runtime", "mono-runtime"]),
    abi_directory: apkAbiDirectorySchema,
    occurrence_ids: occurrenceIds,
  }),
  z.strictObject({
    role: z.enum([
      "il2cpp-metadata",
      "managed-assembly-candidate",
      "scene-candidate",
      "serialized-file-candidate",
      "bundle-candidate",
    ]),
    occurrence_ids: occurrenceIds,
  }),
]);

type UnityCandidate = z.infer<typeof unityApkCandidateSchema>;

const dataRoot = "assets/bin/Data/";
const nativeLibraries = [
  ["/libunity.so", "unity-player"],
  ["/libil2cpp.so", "il2cpp-runtime"],
  ["/libmonobdwgc-2.0.so", "mono-runtime"],
  ["/libmono.so", "mono-runtime"],
] as const;

export function unityAssetHint(path: string) {
  if (!path.startsWith("assets/")) return undefined;
  if (path.endsWith(".bundle") || path.endsWith(".unity3d"))
    return { role: "bundle-candidate" } as const;
  if (!path.startsWith(dataRoot)) return undefined;
  const relative = path.slice(dataRoot.length);
  if (relative === "Managed/Metadata/global-metadata.dat")
    return { role: "il2cpp-metadata" } as const;
  if (/^Managed\/[^/]+\.dll$/u.test(relative))
    return { role: "managed-assembly-candidate" } as const;
  if (/^level[0-9]+$/u.test(relative))
    return { role: "scene-candidate" } as const;
  if (
    relative === "globalgamemanagers" ||
    relative === "Resources/unity default resources" ||
    relative === "Resources/unity_builtin_extra" ||
    /^[^/]+\.assets$/u.test(relative)
  )
    return { role: "serialized-file-candidate" } as const;
  return undefined;
}

function unityNativeHint(path: string, abi: string | null) {
  for (const [suffix, role] of nativeLibraries)
    if (path.endsWith(suffix)) return { role, abi_directory: abi } as const;
  return undefined;
}

export function classifyApkMemberPaths(
  entries: readonly ProjectedInventoryEntry[],
  rootArtifactId: string,
  complete: boolean,
) {
  const directFiles: ProjectedInventoryEntry[] = [];
  const abiDirectories = new Map<ProjectedComponent, string>();
  const groups = new Map<string, UnityCandidate>();
  const unityAssets: z.infer<typeof unityApkAssetSchema>[] = [];
  const apkDirectories = new Set([
    occurrenceIdForLocation({
      rootArtifactId,
      logicalPath: ".",
      entryKind: "file",
    }),
  ]);
  for (const entry of entries) {
    const direct =
      entry.parentOccurrenceId !== null &&
      apkDirectories.has(entry.parentOccurrenceId);
    if (entry.kind === "directory" && direct)
      apkDirectories.add(entry.occurrenceId);
    if (entry.kind !== "file" && entry.kind !== "slice") continue;
    const logicalAbi = apkNativeLibraryAbiDirectory(entry.path);
    const abi =
      entry.sourcePath === undefined
        ? logicalAbi
        : apkNativeLibraryAbiDirectory(entry.sourcePath);
    if (abi !== null && entry.component !== undefined)
      abiDirectories.set(entry.component, abi);
    if (!direct || entry.kind !== "file") continue;
    directFiles.push(entry);
    if (entry.unityAsset !== undefined && entry.component !== undefined)
      unityAssets.push({
        occurrence_id: entry.occurrenceId,
        path: entry.path,
        inspection: entry.unityAsset,
      });
    const hint =
      logicalAbi === null
        ? unityAssetHint(entry.path)
        : unityNativeHint(entry.path, abi);
    if (hint === undefined) continue;
    const key =
      "abi_directory" in hint
        ? hint.role + "/" + (hint.abi_directory ?? "")
        : hint.role;
    const group = groups.get(key);
    if (group === undefined)
      groups.set(key, { ...hint, occurrence_ids: [entry.occurrenceId] });
    else group.occurrence_ids.push(entry.occurrenceId);
  }
  return {
    abiDirectories,
    unityCandidates: [...groups.values()],
    unityAssets,
    unityScenes: unitySceneMatches(directFiles, complete),
  };
}
