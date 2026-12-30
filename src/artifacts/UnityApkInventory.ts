import type {
  ArtifactEntry,
  ArtifactReader,
  ArtifactReaderTraversal,
} from "../resources/index.js";

const dataRoot = "assets/bin/Data/";
const nativeLibraries = new Map([
  ["libunity.so", "unity-player"],
  ["libil2cpp.so", "il2cpp-runtime"],
  ["libmonobdwgc-2.0.so", "mono-runtime"],
  ["libmono.so", "mono-runtime"],
] as const);

function unityApkMemberHint(entry: ArtifactEntry) {
  if (entry.kind !== "file") return undefined;
  const path = entry.path;
  if (path.startsWith("lib/")) {
    const [, abi, name, extra] = path.split("/", 4);
    if (!abi || !name || extra !== undefined || abi === "." || abi === "..")
      return undefined;
    for (const [library, role] of nativeLibraries)
      if (name === library) return { role, abi } as const;
    return undefined;
  }
  if (!path.startsWith("assets/")) return undefined;
  if (path.endsWith(".bundle") || path.endsWith(".unity3d"))
    return { role: "bundle-candidate" } as const;
  if (!path.startsWith(dataRoot)) return undefined;
  const relative = path.slice(dataRoot.length);
  if (relative === "Managed/Metadata/global-metadata.dat")
    return { role: "il2cpp-metadata" } as const;
  if (/^Managed\/[^/]+\.dll$/.test(relative))
    return { role: "managed-assembly-candidate" } as const;
  if (/^level[0-9]+$/.test(relative))
    return { role: "scene-candidate" } as const;
  if (relative === "globalgamemanagers" || /^[^/]+\.assets$/.test(relative))
    return { role: "serialized-file-candidate" } as const;
  return undefined;
}

type Hint = NonNullable<ReturnType<typeof unityApkMemberHint>>;
type UnityApkMember = Hint & {
  readonly index: number;
  readonly path: string;
  readonly declaredSize: number | null;
  readonly encrypted: boolean;
};

export async function inspectUnityApkInventory(
  reader: Pick<ArtifactReader, "entries">,
  signal?: AbortSignal,
) {
  const members: UnityApkMember[] = [];
  const counts: Partial<Record<Hint["role"], number>> = {};
  const libraries = new Map<
    string,
    Set<Extract<Hint, { abi: string }>["role"]>
  >();
  let examinedEntries = 0;
  let coverage: ArtifactReaderTraversal = {
    status: "unknown",
    limitations: ["The ZIP reader did not report directory coverage."],
  };
  for await (const entry of reader.entries(signal, {
    onCoverage: (value) => {
      coverage = value;
    },
  })) {
    const index = examinedEntries++;
    const hint = unityApkMemberHint(entry);
    if (!hint) continue;
    members.push({
      index,
      path: entry.sourcePath ?? entry.path,
      declaredSize: entry.declaredSize,
      encrypted: entry.encrypted,
      ...hint,
    });
    counts[hint.role] = (counts[hint.role] ?? 0) + 1;
    if (hint.abi !== undefined) {
      const roles = libraries.get(hint.abi);
      if (roles) roles.add(hint.role);
      else libraries.set(hint.abi, new Set([hint.role]));
    }
  }
  return {
    coverage,
    examinedEntries,
    counts,
    architectures: Array.from(libraries, ([abi, roles]) => ({
      abi,
      libraries: [...roles],
    })),
    members,
  };
}
