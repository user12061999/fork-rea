import { createHash } from "node:crypto";
import { expect, it, vi } from "vitest";
import {
  buildUnityFs,
  type UnityFsMember,
} from "../../tests/fixtures/unityfs.js";
import {
  buildUnitySerializedFile,
  unityGameObject,
  unityPointer,
  unitySceneFixture,
  unityString,
} from "../../tests/fixtures/unitySerializedFile.js";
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
async function request(
  data = unitySceneFixture(),
  members: UnityFsMember[] = [],
): Promise<UnityPageRequest> {
  const bytes = buildUnityFs([{ path: "level0", flags: 4, data }, ...members]);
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

async function externalRequest({
  complete = true,
  malformed = false,
  digest,
  count = 2,
}: {
  complete?: boolean;
  malformed?: boolean;
  digest?: string;
  count?: number;
} = {}): Promise<UnityPageRequest> {
  const path = "scripts.assets";
  const scene = buildUnitySerializedFile({
    types: [1],
    objects: [0],
    payloads: [
      unityGameObject("root", [
        unityPointer(1n),
        unityPointer(2n, 1),
        unityPointer(2n, 2),
        unityPointer(1n, 1),
      ]),
    ],
    externals: [{ path }, { path, type: 2 }],
  });
  if (malformed) scene[scene.indexOf(path)] = 255;
  const data = buildUnitySerializedFile({
    types: [115],
    objects: [0, 0],
    payloads: [unityString(""), unityString("Example")],
  });
  const input = await request(scene, [{ path, flags: 4, data }]);
  const occurrence_id = occurrenceIdForLocation({
    rootArtifactId: input.source.rootArtifactId,
    logicalPath: path,
    entryKind: "file",
  });
  return {
    ...input,
    selection: { ...input.selection, resolve_external: true },
    source: {
      ...input.source,
      objectCount: 1,
      externalScope: {
        path: "level0",
        complete,
        files: () => [
          {
            path,
            target: {
              file: { occurrence_id, sha256: digest ?? sha(data) },
              objectCount: count,
            },
          },
        ],
      },
    },
  };
}

it("reads a target once for repeated objects and declarations, preserving the original FileIDs", async () => {
  const input = await externalRequest();
  const open = vi.spyOn(UnityFsArtifactReader.prototype, "open");
  try {
    const page = await readUnityObjectPage(input);
    expect(open.mock.calls.map(([entry]) => entry.path)).toEqual([
      "level0",
      "scripts.assets",
    ]);
    expect(page.items[0]?.links).toMatchObject([
      { resolution: "local", target_index: 0 },
      {
        file_id: 1,
        external: {
          status: "matched",
          declaration: { type: 0 },
          object: { index: 1, name: "Example" },
        },
      },
      {
        file_id: 2,
        external: {
          status: "matched",
          declaration: { type: 2 },
          object: { index: 1, name: "Example" },
        },
      },
      {
        file_id: 1,
        external: { status: "matched", object: { index: 0, name: "" } },
      },
    ]);
    open.mockClear();
    const plain = await readUnityObjectPage({
      ...input,
      selection: { ...input.selection, resolve_external: false },
    });
    expect(plain.items[0]?.links[1]).not.toHaveProperty("external");
    expect(open).toHaveBeenCalledTimes(1);
  } finally {
    open.mockRestore();
  }
});

it("skips targets under incomplete coverage and isolates a corrupt declaration from valid links", async () => {
  const open = vi.spyOn(UnityFsArtifactReader.prototype, "open");
  try {
    for (const [options, expected] of [
      [
        { complete: false },
        { status: "incomplete_scope", declaration: { path: "scripts.assets" } },
      ],
      [
        { malformed: true },
        {
          status: "invalid_table",
          failure: { field: "external_path", reason: "malformed" },
        },
      ],
    ] as const) {
      const page = await readUnityObjectPage(await externalRequest(options));
      expect(page.items[0]?.links[0]).toMatchObject({
        resolution: "local",
        target_index: 0,
      });
      expect(page.items[0]?.links[1]).toMatchObject({
        resolution: "external",
        external: expected,
      });
      expect(page.items[0]?.links[2]?.external?.status).toBe(
        expected.status === "invalid_table" ? "matched" : "incomplete_scope",
      );
    }
    expect(open.mock.calls.map(([entry]) => entry.path)).toEqual([
      "level0",
      "level0",
      "scripts.assets",
    ]);
  } finally {
    open.mockRestore();
  }
});

it("does not publish a page if the target digest or object count differs, or a target read is cancelled", async () => {
  const resources = new ArtifactResourceScope();
  const observe = vi.fn();
  for (const options of [{ digest: "f".repeat(64) }, { count: 1 }]) {
    await expect(
      readUnityObjectPage(
        { ...(await externalRequest(options)), resources },
        observe,
      ),
    ).rejects.toMatchObject({
      reason: "integrity",
      integrityCheck: "inventory-node",
    });
    expect(resources.hasPending).toBe(false);
  }
  const controller = new AbortController();
  const open = UnityFsArtifactReader.prototype.open;
  const spy = vi
    .spyOn(UnityFsArtifactReader.prototype, "open")
    .mockImplementation(async function (
      this: UnityFsArtifactReader,
      entry,
      signal,
    ) {
      const stream = await open.call(this, entry, signal);
      if (entry.path === "scripts.assets") controller.abort("cancel target");
      return stream;
    });
  try {
    await expect(
      readUnityObjectPage(
        { ...(await externalRequest()), resources, signal: controller.signal },
        observe,
      ),
    ).rejects.toMatchObject({ reason: "cancelled" });
    expect(observe).not.toHaveBeenCalled();
    expect(spy).toHaveBeenCalledTimes(2);
    expect(resources.hasPending).toBe(false);
  } finally {
    spy.mockRestore();
    await resources.close();
  }
});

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
