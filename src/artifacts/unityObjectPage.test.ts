import { createHash } from "node:crypto";
import { expect, it, vi } from "vitest";
import { buildUnityFs } from "../../tests/fixtures/unityfs.js";
import { unitySceneFixture } from "../../tests/fixtures/unitySerializedFile.js";
import { createTestTempFile } from "../../tests/fixtures/temporaryDirectory.js";
import {
  artifactIdForContent,
  occurrenceIdForLocation,
} from "../domain/artifactIdentity.js";
import {
  ArtifactResourceScope,
  ArtifactFileSource,
} from "../resources/index.js";
import { UnityFsArtifactReader } from "./UnityFsArtifactReader.js";
import {
  readUnityObjectPage,
  type UnityPageRequest,
} from "./unityObjectPage.js";

const sha = (data: Buffer) => createHash("sha256").update(data).digest("hex");
async function request(): Promise<UnityPageRequest> {
  const data = unitySceneFixture();
  const bytes = buildUnityFs([{ path: "level0", flags: 4, data }]);
  const path = await createTestTempFile(
    "rea-unity-objects-",
    "game.bundle",
    bytes,
  );
  const rootSha256 = sha(bytes);
  const rootArtifactId = artifactIdForContent(rootSha256);
  return {
    path,
    selection: { offset: 0, limit: 1 },
    source: {
      rootSha256,
      rootArtifactId,
      format: "unityfs",
      path: "level0",
      sha256: sha(data),
      objectCount: 4,
      nested: undefined,
      expandedBytes: undefined,
      zipMembers: undefined,
      occurrenceId: occurrenceIdForLocation({
        rootArtifactId,
        logicalPath: "level0",
        entryKind: "file",
      }),
    },
  };
}

it("rejects the correct carrier with the wrong occurrence, member hash or counted total", async () => {
  const input = await request();
  const resources = new ArtifactResourceScope();
  const observe = vi.fn();
  for (const mismatch of [
    { occurrenceId: "occ_" + "0".repeat(64) },
    { sha256: "0".repeat(64) },
    { objectCount: 3 },
  ]) {
    await expect(
      readUnityObjectPage(
        { ...input, resources, source: { ...input.source, ...mismatch } },
        observe,
      ),
    ).rejects.toMatchObject({
      reason: "integrity",
      integrityCheck: "inventory-node",
    });
    expect(resources.hasPending).toBe(false);
  }
  expect(observe).not.toHaveBeenCalled();
});

it("retains both failed owners and the completed page, retries cleanup before another read", async () => {
  const input = await request();
  const resources = new ArtifactResourceScope();
  const observe = vi.fn(() => undefined);
  const reader = vi
    .spyOn(UnityFsArtifactReader.prototype, "close")
    .mockRejectedValueOnce(new Error("reader close failed"));
  const file = vi
    .spyOn(ArtifactFileSource.prototype, "close")
    .mockRejectedValueOnce(new Error("source close failed"));
  try {
    await expect(
      readUnityObjectPage({ ...input, resources }, observe),
    ).rejects.toMatchObject({
      cleanup: { reason: "reader close failed; source close failed" },
    });
    expect(observe).toHaveBeenCalledWith(
      expect.objectContaining({
        total: 4,
        items: [expect.objectContaining({ name: "Bánh" })],
      }),
    );
    expect(resources.hasPending).toBe(true);
    await expect(
      readUnityObjectPage({ ...input, resources }),
    ).resolves.toMatchObject({ total: 4 });
    expect(resources.hasPending).toBe(false);
    expect(reader).toHaveBeenCalledTimes(3);
  } finally {
    reader.mockRestore();
    file.mockRestore();
    await resources.close();
  }
});

it("stops a cancelled object selection without publishing an unverified partial page", async () => {
  const input = await request();
  const resources = new ArtifactResourceScope();
  const controller = new AbortController();
  const observe = vi.fn();
  const open = UnityFsArtifactReader.prototype.open;
  const spy = vi
    .spyOn(UnityFsArtifactReader.prototype, "open")
    .mockImplementationOnce(async function (
      this: UnityFsArtifactReader,
      entry,
      signal,
    ) {
      const stream = await open.call(this, entry, signal);
      controller.abort("cancel");
      return stream;
    });
  try {
    await expect(
      readUnityObjectPage(
        { ...input, resources, signal: controller.signal },
        observe,
      ),
    ).rejects.toMatchObject({ reason: "cancelled" });
    expect(observe).not.toHaveBeenCalled();
    expect(resources.hasPending).toBe(false);
  } finally {
    spy.mockRestore();
    await resources.close();
  }
});
