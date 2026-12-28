import { Readable } from "node:stream";
import { expect, it, vi } from "vitest";
import { Budget } from "../../domain/budget.js";
import { UNITY_REPRESENTATION_BYTES } from "../../domain/unityfsFormat.js";
import type { ArtifactReader, ArtifactEntry } from "../../resources/index.js";
import { lz4LiteralBlock } from "../../../tests/fixtures/lz4LiteralBlock.js";
import { buildUnityFs } from "../../../tests/fixtures/unityfs.js";
import { unitySceneFixture } from "../../../tests/fixtures/unitySerializedFile.js";
import { UnityFsArtifactReader } from "../UnityFsArtifactReader.js";
import { scanReader } from "./scanReader.js";
import {
  UnityBundleCapture,
  unityMemberProbe,
} from "./unityAssetInspection.js";

const member: ArtifactEntry = {
  kind: "file",
  path: "assets/no-extension",
  declaredSize: null,
  compressedSize: null,
  executable: false,
  encrypted: false,
  byteOffset: null,
  declaredIntegrity: null,
  unpacked: false,
  limitations: [],
  adapterKey: "test",
};
const contents = [{ path: "level0", flags: 4, data: unitySceneFixture() }];
const bundle = buildUnityFs(contents, { blockSize: 64 });
const readerFor = (bytes: Buffer): ArtifactReader => ({
  format: "apk",
  async *entries(_signal, options) {
    yield { ...member, declaredSize: bytes.length };
    options?.onCoverage?.({ status: "complete", limitations: [] });
  },
  async open() {
    return Readable.from([
      bytes.subarray(0, 3),
      bytes.subarray(3, 6),
      bytes.subarray(6),
    ]);
  },
  async close() {},
  provenance: () => [],
});

it("collects only a complete UnityFS member across split signatures within the source allowance", () => {
  const capture = new UnityBundleCapture(bundle.length);
  for (let i = 0; i < bundle.length; i++)
    capture.write(bundle.subarray(i, i + 1));
  expect(capture.finish()).toEqual(bundle);
  const excess = new UnityBundleCapture(UNITY_REPRESENTATION_BYTES + 1);
  excess.write(bundle);
  expect(excess.finish()).toBeUndefined();
  for (const data of [
    Buffer.alloc(bundle.length),
    bundle.subarray(0, -1),
    Buffer.concat([bundle, Buffer.from([0])]),
  ]) {
    const other = new UnityBundleCapture(bundle.length);
    other.write(data);
    expect(other.finish()).toBeUndefined();
  }
});

it.each(["bounded-acquisition", "expansion", "representation", "encrypted"])(
  "preserves the outer hash and unknown member coverage for %s",
  async (scenario) => {
    const bytes =
      scenario === "encrypted"
        ? buildUnityFs(contents, { flags: 0x400 | 0x40 | 3 })
        : bundle;
    const reader = readerFor(bytes);
    const owned = [reader];
    const open = vi.spyOn(UnityFsArtifactReader.prototype, "open");
    try {
      if (scenario === "representation") {
        const probe = unityMemberProbe(
          "apk",
          member.path,
          { ...member, declaredSize: bytes.length },
          {
            unityClassBudget: new Budget(1),
            ownedReaders: owned,
            unityWork: new Budget(4096),
            signal: undefined,
          },
        );
        probe.write(bytes);
        expect(await probe.finish(bytes, bytes.length)).toMatchObject({
          kind: "unityfs-header",
          bundle: {
            directory_status: "unknown",
            failure: { reason: "limit" },
            members: [],
          },
        });
      } else {
        const result = await scanReader(
          reader,
          owned,
          undefined,
          "fail",
          undefined,
          scenario === "bounded-acquisition"
            ? { maximumEntries: 1, maximumBytes: bytes.length }
            : undefined,
          undefined,
          scenario === "expansion" ? 1 : undefined,
        );
        expect(result.occurrences[0]).toMatchObject({
          hash_status: "verified",
          unity_asset: {
            kind: "unityfs-header",
            bundle: {
              directory_status: "unknown",
              failure: {
                reason: scenario === "encrypted" ? "unsupported" : "limit",
              },
              members: [],
            },
          },
        });
        expect(result.traversal.status).toBe("complete");
      }
      expect(open).not.toHaveBeenCalled();
      expect(owned).toEqual([reader]);
    } finally {
      open.mockRestore();
    }
  },
);

it("keeps a readable sibling after a malformed compressed member and does not claim the failed digest", async () => {
  const data = unitySceneFixture();
  let block = 0;
  const bytes = buildUnityFs(
    [
      { path: "bad", data, flags: 4 },
      { path: "good", data, flags: 4 },
    ],
    {
      blockSize: data.length,
      encodeBlock: (chunk) =>
        block++ === 0 ? Buffer.from([0, 0]) : lz4LiteralBlock(chunk),
    },
  );
  const reader = readerFor(bytes);
  const result = await scanReader(reader, [reader]);
  const asset = result.occurrences[0]?.unity_asset;
  if (asset?.kind !== "unityfs-header") throw new Error("Expected bundle");
  expect(asset.bundle?.members).toMatchObject([
    { inspection: { kind: "unresolved", reason: "malformed" } },
    { inspection: { kind: "serialized-file", objects: { total: 4 } } },
  ]);
  expect(asset.bundle?.members[0]).not.toHaveProperty("sha256");
});

it("joins cancelled nested reads and retains the reader if final cleanup fails", async () => {
  const reader = readerFor(bundle);
  const owned = [reader];
  const controller = new AbortController();
  const actual = UnityFsArtifactReader.prototype.open;
  const open = vi
    .spyOn(UnityFsArtifactReader.prototype, "open")
    .mockImplementationOnce(async function (
      this: UnityFsArtifactReader,
      entry,
      signal,
    ) {
      const stream = await actual.call(this, entry, signal);
      controller.abort("stopped");
      return stream;
    });
  const close = vi
    .spyOn(UnityFsArtifactReader.prototype, "close")
    .mockRejectedValueOnce(new Error("close rejected"));
  try {
    await expect(
      scanReader(reader, owned, controller.signal),
    ).rejects.toMatchObject({
      reason: "cancelled",
      cleanup: { reason: "close rejected" },
    });
    expect(owned).toHaveLength(2);
  } finally {
    open.mockRestore();
    close.mockRestore();
    await owned[1]?.close();
  }
});
