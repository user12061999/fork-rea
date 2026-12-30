import { join } from "node:path";
import { expect, it } from "vitest";
import { writeOrderedZip } from "../../tests/fixtures/artifactEntryOrder.js";
import { createTestTempDirectory } from "../../tests/fixtures/temporaryDirectory.js";
import { ZipArtifactReader } from "../resources/ZipArtifactReader.js";
import { inspectUnityApkInventory } from "./UnityApkInventory.js";

async function inspect(entries: string[], signal?: AbortSignal) {
  const path = join(
    await createTestTempDirectory("rea-unity-apk-"),
    "game.apk",
  );
  await writeOrderedZip(path, entries);
  const reader = new ZipArtifactReader(path, "apk");
  try {
    return await inspectUnityApkInventory(reader, signal);
  } finally {
    await reader.close();
  }
}

it("keeps runtime hints scoped to each ABI and counts only matching files", async () => {
  const inventory = await inspect([
    "AndroidManifest.xml",
    "lib/arm64-v8a/libunity.so",
    "lib/arm64-v8a/libil2cpp.so",
    "lib/x86/libmonobdwgc-2.0.so",
    "assets/bin/Data/Managed/Metadata/global-metadata.dat",
    "assets/bin/Data/Managed/Assembly-CSharp.dll",
    "assets/bin/Data/level0",
    "assets/bin/Data/sharedassets0.assets",
    "assets/aa/Android/maps.bundle",
    "assets/bin/Data/level0.resS",
    "assets/bin/Data/level1/",
    "assets/backup/libunity.so",
    "lib/x86/nested/libil2cpp.so",
  ]);
  expect(inventory.coverage.status).toBe("complete");
  expect(inventory.examinedEntries).toBe(13);
  expect(inventory.architectures).toEqual([
    { abi: "arm64-v8a", libraries: ["unity-player", "il2cpp-runtime"] },
    { abi: "x86", libraries: ["mono-runtime"] },
  ]);
  expect(inventory.counts).toEqual({
    "unity-player": 1,
    "il2cpp-runtime": 1,
    "mono-runtime": 1,
    "il2cpp-metadata": 1,
    "managed-assembly-candidate": 1,
    "scene-candidate": 1,
    "serialized-file-candidate": 1,
    "bundle-candidate": 1,
  });
  expect(inventory.members[3]).toEqual({
    index: 4,
    path: "assets/bin/Data/Managed/Metadata/global-metadata.dat",
    declaredSize: 9,
    encrypted: false,
    role: "il2cpp-metadata",
  });
});

it("preserves source spellings and separate occurrences of normalized names", async () => {
  const inventory = await inspect([
    "./assets/bin/Data/level0",
    "assets/bin/Data/level0",
  ]);
  expect(inventory.counts).toEqual({ "scene-candidate": 2 });
  expect(inventory.members.map(({ path }) => path)).toEqual([
    "./assets/bin/Data/level0",
    "assets/bin/Data/level0",
  ]);
});

it("does not infer a Unity runtime from unrelated files", async () => {
  const inventory = await inspect([
    "AndroidManifest.xml",
    "assets/maps.bundle",
  ]);
  expect(inventory.architectures).toEqual([]);
  expect(inventory.counts).toEqual({ "bundle-candidate": 1 });
});

it("propagates cancellation instead of returning an empty inventory", async () => {
  await expect(
    inspect(["assets/bin/Data/level0"], AbortSignal.abort()),
  ).rejects.toThrow(/cancelled/i);
});
