import { unityAssetHint } from "../../domain/android/apkMemberPaths.js";
import type { Budget } from "../../domain/budget.js";
import {
  UNITYFS_SIGNATURE,
  UNITY_REPRESENTATION_BYTES,
} from "../../domain/unityfsFormat.js";
import {
  unityInspectionIssue,
  type UnityAsset,
  type UnityBundleInspection,
} from "../../domain/unityAsset.js";
import { serializedInventoryProbe } from "../../domain/unityBuildSettings.js";
import {
  abortIfNeeded,
  ArtifactReaderFailure,
  digestReadableToCompletion,
  type ArtifactEntry,
  type ArtifactReader,
} from "../../resources/index.js";
import {
  UnityFsArtifactReader,
  UnityFsMemberUnavailable,
} from "../UnityFsArtifactReader.js";
import {
  parseUnityFsHeader,
  type UnityFsHeader,
} from "../UnityFsStructures.js";

type Issue = NonNullable<UnityBundleInspection["failure"]>;

function inspectionFailure(cause: unknown): Issue {
  if (
    !(cause instanceof ArtifactReaderFailure) ||
    cause.cleanup !== undefined ||
    cause.cancellation !== undefined ||
    (cause.cleanupLeases?.length ?? 0) > 0
  )
    throw cause;
  if (cause.parseFailure !== undefined)
    return unityInspectionIssue(cause.parseFailure);
  if (cause instanceof UnityFsMemberUnavailable)
    return { reason: cause.reasonKind, detail: cause.limitation };
  if (cause.reason === "limit")
    return { reason: "limit", detail: cause.message };
  if (cause.reason === "unavailable")
    return { reason: "unsupported", detail: cause.message };
  throw cause;
}

export class UnityBundleCapture {
  #seen = 0;
  #matches = true;
  #bytes: Buffer | undefined;
  constructor(private readonly size: number) {}

  write(chunk: Buffer): void {
    if (
      !this.#matches ||
      this.size > UNITY_REPRESENTATION_BYTES ||
      this.size < UNITYFS_SIGNATURE.length
    )
      return;
    const start = this.#seen;
    this.#seen += chunk.length;
    if (this.#seen > this.size) {
      this.#matches = false;
      this.#bytes = undefined;
      return;
    }
    if (this.#bytes === undefined) {
      const length = Math.min(UNITYFS_SIGNATURE.length - start, chunk.length);
      if (
        !chunk
          .subarray(0, length)
          .equals(UNITYFS_SIGNATURE.subarray(start, start + length))
      ) {
        this.#matches = false;
        return;
      }
      if (this.#seen < UNITYFS_SIGNATURE.length) return;
      this.#bytes = Buffer.alloc(this.size);
      UNITYFS_SIGNATURE.copy(this.#bytes);
    }
    chunk.copy(this.#bytes, start);
  }

  finish(): Buffer | undefined {
    return this.#seen === this.size ? this.#bytes : undefined;
  }
}

const unknownBundle = (failure: Issue): UnityBundleInspection => ({
  directory_status: "unknown",
  block_count: null,
  node_count: null,
  limitations: [],
  members: [],
  failure,
});

interface UnityScan {
  readonly unityClassBudget: Budget;
  readonly unityWork: Budget | undefined;
  readonly ownedReaders: ArtifactReader[];
  readonly signal: AbortSignal | undefined;
}

async function inspectSerializedMember(
  reader: UnityFsArtifactReader,
  entry: ArtifactEntry,
  member: UnityBundleInspection["members"][number],
  { signal, unityClassBudget }: UnityScan,
) {
  const probe = serializedInventoryProbe(member.size, member.path);
  try {
    const digest = await digestReadableToCompletion(
      await reader.open(entry, signal),
      signal,
      undefined,
      (chunk) => probe.write(chunk),
    );
    abortIfNeeded(signal);
    member.sha256 = digest.sha256;
    member.inspection = probe.finish(digest.bytes, unityClassBudget);
  } catch (cause) {
    abortIfNeeded(signal);
    member.inspection = { kind: "unresolved", ...inspectionFailure(cause) };
  }
}

async function inspectNestedBundle(
  header: UnityFsHeader,
  capture: UnityBundleCapture | undefined,
  context: UnityScan,
): Promise<UnityBundleInspection> {
  const {
    unityClassBudget: budget,
    unityWork: work,
    ownedReaders: owned,
    signal,
  } = context;
  if (header.layout.status !== "available")
    return unknownBundle({
      reason: "unsupported",
      detail: `UnityFS directory is ${header.layout.status}. Member identities remain unknown.`,
    });
  if (work === undefined)
    return unknownBundle({
      reason: "limit",
      detail:
        "This bounded acquisition only inspects the UnityFS header. Use inspect_artifact for bundle members.",
    });
  const bytes = capture?.finish();
  if (bytes === undefined)
    return unknownBundle({
      reason: "limit",
      detail:
        "The embedded UnityFS source is unavailable within the 64 MiB member buffer. Extract and inspect the bundle separately. This buffer has no runtime override.",
    });
  const reader = new UnityFsArtifactReader({ bytes, header, work });
  owned.push(reader);
  const result: UnityBundleInspection = {
    directory_status: "unknown",
    block_count: null,
    node_count: null,
    members: [],
    limitations: [],
  };
  let failure: { cause: unknown } | undefined;
  try {
    for await (const entry of reader.entries(signal, {
      onCoverage: (coverage) => {
        result.directory_status = coverage.status;
        result.limitations.push(...coverage.limitations);
      },
    })) {
      const meta = entry.formatMetadata;
      if (meta?.kind !== "unityfs-entry" || entry.declaredSize === null)
        throw new ArtifactReaderFailure(
          "integrity",
          "Missing UnityFS directory entry identity",
          { integrityCheck: "entry-metadata" },
        );
      if (!budget.tryCharge(2048 + 24 * Buffer.byteLength(entry.path))) {
        result.failure = {
          reason: "limit",
          detail: `Unity members and class summaries exceed the ${String(budget.maximum)}-byte inventory representation budget. Inspect this bundle separately.`,
        };
        break;
      }
      const member: UnityBundleInspection["members"][number] = {
        index: meta.index,
        path: meta.source_path,
        offset: meta.declared_offset,
        size: entry.declaredSize,
        flags: meta.flags,
      };
      result.members.push(member);
      if (!isSerializedNode(entry)) continue;
      await inspectSerializedMember(reader, entry, member, context);
    }
    result.block_count = reader.formatMetadata()?.block_count ?? null;
    if (result.failure === undefined) result.node_count = result.members.length;
  } catch (cause) {
    failure = { cause };
  }
  try {
    await reader.close();
    owned.pop();
  } catch (cause) {
    throw ArtifactReaderFailure.withCleanup(
      failure?.cause ?? cause,
      ArtifactReaderFailure.cleanupObservation(
        cause,
        "embedded UnityFS reader",
      ),
    );
  }
  abortIfNeeded(signal);
  if (failure !== undefined) result.failure = inspectionFailure(failure.cause);
  return result;
}

const isSerializedNode = (entry: ArtifactEntry) =>
  entry.kind === "file" &&
  entry.formatMetadata?.kind === "unityfs-entry" &&
  (entry.formatMetadata.flags & 4) !== 0;

export function unityMemberProbe(
  format: "apk" | "unityfs",
  path: string,
  entry: ArtifactEntry,
  context: UnityScan,
) {
  const role = format === "apk" ? unityAssetHint(path)?.role : undefined;
  const serialized =
    role === "scene-candidate" ||
    role === "serialized-file-candidate" ||
    isSerializedNode(entry);
  const probe =
    serialized && entry.declaredSize !== null
      ? serializedInventoryProbe(entry.declaredSize, path)
      : undefined;
  const capture =
    format === "apk" &&
    context.unityWork !== undefined &&
    entry.declaredSize !== null
      ? new UnityBundleCapture(entry.declaredSize)
      : undefined;
  return {
    write(chunk: Buffer) {
      probe?.write(chunk);
      capture?.write(chunk);
    },
    async finish(
      prefix: Buffer,
      size: number,
    ): Promise<UnityAsset | undefined> {
      if (format === "apk") {
        let header: UnityFsHeader | undefined;
        try {
          header = parseUnityFsHeader(prefix, size);
        } catch (cause) {
          return { kind: "unresolved", ...inspectionFailure(cause) };
        }
        if (header !== undefined)
          return {
            kind: "unityfs-header",
            format_version: header.formatVersion,
            engine_version: header.engineVersion,
            player_version: header.playerVersion,
            declared_size: header.declaredSize,
            flags: header.flags,
            layout_status: header.layout.status,
            bundle: await inspectNestedBundle(header, capture, context),
          };
        if (role === "bundle-candidate")
          return {
            kind: "unresolved",
            reason: "unrecognized",
            detail: "No UnityFS signature was observed.",
          };
      }
      return probe?.finish(size, context.unityClassBudget);
    },
  };
}
