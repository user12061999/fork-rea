import type { AnalysisPartialObservation } from "../domain/analysisErrorBase.js";
import type { UnityObjectSource } from "../domain/analysisView/artifactInventoryView.js";
import { artifactExpansionBudgetBytes } from "../domain/artifactExpansionBudget.js";
import { occurrenceIdForLocation } from "../domain/artifactIdentity.js";
import { Budget } from "../domain/budget.js";
import { UNITY_REPRESENTATION_BYTES } from "../domain/unityfsFormat.js";
import {
  UnityObjectPageProbe,
  type UnityObjectPage,
  type UnityObjectSelection,
} from "../domain/unityObjectPage.js";
import {
  ArtifactFileSource,
  ArtifactReaderFailure,
  abortIfNeeded,
  digestReadableToCompletion,
  normalizeArtifactPath,
  ZipArtifactReader,
  type ArtifactEntry,
  type ArtifactReader,
  type ArtifactResourceOwner,
  type ArtifactResourceScope,
} from "../resources/index.js";
import { UnityBundleCapture } from "./inventory/unityAssetInspection.js";
import { readWithPageResources } from "./recordPageResources.js";
import { UnityFsArtifactReader } from "./UnityFsArtifactReader.js";
import { parseUnityFsHeader } from "./UnityFsStructures.js";
import { readUnityProjectFiles } from "./unityProjectFiles.js";

export interface UnityPageRequest {
  readonly path: string;
  readonly source: UnityObjectSource;
  readonly selection: UnityObjectSelection;
  readonly signal?: AbortSignal | undefined;
  readonly resources?: ArtifactResourceScope | undefined;
}
const changed = () =>
  new ArtifactReaderFailure(
    "integrity",
    "The Unity member identity or object table differs from the selected inventory.",
    { integrityCheck: "inventory-node" },
  );

interface FileSelection {
  readonly path: string;
  readonly occurrenceId: string;
  readonly memberIndex?: number | undefined;
}

async function findEntries(
  reader: ArtifactReader,
  { source, signal }: UnityPageRequest,
  files: readonly FileSelection[],
): Promise<Map<string, ArtifactEntry>> {
  const wanted = new Map(files.map((file) => [file.path, file]));
  const found = new Map<string, ArtifactEntry>();
  const ordinals = new Map<string, number>();
  const nested = source.format === "apk" && reader.format === "unityfs";
  for await (const entry of reader.entries(signal)) {
    const path = nested ? entry.path : normalizeArtifactPath(entry.path);
    const file = wanted.get(path);
    if (file === undefined) continue;
    if (nested) {
      const meta = entry.formatMetadata;
      if (meta?.kind !== "unityfs-entry" || meta.index !== file.memberIndex)
        continue;
      if (
        file.occurrenceId !== source.occurrenceId ||
        (meta.flags & 4) === 0 ||
        meta.source_path !== path
      )
        throw changed();
    } else {
      const ordinal = ordinals.get(path) ?? 0;
      ordinals.set(path, ordinal + 1);
      const id = occurrenceIdForLocation({
        rootArtifactId: source.rootArtifactId,
        logicalPath: path,
        entryKind: entry.kind,
        ...(ordinal === 0 ? {} : { duplicateOrdinal: ordinal }),
      });
      if (id !== file.occurrenceId) continue;
      if (
        reader.format === "unityfs" &&
        (entry.formatMetadata?.kind !== "unityfs-entry" ||
          (entry.formatMetadata.flags & 4) === 0)
      )
        throw changed();
    }
    if (entry.kind !== "file" || entry.encrypted) throw changed();
    found.set(path, entry);
    wanted.delete(path);
    if (wanted.size === 0) return found;
  }
  throw changed();
}

async function readVerified(
  reader: ArtifactReader,
  entry: ArtifactEntry,
  sha256: string,
  probe: UnityObjectPageProbe | UnityBundleCapture,
  signal?: AbortSignal,
) {
  const digest = await digestReadableToCompletion(
    await reader.open(entry, signal),
    signal,
    undefined,
    (chunk) => probe.write(chunk),
  );
  if (digest.sha256 !== sha256) throw changed();
  abortIfNeeded(signal);
  return digest.bytes;
}

async function readBuildObjects(
  reader: ArtifactReader,
  entry: ArtifactEntry,
  request: UnityPageRequest,
): Promise<UnityObjectPage> {
  const { signal, selection, source } = request;
  if (entry.declaredSize === null) throw changed();
  const probe = new UnityObjectPageProbe(entry.declaredSize, selection);
  const size = await readVerified(
    reader,
    entry,
    source.nested?.sha256 ?? source.sha256,
    probe,
    signal,
  );
  const page = probe.finish(size, source.objectCount);
  if (page === undefined) throw changed();
  if (!selection.resolve_external) return page;
  if (source.externalScope === undefined) throw changed();
  const batches = probe.externalTargets(source.externalScope);
  if (batches.length === 0) return page;
  const targets = await findEntries(
    reader,
    request,
    batches.map(({ path, file }) => ({
      path,
      occurrenceId: file.occurrence_id,
      memberIndex: file.member_index,
    })),
  );
  const budget = new Budget(UNITY_REPRESENTATION_BYTES);
  for (const batch of batches) {
    abortIfNeeded(signal);
    const target = targets.get(batch.path)!;
    if (target.declaredSize === null) throw changed();
    const lookup = new UnityObjectPageProbe(target.declaredSize, {
      batch,
      budget,
    });
    const observed = await readVerified(
      reader,
      target,
      batch.file.sha256,
      lookup,
      signal,
    );
    if (!lookup.finishTargets(observed)) throw changed();
  }
  return page;
}

async function readObjects(
  reader: ArtifactReader,
  entry: ArtifactEntry,
  request: UnityPageRequest,
  owners: ArtifactResourceOwner[],
) {
  const page = await readBuildObjects(reader, entry, request);
  const sources = request.selection.project_sources;
  if (!sources || !page.items.some((row) => row.class_id === 114)) return page;
  const { projectOwnerPaths, compareUnityProject } =
    await import("../domain/unityProjectComparison.js");
  const paths = projectOwnerPaths(page);
  let gameObjects = page.items.filter((row) => row.class_id === 1);
  const present = new Set(gameObjects.map((row) => row.path_id));
  const missing = paths.filter((path) => !present.has(path));
  if (missing.length > 0) {
    const additional = await readBuildObjects(reader, entry, {
      ...request,
      selection: {
        offset: 0,
        limit: missing.length,
        class_ids: [1],
        path_ids: missing,
      },
    });
    gameObjects = gameObjects.concat(additional.items);
  }
  const files = await readUnityProjectFiles(sources, owners, request.signal);
  return compareUnityProject(page, gameObjects, sources, files);
}

async function readSelected(
  request: UnityPageRequest,
  owners: ArtifactResourceOwner[],
): Promise<UnityObjectPage> {
  const { signal, source, path } = request;
  const file = new ArtifactFileSource(path, "Unity inventory");
  owners.push({
    kind: "lease",
    resource: path,
    lease: { release: () => file.close() },
  });
  await file.bindSelectedPathSha256(source.rootSha256, signal);
  const admitted = await file.readSelectedPath(signal);
  const root =
    source.format === "apk"
      ? new ZipArtifactReader(
          path,
          "apk",
          undefined,
          admitted,
          source.expandedBytes,
          source.zipMembers,
        )
      : new UnityFsArtifactReader(path, admitted);
  owners.push({ kind: "reader", reader: root, resource: path });
  const entry = (await findEntries(root, request, [source])).get(source.path)!;
  let result: UnityObjectPage;
  if (source.nested === undefined)
    result = await readObjects(root, entry, request, owners);
  else {
    if (entry.declaredSize === null) throw changed();
    const capture = new UnityBundleCapture(entry.declaredSize);
    await readVerified(root, entry, source.sha256, capture, signal);
    const bytes = capture.finish();
    if (bytes === undefined) throw changed();
    const header = parseUnityFsHeader(bytes, bytes.length);
    if (header === undefined) throw changed();
    const nested = new UnityFsArtifactReader({
      bytes,
      header,
      work: new Budget(
        source.expandedBytes ??
          artifactExpansionBudgetBytes(admitted.initial.size),
      ),
    });
    owners.push({ kind: "reader", reader: nested, resource: source.path });
    const selected = await findEntries(nested, request, [
      {
        path: source.nested.path,
        occurrenceId: source.occurrenceId,
        memberIndex: source.nested.index,
      },
    ]);
    result = await readObjects(
      nested,
      selected.get(source.nested.path)!,
      request,
      owners,
    );
  }
  await file.readSelectedPath(signal);
  return result;
}

export const readUnityObjectPage = (
  request: UnityPageRequest,
  observe?: (page: UnityObjectPage) => AnalysisPartialObservation | undefined,
): Promise<UnityObjectPage> =>
  readWithPageResources(
    request.resources,
    (owners) => readSelected(request, owners),
    observe,
  );
