import { expect, it } from "vitest";
import { Budget } from "./budget.js";
import { serializedInventoryProbe } from "./unityBuildSettings.js";
import {
  buildUnitySerializedFile,
  unityGameObject,
  unityPointer,
  unitySceneFixture,
  unityString,
} from "../../tests/fixtures/unitySerializedFile.js";
import {
  UnityObjectPageProbe,
  type UnityObjectSelection,
} from "./unityObjectPage.js";

function read(
  bytes: Buffer,
  selection: Partial<UnityObjectSelection> = {},
  step = 17,
) {
  const probe = new UnityObjectPageProbe(bytes.length, {
    offset: 0,
    limit: 64,
    ...selection,
  });
  for (let i = 0; i < bytes.length; i += step)
    probe.write(bytes.subarray(i, i + step));
  return probe.finish(bytes.length);
}

it.each([false, true])(
  "keeps signed IDs, source byte offsets, names and component references across chunks (little %s)",
  (little) => {
    const bytes = unitySceneFixture(little);
    const page = read(bytes, {}, 1);
    expect(page).toMatchObject({
      total: 4,
      items: [
        {
          index: 0,
          path_id: "-9007199254740993",
          class_id: 1,
          class_name: "GameObject",
          name: "Bánh",
          byte_offset: Number(bytes.readBigUInt64BE(32)),
          byte_size: 47,
          links: [
            {
              field: "m_Component",
              path_id: "99",
              resolution: "local",
              target_index: 1,
              target_class_id: 4,
            },
            { field: "m_Component", resolution: "local", target_class_id: 114 },
          ],
        },
        {
          index: 1,
          path_id: "99",
          links: [
            {
              field: "m_GameObject",
              file_id: 0,
              path_id: "-9007199254740993",
              resolution: "local",
              target_index: 0,
            },
          ],
        },
        { index: 2, name: "杏", byte_size: 8 },
        {
          index: 3,
          name: "",
          links: [
            { field: "m_GameObject", resolution: "local" },
            {
              field: "m_Script",
              resolution: "external",
              file_id: 2,
              path_id: "51",
            },
          ],
        },
      ],
    });
    expect(
      read(bytes, { class_ids: [1, 28], offset: 1, limit: 1 }, bytes.length),
    ).toMatchObject({ total: 2, items: [page!.items[2]] });
    expect(read(bytes, { path_ids: ["-9007199254740993"] })).toMatchObject({
      total: 1,
      items: [page!.items[0]],
    });
    expect(read(bytes, { class_ids: [] })).toMatchObject({
      total: 0,
      items: [],
    });
  },
);

it("distinguishes ambiguous, missing, external and null references even outside the page", () => {
  const bytes = buildUnitySerializedFile({
    types: [1, 4],
    objects: [0, 1, 1],
    pathIds: [1n, 5n, 5n],
    payloads: [
      unityGameObject("A", [
        unityPointer(5n),
        unityPointer(3n),
        unityPointer(5n, 1),
        unityPointer(0n),
      ]),
    ],
  });
  expect(read(bytes, { limit: 1 })).toMatchObject({
    total: 3,
    items: [
      {
        name: "A",
        links: [
          { resolution: "ambiguous" },
          { resolution: "missing" },
          { resolution: "external" },
          { resolution: "null" },
        ],
      },
    ],
  });
});

it("does not decode through a neighboring object or claim fields on unsupported layouts", () => {
  const invalid = Buffer.from([1, 0, 0, 0, 255, 0, 0, 0]);
  const bytes = buildUnitySerializedFile({
    version: 17,
    types: [28, 1, 999],
    objects: [0, 1, 0, 2],
    payloads: [
      invalid,
      Buffer.from([255, 255, 255, 127]),
      unityString("ok"),
      unityString("opaque"),
    ],
  });
  expect(read(bytes)).toMatchObject({
    items: [
      { name: null, payload_status: "malformed" },
      { links: [], payload_status: "malformed" },
      { name: "ok", payload_status: "read" },
      { name: null, payload_status: "unsupported" },
    ],
  });
  const editor = buildUnitySerializedFile({
    platform: -2,
    types: [28],
    objects: [0],
    payloads: [unityString("wrong")],
  });
  expect(read(editor)).toMatchObject({
    items: [{ payload_status: "unsupported", name: null }],
  });
});

it("reads BuildSettings in array order and keeps empty names distinct from missing data", () => {
  const bytes = buildUnitySerializedFile({
    types: [141],
    objects: [0],
    payloads: [
      Buffer.concat([
        Buffer.from([2, 0, 0, 0]),
        unityString("Assets/Main.unity"),
        unityString("Assets/Menu.unity"),
      ]),
    ],
  });
  expect(read(bytes)).toMatchObject({
    items: [
      {
        class_id: 141,
        build_scenes: ["Assets/Main.unity", "Assets/Menu.unity"],
      },
    ],
  });
});

it("keeps the declared range on oversized fields and distinguishes a short carrier from an empty page", () => {
  const bytes = buildUnitySerializedFile({
    types: [28],
    objects: [0, 0],
    payloads: [unityString("a".repeat(65536)), unityString("after")],
  });
  expect(read(bytes)).toMatchObject({
    items: [
      { payload_status: "limit", byte_size: 65540, name: null },
      { payload_status: "read", name: "after" },
    ],
  });
  expect(read(bytes, { offset: 3 })).toMatchObject({ total: 2, items: [] });
  const probe = new UnityObjectPageProbe(bytes.length, { offset: 0, limit: 1 });
  probe.write(bytes.subarray(0, -1));
  expect(probe.finish(bytes.length - 1)).toBeUndefined();
  expect(probe.finish(bytes.length)).toBeUndefined();
});

it("keeps object-table order across unaligned payload order, aliases and an unrecognized revision", () => {
  const bytes = buildUnitySerializedFile({
    types: [28],
    objects: [0, 0, 0],
    payloads: [unityString("one"), unityString("two"), unityString("end")],
  });
  const first =
    Math.ceil((48 + Buffer.byteLength("2021.3.32f1\0") + 5 + 4 + 23 + 4) / 4) *
    4;
  bytes.writeBigUInt64LE(16n, first + 8);
  bytes.writeBigUInt64LE(0n, first + 24 + 8);
  expect(read(bytes, {}, 1)?.items.map((row) => row.name)).toEqual([
    "end",
    "one",
    "end",
  ]);
  bytes[52] = 33;
  expect(
    read(bytes)?.items.every(
      (row) => row.payload_status === "unsupported" && row.name === null,
    ),
  ).toBe(true);
});

it("does not imply a unique scene list from repeated BuildSettings, a truncated list or an exhausted budget", () => {
  const one = Buffer.concat([
    Buffer.from([1, 0, 0, 0]),
    unityString("Assets/Main.unity"),
  ]);
  const inspect = (payloads: Buffer[], allowance = 65536) => {
    const bytes = buildUnitySerializedFile({
      types: [141],
      objects: payloads.map(() => 0),
      payloads,
    });
    const probe = serializedInventoryProbe(bytes.length, "globalgamemanagers");
    probe.write(bytes);
    return probe.finish(bytes.length, new Budget(allowance));
  };
  expect(inspect([one, one])).toMatchObject({
    objects: { total: 2 },
    build_settings: { status: "unknown", reason: "malformed" },
  });
  expect(inspect([one.subarray(0, 7)])).toMatchObject({
    objects: { total: 1 },
    build_settings: { status: "unknown", reason: "malformed" },
  });
  expect(inspect([one], 512)).toMatchObject({
    objects: { total: 1 },
    build_settings: { status: "unknown", reason: "limit" },
  });
  expect(inspect([one], 511)).toMatchObject({
    objects: { status: "unknown", reason: "limit" },
  });
  expect(inspect([one])).toMatchObject({
    objects: { total: 1 },
    build_settings: { status: "read", scenes: ["Assets/Main.unity"] },
  });
});
