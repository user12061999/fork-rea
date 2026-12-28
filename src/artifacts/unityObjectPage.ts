import type { AnalysisPartialObservation } from "../domain/analysisErrorBase.js";
import type { UnityObjectSource } from "../domain/analysisView/artifactInventoryView.js";
import { artifactExpansionBudgetBytes } from "../domain/artifactExpansionBudget.js";
import { occurrenceIdForLocation } from "../domain/artifactIdentity.js";
import { Budget } from "../domain/budget.js";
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

async function findOccurrence(
  reader: ArtifactReader,
  { source, signal }: UnityPageRequest,
): Promise<ArtifactEntry> {
  let ordinal = 0;
  for await (const entry of reader.entries(signal)) {
    if (normalizeArtifactPath(entry.path) !== source.path) continue;
    const id = occurrenceIdForLocation({
      rootArtifactId: source.rootArtifactId,
      logicalPath: source.path,
      entryKind: entry.kind,
      ...(ordinal === 0 ? {} : { duplicateOrdinal: ordinal }),
    });
    ordinal++;
    if (id === source.occurrenceId && entry.kind === "file" && !entry.encrypted)
      return entry;
  }
  throw changed();
}

async function readObjects(
  reader: ArtifactReader,
  entry: ArtifactEntry,
  request: UnityPageRequest,
): Promise<UnityObjectPage> {
  const { signal, selection, source } = request;
  if (entry.declaredSize === null) throw changed();
  const probe = new UnityObjectPageProbe(entry.declaredSize, selection);
  const digest = await digestReadableToCompletion(
    await reader.open(entry, signal),
    signal,
    undefined,
    (chunk) => probe.write(chunk),
  );
  if (digest.sha256 !== (source.nested?.sha256 ?? source.sha256))
    throw changed();
  abortIfNeeded(signal);
  const page = probe.finish(digest.bytes, source.objectCount);
  if (page === undefined) throw changed();
  return page;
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
  const entry = await findOccurrence(root, request);
  let result: UnityObjectPage;
  if (source.nested === undefined)
    result = await readObjects(root, entry, request);
  else {
    if (entry.declaredSize === null) throw changed();
    const capture = new UnityBundleCapture(entry.declaredSize);
    const digest = await digestReadableToCompletion(
      await root.open(entry, signal),
      signal,
      undefined,
      (chunk) => capture.write(chunk),
    );
    if (digest.sha256 !== source.sha256) throw changed();
    abortIfNeeded(signal);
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
    let selected: ArtifactEntry | undefined;
    for await (const member of nested.entries(signal)) {
      const meta = member.formatMetadata;
      if (meta?.kind !== "unityfs-entry" || meta.index !== source.nested.index)
        continue;
      if (
        member.kind !== "file" ||
        (meta.flags & 4) === 0 ||
        meta.source_path !== source.nested.path
      )
        throw changed();
      selected = member;
      break;
    }
    if (selected === undefined) throw changed();
    result = await readObjects(nested, selected, request);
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
