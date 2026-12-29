import { expect, it } from "vitest";
import { buildUnitySerializedFile } from "../../tests/fixtures/unitySerializedFile.js";
import { Budget } from "./budget.js";
import {
  UnitySerializedFileProbe,
  type UnityObjectTable,
} from "./unitySerializedFile.js";
import {
  UNITY_REPRESENTATION_BYTES,
  UNITY_TABLE_BYTES,
} from "./unityfsFormat.js";

const inspect = (
  bytes: Buffer,
  budget = new Budget(UNITY_REPRESENTATION_BYTES),
) => {
  const probe = new UnitySerializedFileProbe(bytes.length);
  for (let start = 0; start < bytes.length; start += 17)
    probe.write(bytes.subarray(start, start + 17));
  return probe.finish(bytes.length, budget);
};

function objectTable(bytes: Buffer) {
  const probe = new UnitySerializedFileProbe(bytes.length);
  for (const byte of bytes) probe.write(Buffer.from([byte]));
  let table: UnityObjectTable | undefined;
  const file = probe.finish(
    bytes.length,
    new Budget(UNITY_REPRESENTATION_BYTES),
    (t) => {
      table = t;
    },
  );
  expect(file).toMatchObject({
    kind: "serialized-file",
    objects: { status: "counted" },
  });
  return table!;
}

it.each([17, 18, 19, 20, 21, 22])(
  "reads one-based file identifiers after aligned script types in format %i",
  (version) => {
    for (const little of [false, true]) {
      const declaration = {
        path: "\uFEFFÉtage/杏.assets",
        prefix: "original",
        type: -2,
      };
      const bytes = buildUnitySerializedFile({
        version,
        little,
        tree: true,
        types: [114],
        objects: little ? [0, 0] : [],
        scriptTypes: [
          { file: 1, path: -9007199254740995n },
          { file: -1, path: 8n },
        ],
        externals: [
          { path: "one" },
          {
            ...declaration,
            guid: Buffer.from("00112233445566778899aabbccddeeff", "hex"),
          },
        ],
      });
      const table = objectTable(bytes);
      const selected = table.externals(new Set([2, 3]));
      expect(selected.size).toBe(2);
      expect(selected.get(2)).toEqual({
        ok: true,
        value: { ...declaration, guid_hex: "00112233445566778899aabbccddeeff" },
      });
      expect(selected.get(3)).toEqual({ ok: true, value: undefined });
      expect(table.externals(new Set([1])).get(1)).toEqual({
        ok: true,
        value: { path: "one", guid_hex: "0".repeat(32), type: 0 },
      });
    }
  },
);

it("keeps the object table and earlier declarations when a file identifier is corrupt", () => {
  const bytes = buildUnitySerializedFile({
    externals: [{ path: "a.assets" }, { path: "second.assets" }],
  });
  const start = bytes.indexOf("second.assets");
  bytes[start] = 255;
  const ids = new Set([1, 2]);
  const result = objectTable(bytes).externals(ids);
  expect(result.get(1)).toMatchObject({
    ok: true,
    value: { path: "a.assets" },
  });
  expect(result.get(2)).toMatchObject({
    ok: false,
    error: { field: "external_path", reason: "malformed", offset: start },
  });
  bytes.writeUInt32BE(start + 6 - 48, 20);
  expect(objectTable(bytes).externals(ids).get(2)).toMatchObject({
    ok: false,
    error: { field: "external_path", reason: "malformed" },
  });
  const count = bytes.indexOf("a.assets") - 21 - 4;
  for (const [offset, field] of [
    [count, "external_count"],
    [count - 4, "script_count"],
  ] as const) {
    bytes.writeInt32LE(-1, offset);
    expect(objectTable(bytes).externals(ids).get(1)).toMatchObject({
      ok: false,
      error: { field, offset, reason: "malformed" },
    });
  }
});

it.each([17, 18, 19, 20, 21, 22])(
  "reads SerializedFile %i with split headers, type trees and repeated classes",
  (version) => {
    const little = version % 2 === 1;
    const bytes = buildUnitySerializedFile({
      version,
      little,
      tree: true,
      types: [43, 114, 43],
      objects: [0, 1, 2],
    });
    expect(inspect(bytes)).toMatchObject({
      kind: "serialized-file",
      format_version: version,
      endianness: little ? "little" : "big",
      type_tree: true,
      objects: {
        status: "counted",
        total: 3,
        by_class: [
          { class_id: 43, class_name: "Mesh", count: 2 },
          { class_id: 114, class_name: "MonoBehaviour", count: 1 },
        ],
      },
    });
  },
);

it("rejects invalid headers before accepting metadata", () => {
  const bytes = buildUnitySerializedFile();
  expect(inspect(bytes.subarray(0, 30))).toMatchObject({
    kind: "unresolved",
    reason: "truncated",
  });
  expect(inspect(bytes.subarray(0, -1))).toMatchObject({
    kind: "unresolved",
    reason: "truncated",
    field: "file_size",
  });
  expect(inspect(buildUnitySerializedFile({ version: 23 }))).toMatchObject({
    kind: "unresolved",
    reason: "unsupported",
  });
  bytes[16] = 2;
  expect(inspect(bytes)).toMatchObject({
    kind: "unresolved",
    field: "endianness",
  });
  bytes[16] = 0;
  bytes[48] = 255;
  expect(inspect(bytes)).toMatchObject({
    kind: "unresolved",
    field: "engine_version",
  });
  bytes.writeBigUInt64BE(24n, 32);
  expect(inspect(bytes)).toMatchObject({
    kind: "unresolved",
    field: "data_offset",
  });
});

it("bounds metadata reads to the table and validates the last object's data range", () => {
  const bytes = buildUnitySerializedFile({ types: [28], objects: [0, 0] });
  const typeCount = 48 + Buffer.byteLength("2021.3.32f1\0") + 5;
  const first = Math.ceil((typeCount + 4 + 23 + 4) / 4) * 4;
  bytes.writeBigUInt64LE(2n, first + 24 + 8);
  expect(inspect(bytes)).toMatchObject({
    kind: "serialized-file",
    objects: { status: "unknown", field: "object_range" },
  });
  bytes.writeInt32LE(0x7fffffff, typeCount);
  expect(inspect(bytes)).toMatchObject({
    kind: "serialized-file",
    objects: { status: "unknown", field: "type_count" },
  });
  bytes.writeUInt32BE(typeCount - 48, 20);
  expect(inspect(bytes)).toMatchObject({
    kind: "serialized-file",
    objects: { status: "unknown", reason: "truncated" },
  });
});

it("keeps version facts when metadata exceeds the Unity table buffer", () => {
  const size = UNITY_TABLE_BYTES + 64;
  const bytes = buildUnitySerializedFile().subarray(0, 86);
  bytes.writeUInt32BE(UNITY_TABLE_BYTES + 1, 20);
  bytes.writeBigUInt64BE(BigInt(size), 24);
  bytes.writeBigUInt64BE(BigInt(size), 32);
  const probe = new UnitySerializedFileProbe(size);
  probe.write(bytes);
  const chunk = Buffer.alloc(65536);
  for (let offset = bytes.length; offset < size; offset += chunk.length)
    probe.write(chunk.subarray(0, size - offset));
  expect(
    probe.finish(size, new Budget(UNITY_REPRESENTATION_BYTES)),
  ).toMatchObject({
    kind: "serialized-file",
    engine_version: "2021.3.32f1",
    objects: { status: "unknown", reason: "limit" },
  });
});

it("restores the inventory allowance after a partial table and never publishes partial totals", () => {
  const budget = new Budget(512);
  const partial = inspect(buildUnitySerializedFile(), budget);
  expect(partial).toMatchObject({
    kind: "serialized-file",
    objects: { status: "unknown", reason: "limit" },
  });
  expect(partial).not.toHaveProperty("objects.total");
  expect(budget.used).toBe(0);
  expect(
    inspect(buildUnitySerializedFile({ objects: [0, 0] }), budget),
  ).toMatchObject({ objects: { status: "counted", total: 2 } });
});
