import { readerCoverageFromLimitations } from "./ArtifactTraversalObservation.js";
import { ArtifactPreparation } from "./ArtifactPreparation.js";
import { Budget } from "../domain/budget.js";
import { artifactExpansionBudgetBytes } from "../domain/artifactExpansionBudget.js";
import { bufferByteSource, type ByteSource } from "../domain/byteSource.js";
import { createHash } from "node:crypto";
import { setImmediate } from "node:timers/promises";
import type { Readable } from "node:stream";
import {
  ArtifactEntryContentUnavailable,
  ArtifactReaderFailure,
  copyArtifactEntry,
  assertProducedEntry,
  type ArtifactEntry,
  type ArtifactReader,
  type ArtifactTraversalOptions,
  ArtifactResourceScope,
  assertArtifactReadActive,
  ArtifactFileSource,
} from "../resources/index.js";
import { OwnedAsyncArtifactStreams } from "./OwnedAsyncArtifactStreams.js";
import {
  artifactFileByteSource,
  readExactArtifactSource,
} from "./ArtifactFileRange.js";
import type { ArtifactFormatMetadata } from "../domain/artifactFormatMetadata.js";
import type { UnityFsMetadata } from "../domain/formatMetadata/packageAndGameMetadata.js";
import type { StableRegularFileDescriptor } from "../filesystem/RegularFile.js";
import { UNITYFS_COMPRESSION_NONE } from "../domain/unityfsFormat.js";
import {
  decodeUnityFsCompressedBlock,
  readUnityFsBlocksInfo,
  readUnityFsHeader,
  UNITYFS_BLOCK_DECODED_BUDGET_BYTES,
  UNITYFS_BLOCK_ENCODED_BUDGET_BYTES,
  unityFsBlockCodec,
  unityFsFormatFailure,
  type UnityFsHeader,
  type UnityFsBlock,
  type UnityFsNode,
} from "./UnityFsStructures.js";
import { partitionPoint } from "../kernel/partitionPoint.js";

const CHUNK_BYTES = 64 * 1024;

type UnityFsEntry = ArtifactEntry & {
  readonly declaredSize: number;
  readonly formatMetadata: Extract<
    ArtifactFormatMetadata,
    { kind: "unityfs-entry" }
  >;
};
interface EmbeddedUnityFs {
  readonly bytes: Buffer;
  readonly header: UnityFsHeader;
  readonly work: Budget;
}
interface UnityFsEntryState {
  readonly entry: UnityFsEntry;
  readonly firstBlock: number;
  readonly lastBlock: number;
  readonly unavailableBlock: UnityFsBlock | undefined;
}

export class UnityFsArtifactReader implements ArtifactReader {
  readonly format = "unityfs" as const;
  readonly #scope = new ArtifactResourceScope();
  #entries = new Map<string, UnityFsEntryState>();
  readonly #streams = new OwnedAsyncArtifactStreams(
    this.#scope,
    "UnityFS",
    CHUNK_BYTES,
  );
  #source: ArtifactFileSource | EmbeddedUnityFs | undefined;
  readonly #preparation = new ArtifactPreparation(
    (signal) => this.#prepare(signal),
    (signal) => this.#assertOpen(signal),
  );
  #header: UnityFsMetadata | undefined;
  #blocks: readonly UnityFsBlock[] = [];
  #coverageLimitations: readonly string[] = [];
  #dataStart = 0;
  #decodeBytes = new Budget(0);
  #readOperations = new Budget(0);
  #cachedBlock: { readonly index: number; readonly bytes: Buffer } | undefined;
  #closing = false;

  constructor(
    path: string | EmbeddedUnityFs,
    admitted?: StableRegularFileDescriptor,
  ) {
    this.#source =
      typeof path === "string"
        ? new ArtifactFileSource(path, "UnityFS bundle", admitted)
        : path;
  }

  async #readSource(signal?: AbortSignal): Promise<ByteSource> {
    this.#assertOpen(signal);
    const source = this.#source!;
    if (!(source instanceof ArtifactFileSource))
      return bufferByteSource(source.bytes);
    const { handle, initial } = await source.read(signal);
    return artifactFileByteSource(handle, initial.size, signal);
  }

  #chargeNestedWork(bytes: number): void {
    const source = this.#source;
    if (source === undefined || source instanceof ArtifactFileSource) return;
    source.work.charge(
      bytes,
      () =>
        new ArtifactReaderFailure(
          "limit",
          `Nested UnityFS reads exceed the APK's ${String(source.work.maximum)}-byte plaintext-work allowance. Inspect this bundle separately.`,
          { boundary: "capacity" },
        ),
    );
  }

  formatMetadata(): UnityFsMetadata | undefined {
    return this.#header === undefined ? undefined : { ...this.#header };
  }

  async prepareContainer(
    expectedSha256: string,
    signal?: AbortSignal,
  ): Promise<void> {
    await this.#scope.run(async () => {
      this.#assertOpen(signal);
      const source = this.#source!;
      if (source instanceof ArtifactFileSource)
        await source.bindSha256(expectedSha256, signal);
      else if (
        createHash("sha256").update(source.bytes).digest("hex") !==
        expectedSha256
      )
        throw new ArtifactReaderFailure(
          "integrity",
          "UnityFS member differs from its verified bytes",
          { integrityCheck: "container-identity" },
        );
    });
  }

  async *entries(
    signal?: AbortSignal,
    options?: ArtifactTraversalOptions,
  ): AsyncIterable<ArtifactEntry> {
    const initial = await this.#scope.run(async () => {
      this.#assertOpen(signal);
      await this.#preparation.run(signal);
      return this.#readSource(signal);
    });
    this.#assertOpen(signal);
    const bundleEnd = this.#header?.declared_size;
    const trailingBytes =
      bundleEnd === undefined ? 0 : initial.size - bundleEnd;
    const trailing =
      trailingBytes > 0
        ? [
            `${String(trailingBytes)} byte(s) after the declared UnityFS bundle, starting at offset ${String(bundleEnd)}, were not exposed as entries.`,
          ]
        : [];
    if (this.#header?.directory_status !== "available") {
      options?.onCoverage?.({
        status: "unknown",
        limitations: [
          this.#header?.directory_status === "encrypted"
            ? "UnityFS bundle declares asset-bundle encryption; member identities and contents remain unknown."
            : this.#header?.directory_status === "unsupported-layout"
              ? "UnityFS producer revision does not establish alignment or flag semantics; member identities remain unknown."
              : "UnityFS blocks-and-directory table uses an unsupported compression; member identities remain unknown.",
          ...trailing,
        ],
      });
      this.#assertOpen(signal);
      return;
    }
    let index = 0;
    for (const { entry } of this.#entries.values()) {
      if (index++ % 256 === 0) await setImmediate();
      this.#assertOpen(signal);
      yield copyArtifactEntry(entry);
    }
    // A close while paused at yield must not turn a cleared map into completion.
    this.#assertOpen(signal);
    options?.onCoverage?.(
      readerCoverageFromLimitations([
        ...this.#coverageLimitations,
        ...trailing,
      ]),
    );
  }

  async open(entry: ArtifactEntry, signal?: AbortSignal): Promise<Readable> {
    return this.#scope.run(async () => {
      this.#assertOpen(signal);
      const state = this.#entries.get(entry.adapterKey);
      assertProducedEntry(
        entry,
        state?.entry,
        "UnityFS entry does not match its owning inventory",
      );
      const source = await this.#readSource(signal);
      this.#assertOpen(signal);
      if (state.entry.kind !== "file")
        throw new ArtifactReaderFailure(
          "unavailable",
          "UnityFS directory entries have no file contents",
        );
      if (state.unavailableBlock !== undefined)
        throw unavailableMember(state.entry, state.unavailableBlock);
      return this.#streams.open(signal, (active) =>
        this.#memberChunks(source, state, active),
      );
    });
  }

  async close(): Promise<void> {
    this.#closing = true;
    this.#streams.close();
    await this.#scope.close();
    if (this.#source instanceof ArtifactFileSource) await this.#source.close();
    this.#source = undefined;
    this.#entries.clear();
    this.#blocks = [];
    this.#coverageLimitations = [];
    this.#cachedBlock = undefined;
  }

  provenance(): readonly [] {
    return [];
  }

  #assertOpen(signal?: AbortSignal): void {
    assertArtifactReadActive(signal);
    if (this.#closing)
      throw new ArtifactReaderFailure(
        "unavailable",
        "UnityFS reader is closed",
      );
  }

  async #prepare(signal?: AbortSignal): Promise<void> {
    const source = await this.#readSource(signal);
    const header =
      this.#source instanceof ArtifactFileSource
        ? await readUnityFsHeader(source, signal)
        : this.#source?.header;
    if (header === undefined)
      throw unityFsFormatFailure("no complete UnityFS header");
    const status = header.layout.status;
    const metadata: UnityFsMetadata = {
      kind: "unityfs",
      signature: "UnityFS",
      format_version: header.formatVersion,
      player_version: header.playerVersion,
      engine_version: header.engineVersion,
      declared_size: header.declaredSize,
      flags: header.flags,
      blocks_info_compressed_size: header.compressedBlocksInfoSize,
      blocks_info_uncompressed_size: header.uncompressedBlocksInfoSize,
      blocks_info_at_end: header.blocksInfoAtEnd,
      data_start: null,
      block_count: null,
      data_hash: null,
      directory_status: status,
    };
    if (status !== "available") {
      await this.#readSource(signal);
      this.#assertOpen(signal);
      this.#header = metadata;
      this.#coverageLimitations = [];
      return;
    }
    this.#chargeNestedWork(header.uncompressedBlocksInfoSize);
    const { dataHash, blocks, nodes, dataStart, limitations } =
      await readUnityFsBlocksInfo(source, header, signal);
    const budget = artifactExpansionBudgetBytes(header.declaredSize);
    let streamBytes = 0n;
    for (const block of blocks) {
      streamBytes += BigInt(block.uncompressedSize);
      if (streamBytes > BigInt(budget))
        throw expansionLimit("declared virtual stream", streamBytes, budget);
    }
    const preparedMetadata: UnityFsMetadata = {
      ...metadata,
      data_hash: dataHash,
      block_count: blocks.length,
      data_start: dataStart,
    };
    const readableBlocks = blocks.filter((block) => block.uncompressedSize > 0);
    const registered = await this.#registerNodes(
      nodes,
      readableBlocks,
      budget,
      signal,
    );
    await this.#readSource(signal);
    this.#assertOpen(signal);
    this.#header = preparedMetadata;
    this.#coverageLimitations = limitations;
    this.#dataStart = dataStart;
    this.#blocks = readableBlocks;
    this.#decodeBytes = new Budget(budget);
    this.#entries = registered.entries;
    this.#readOperations = new Budget(registered.remainingReadOperations);
  }

  async #registerNodes(
    nodes: readonly UnityFsNode[],
    blocks: readonly UnityFsBlock[],
    budget: number,
    signal?: AbortSignal,
  ): Promise<{
    entries: Map<string, UnityFsEntryState>;
    remainingReadOperations: number;
  }> {
    const entries = new Map<string, UnityFsEntryState>();
    let readableBytes = 0n;
    for (let index = 0; index < nodes.length; index++) {
      if (index % 256 === 0) await setImmediate();
      this.#assertOpen(signal);
      const node = nodes[index]!;
      const firstBlock =
        node.size === 0 ? -1 : blockEndingAfter(blocks, node.offset);
      const lastBlock =
        node.size === 0
          ? -1
          : blockEndingAfter(blocks, node.offset + node.size - 1);
      if (node.size !== 0 && (firstBlock < 0 || lastBlock < firstBlock))
        throw unityFsFormatFailure("member has no block range");
      const unavailable = firstUnavailableBlock(blocks, firstBlock, lastBlock);
      const kind =
        (node.flags & 1) !== 0 ? ("directory" as const) : ("file" as const);
      if (kind === "file" && unavailable === undefined) {
        readableBytes += BigInt(node.size);
        if (readableBytes > BigInt(budget))
          throw expansionLimit(
            "readable members including aliases",
            readableBytes,
            budget,
          );
      }
      const adapterKey = `unityfs-entry:${String(index)}`;
      const entry = {
        path: node.path,
        sourcePath: node.path,
        kind,
        declaredSize: node.size,
        compressedSize: null,
        executable: false,
        encrypted: false,
        byteOffset: null,
        declaredIntegrity: null,
        unpacked: false,
        limitations: [],
        adapterKey,
        formatMetadata: {
          kind: "unityfs-entry",
          index,
          source_path: node.path,
          declared_offset: node.offset,
          flags: node.flags,
        },
      } satisfies UnityFsEntry;
      entries.set(adapterKey, {
        entry,
        firstBlock,
        lastBlock,
        unavailableBlock: unavailable,
      });
    }
    const remainingReadOperations =
      4 *
      Math.max(
        1024,
        blocks.length +
          nodes.length +
          Math.ceil(Number(readableBytes) / CHUNK_BYTES),
      );
    return { entries, remainingReadOperations };
  }

  async *#memberChunks(
    source: ByteSource,
    state: UnityFsEntryState,
    signal: AbortSignal,
  ): AsyncGenerator<Buffer> {
    const start = state.entry.formatMetadata.declared_offset;
    const end = start + state.entry.declaredSize;
    this.#chargeNestedWork(state.entry.declaredSize);
    let delivered = 0,
      chunks = 0;
    for (
      let index = state.firstBlock;
      state.entry.declaredSize > 0 && index <= state.lastBlock;
      index++
    ) {
      this.#assertOpen(signal);
      const block = this.#blocks[index]!;
      const first = Math.max(start - block.streamStart, 0);
      const last = Math.min(end - block.streamStart, block.uncompressedSize);
      if (last <= first) continue;
      const plain =
        block.compression === UNITYFS_COMPRESSION_NONE
          ? undefined
          : await this.#decodedBlock(source, index, signal);
      for (let offset = first; offset < last; offset += CHUNK_BYTES) {
        if (chunks++ % 64 === 0) await setImmediate();
        this.#assertOpen(signal);
        const size = Math.min(CHUNK_BYTES, last - offset);
        if (plain === undefined) this.#reserveMemberRead();
        const chunk =
          plain === undefined
            ? await readExactArtifactSource(
                "unityfs",
                source,
                this.#dataStart + block.compressedStart + offset,
                size,
                this.#dataStart + block.compressedStart + block.compressedSize,
                signal,
              )
            : Buffer.from(plain.subarray(offset, offset + size));
        delivered += chunk.length;
        yield plain === undefined &&
        !(this.#source instanceof ArtifactFileSource)
          ? Buffer.from(chunk)
          : chunk;
      }
    }
    if (delivered !== state.entry.declaredSize)
      throw unityFsFormatFailure("member ended before its declared size");
    await this.#readSource(signal);
  }

  async #decodedBlock(
    source: ByteSource,
    index: number,
    signal: AbortSignal,
  ): Promise<Buffer> {
    if (this.#cachedBlock?.index === index) return this.#cachedBlock.bytes;
    const block = this.#blocks[index]!;
    const exhausted = () =>
      expansionLimit(
        "cumulative block decoding",
        BigInt(block.uncompressedSize),
        this.#decodeBytes.remaining,
      );
    if (block.uncompressedSize > this.#decodeBytes.remaining) throw exhausted();
    this.#reserveMemberRead();
    this.#decodeBytes.charge(block.uncompressedSize, exhausted);
    this.#chargeNestedWork(block.uncompressedSize);
    const encoded = await readExactArtifactSource(
      "unityfs",
      source,
      this.#dataStart + block.compressedStart,
      block.compressedSize,
      this.#dataStart + block.compressedStart + block.compressedSize,
      signal,
    );
    const bytes = await decodeUnityFsCompressedBlock(
      unityFsBlockCodec(block.compression)!,
      encoded,
      block.uncompressedSize,
      signal,
    );
    this.#assertOpen(signal);
    this.#cachedBlock = { index, bytes };
    return bytes;
  }

  #reserveMemberRead(): void {
    if (!this.#readOperations.tryCharge(1))
      throw new ArtifactReaderFailure(
        "limit",
        "UnityFS exceeds its directory-and-chunk I/O work budget",
        { boundary: "capacity" },
      );
  }
}

const expansionLimit = (
  stage: string,
  bytes: bigint,
  budget: number,
): ArtifactReaderFailure =>
  new ArtifactReaderFailure(
    "limit",
    `UnityFS ${stage} requires ${String(bytes)} bytes, exceeding the ${String(budget)}-byte plaintext-work budget`,
  );

const blockEndingAfter = (
  blocks: readonly UnityFsBlock[],
  offset: number,
): number => {
  const low = partitionPoint(blocks.length, (middle) => {
    const block = blocks[middle]!;
    return block.streamStart + block.uncompressedSize <= offset;
  });
  return low < blocks.length ? low : -1;
};

const budgetRefusal = (
  index: string,
  compression: string,
  block: UnityFsBlock,
): readonly [string, string] => {
  const [side, declared, budget] =
    block.unavailable === "encoded-budget"
      ? ["encoded", block.compressedSize, UNITYFS_BLOCK_ENCODED_BUDGET_BYTES]
      : ["decoded", block.uncompressedSize, UNITYFS_BLOCK_DECODED_BUDGET_BYTES];
  return [
    `UnityFS directory entry ${index} lies in a compressed block of ${String(declared)} ${side} bytes, above the ${String(budget)}-byte per-block ${side} budget`,
    `UnityFS member lies in a compression ${compression} block above the ${String(budget)}-byte per-block ${side} budget; this release has no override, and no content hash or child artifact was produced.`,
  ];
};

export class UnityFsMemberUnavailable extends ArtifactEntryContentUnavailable {
  constructor(
    message: string,
    limitation: string,
    readonly reasonKind: "limit" | "unsupported",
  ) {
    super(message, limitation, {
      traversal: { status: "unknown", limitations: [limitation] },
    });
  }
}

const unavailableMember = (
  entry: UnityFsEntry,
  block: UnityFsBlock,
): ArtifactEntryContentUnavailable => {
  const index = String(entry.formatMetadata.index);
  const compression = String(block.compression);
  const [message, limitation] =
    block.unavailable === "unsupported-compression"
      ? [
          `UnityFS directory entry ${index} requires unsupported compression ${compression}`,
          `UnityFS member compression ${compression} is unsupported; no content hash or child artifact was produced.`,
        ]
      : budgetRefusal(index, compression, block);
  return new UnityFsMemberUnavailable(
    message,
    limitation,
    block.unavailable === "unsupported-compression" ? "unsupported" : "limit",
  );
};

const firstUnavailableBlock = (
  blocks: readonly UnityFsBlock[],
  first: number,
  last: number,
): UnityFsBlock | undefined => {
  if (first < 0) return undefined;
  const before = first === 0 ? 0 : blocks[first - 1]!.unavailableCount;
  if (blocks[last]!.unavailableCount === before) return undefined;
  const index =
    first +
    partitionPoint(
      last - first,
      (offset) => !(blocks[first + offset]!.unavailableCount > before),
    );
  return blocks[index];
};
