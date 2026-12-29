import { expect, it } from "vitest";
import { Budget } from "./budget.js";
import { serializedInventoryProbe } from "./unityBuildSettings.js";
import {
  buildUnitySerializedFile,
  unityBehaviour,
  unityBehaviourTree,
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

it.each([17, 18, 19, 20, 21, 22])(
  "reads typed fields after the aligned name by type index in format %i",
  (version) => {
    const little = version % 2 === 0;
    const header = unityBehaviour(unityPointer(3n, 1, little), little, "Bánh");
    const fields = Buffer.alloc(20);
    if (little) fields.writeInt32LE(-37);
    else fields.writeInt32BE(-37);
    for (const [i, value] of [0.5, 1, -2, 3.5].entries()) {
      if (little) fields.writeFloatLE(value, 4 + i * 4);
      else fields.writeFloatBE(value, 4 + i * 4);
    }
    const bytes = buildUnitySerializedFile({
      version,
      little,
      types: [114, 114, 28],
      objects: [1, 0, 2],
      pathIds: [4n, 5n, -9007199254740993n],
      trees: [
        unityBehaviourTree(),
        unityBehaviourTree(
          [1, 222, "count", 4],
          [1, 161, "rate", 4],
          [1, 997, "position", 12],
          [2, 161, "x", 4],
          [2, 161, "y", 4],
          [2, 161, "z", 4],
          [1, 76, "active", 1, 0x4000],
          [1, 840, "caption", -1],
          [2, 49, 49, -1, 0x4000, 1],
          [3, 222, 795, 4],
          [3, 81, 106, 1],
          [1, 702, "icon", 12],
          [2, 222, "m_FileID", 4],
          [2, 814, "m_PathID", 8],
        ),
      ],
      payloads: [
        Buffer.concat([
          header,
          fields,
          Buffer.from([1, 0, 0, 0]),
          unityString("杏", little),
          unityPointer(-9007199254740993n, 0, little),
        ]),
        header,
        unityString("icon", little),
      ],
    });
    expect(read(bytes)?.items[0]).not.toHaveProperty("script_fields");
    const page = read(bytes, { decode_fields: true }, 1);
    expect(page).toMatchObject({
      total: 3,
      items: [
        {
          name: "Bánh",
          payload_status: "read",
          type_index: 1,
          script_fields: {
            status: "read",
            fields: [
              { name: "count", type: "int", offset: 40, value: -37 },
              { name: "rate", type: "float", offset: 44, value: 0.5 },
              {
                name: "position",
                type: "Vector3f",
                offset: 48,
                value: [1, -2, 3.5],
              },
              { name: "active", type: "bool", offset: 60, value: true },
              { name: "caption", type: "string", offset: 64, value: "杏" },
              {
                name: "icon",
                type: "PPtr<Texture2D>",
                offset: 72,
                value: { link_index: 2 },
              },
            ],
          },
          links: [
            { resolution: "local" },
            { resolution: "external" },
            {
              field: "script_field",
              resolution: "local",
              target_index: 2,
              target_class_id: 28,
              path_id: "-9007199254740993",
            },
          ],
        },
        { script_fields: { status: "read", fields: [] } },
        { class_id: 28 },
      ],
    });
    expect(page?.items[2]).not.toHaveProperty("script_fields");
  },
);

it("distinguishes absent trees, invalid nodes and unsupported data while preserving earlier fields and links", () => {
  const base = unityBehaviour(unityPointer(51n, 1));
  const bytes = buildUnitySerializedFile({
    types: [114, 114, 114, 114, 114],
    objects: [0, 1, 2, 3, 4],
    trees: [
      unityBehaviourTree(
        [1, 222, "a", 4],
        [1, "Custom", "unknown", -1],
        [1, 222, "b", 4],
      ),
      unityBehaviourTree([1, 222, "bad", 1]),
      unityBehaviourTree([1, 76, "active", 1]),
      unityBehaviourTree([1, 161, "f", 4]),
      unityBehaviourTree([1, 222, "limit", 4]),
    ],
    payloads: [
      Buffer.concat([base, Buffer.alloc(8)]),
      base,
      Buffer.concat([base, Buffer.from([2])]),
      Buffer.concat([base, Buffer.from([0, 0, 128, 127])]),
      base,
    ],
  });
  const page = read(bytes, { decode_fields: true });
  expect(page?.items.map((r) => r.script_fields)).toMatchObject([
    { status: "unsupported", fields: [{ name: "a", value: 0 }] },
    ...Array.from({ length: 4 }, () => ({ status: "malformed", fields: [] })),
  ]);
  expect(
    page?.items.every(
      (r) => r.payload_status === "read" && r.links[1]?.path_id === "51",
    ),
  ).toBe(true);
  expect(
    read(unitySceneFixture(), { decode_fields: true })?.items[3]?.script_fields,
  ).toEqual({ status: "no_type_tree" });
});

it("isolates damaged TypeTree strings and children from sibling types and verified prefix data", () => {
  const base = unityBehaviour(unityPointer(51n, 1));
  const payload = Buffer.concat([base, Buffer.alloc(4)]);
  const bytes = buildUnitySerializedFile({
    types: [114, 114, 114, 114, 114],
    objects: [0, 1, 2, 3, 4],
    payloads: Array.from({ length: 5 }, () => payload),
    trees: [
      unityBehaviourTree([1, 222, "broken", 4]),
      unityBehaviourTree([1, 222, 0x7fff, 4]),
      unityBehaviourTree([1, 988, "p", 8], [2, 161, "x", 4], [3, 161, "y", 4]),
      unityBehaviourTree([1, "int", "last", 4]),
      unityBehaviourTree([1, 222, "unterminated", 4]),
    ],
  });
  bytes[bytes.indexOf("broken")] = 255;
  bytes[bytes.indexOf("unterminated") + "unterminated".length] = 1;
  const page = read(bytes, { decode_fields: true });
  expect(page?.items.map((r) => r.script_fields)).toMatchObject([
    { status: "malformed", fields: [] },
    { status: "unsupported", fields: [] },
    { status: "malformed", fields: [] },
    { status: "read", fields: [{ name: "last", value: 0 }] },
    { status: "malformed", fields: [] },
  ]);
  expect(
    page?.items.every(
      (r) => r.payload_status === "read" && r.links[1]?.path_id === "51",
    ),
  ).toBe(true);
});

it("separates the script field prefix limit from truncation, leftover data and malformed names", () => {
  const base = unityBehaviour(unityPointer(51n, 1));
  const big = Buffer.concat([base, unityString("a".repeat(65536))]);
  const bytes = buildUnitySerializedFile({
    types: [114],
    objects: [0, 0, 0, 0, 0],
    trees: [
      unityBehaviourTree(
        [1, 840, "s", -1],
        [2, 49, 49, -1, 0x4000, 1],
        [3, 222, 795, 4],
        [3, 81, 106, 1],
      ),
    ],
    payloads: [
      big,
      big.subarray(0, 40),
      Buffer.concat([base, unityString(""), Buffer.alloc(4)]),
      base.subarray(0, 28),
      Buffer.concat([base, unityString("")]),
    ],
  });
  const page = read(bytes, { decode_fields: true }, 4000);
  expect(page?.items).toMatchObject([
    { payload_status: "read", script_fields: { status: "limit", fields: [] } },
    {
      payload_status: "read",
      script_fields: { status: "malformed", fields: [] },
    },
    {
      payload_status: "read",
      script_fields: { status: "unsupported", fields: [{ value: "" }] },
    },
    {
      payload_status: "malformed",
      script_fields: { status: "malformed", fields: [] },
    },
    {
      payload_status: "read",
      script_fields: { status: "read", fields: [{ value: "" }] },
    },
  ]);
});

it("accounts for reused TypeTrees per row and resumes with the same declared name", () => {
  const payload = Buffer.concat([
    unityBehaviour(unityPointer(1n)),
    Buffer.alloc(4),
  ]);
  const name = "f".repeat(128 * 1024);
  const bytes = buildUnitySerializedFile({
    types: [114],
    objects: Array<number>(80).fill(0),
    trees: [unityBehaviourTree([1, 222, name, 4])],
    payloads: Array<Buffer>(80).fill(payload),
  });
  const first = read(bytes, { decode_fields: true, limit: 80 }, bytes.length)!;
  expect(first).toMatchObject({ total: 80, byte_limited: true });
  expect(first.items.length).toBeGreaterThan(0);
  const rest = read(
    bytes,
    { decode_fields: true, offset: first.items.length, limit: 80 },
    bytes.length,
  )!;
  expect(rest.items[0]?.script_fields).toMatchObject({
    status: "read",
    fields: [{ name, value: 0 }],
  });
  expect(first.items.length + rest.items.length).toBe(80);
  expect(rest.items[0]?.index).toBe(first.items.length);
});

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

it("keeps unique table identities, missing and duplicate targets distinct when no target prefix fits", () => {
  const scene = buildUnitySerializedFile({
    types: [1],
    objects: [0],
    payloads: [
      unityGameObject("scene", [
        unityPointer(1n, 1),
        unityPointer(2n, 1),
        unityPointer(3n, 1),
      ]),
    ],
    externals: [{ path: "scripts.assets" }],
  });
  const source = new UnityObjectPageProbe(scene.length, {
    offset: 0,
    limit: 1,
    resolve_external: true,
  });
  source.write(scene);
  const page = source.finish(scene.length)!;
  const [batch] = source.externalTargets({
    path: "level0",
    complete: true,
    files: () => [
      {
        path: "scripts.assets",
        target: {
          objectCount: 3,
          file: {
            occurrence_id: "occ_" + "1".repeat(64),
            sha256: "b".repeat(64),
          },
        },
      },
    ],
  });
  const bytes = buildUnitySerializedFile({
    types: [115],
    objects: [0, 0, 0],
    pathIds: [3n, 1n, 3n],
    payloads: [unityString("one"), unityString("two"), unityString("three")],
  });
  const target = new UnityObjectPageProbe(bytes.length, {
    batch: batch!,
    budget: new Budget(0),
  });
  target.write(bytes);
  expect(target.finishTargets(bytes.length)).toBe(true);
  expect(page.items[0]?.links.map((link) => link.external)).toMatchObject([
    {
      status: "matched",
      object: { index: 1, class_id: 115, name: null, payload_status: "limit" },
    },
    { status: "missing_object" },
    { status: "ambiguous_object" },
  ]);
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
