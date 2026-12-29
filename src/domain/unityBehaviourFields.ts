import { z } from "zod";
import type { BinaryReader } from "./binaryContainer.js";
import type { Budget } from "./budget.js";
import { uint32 } from "./formatMetadata/primitives.js";
import {
  captureParseFailure,
  decodeLimit,
  malformedInput,
  unsupportedInput,
  type ParseFailureError,
} from "./parseFailure.js";
import { decodeUtf8PreservingBomOrNull } from "./strictUtf8.js";

const format = "unity-monobehaviour";
const common = new Map<number, string>([
  [49, "Array"],
  [55, "Base"],
  [76, "bool"],
  [81, "char"],
  [106, "data"],
  [161, "float"],
  [222, "int"],
  [263, "MonoBehaviour"],
  [349, "m_Enabled"],
  [374, "m_GameObject"],
  [427, "m_Name"],
  [490, "m_Script"],
  [548, "PPtr<Component>"],
  [564, "PPtr<GameObject>"],
  [581, "PPtr<Material>"],
  [596, "PPtr<MonoBehaviour>"],
  [616, "PPtr<MonoScript>"],
  [633, "PPtr<Object>"],
  [646, "PPtr<Prefab>"],
  [659, "PPtr<Sprite>"],
  [672, "PPtr<TextAsset>"],
  [688, "PPtr<Texture>"],
  [702, "PPtr<Texture2D>"],
  [718, "PPtr<Transform>"],
  [795, "size"],
  [807, "SInt32"],
  [814, "SInt64"],
  [840, "string"],
  [928, "UInt8"],
  [981, "vector"],
  [988, "Vector2f"],
  [997, "Vector3f"],
  [1006, "Vector4f"],
]);

const valueSchema = z.union([
  z.number(),
  z.string(),
  z.boolean(),
  z.array(z.number()).min(2).max(4),
  z.strictObject({ link_index: uint32 }),
]);
const fieldsSchema = z.array(
  z.strictObject({
    name: z.string(),
    type: z.string(),
    offset: uint32,
    byte_size: uint32,
    value: valueSchema,
  }),
);
export const unityScriptFieldsSchema = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("no_type_tree") }),
  z.strictObject({ status: z.literal("read"), fields: fieldsSchema }),
  z.strictObject({
    status: z.enum(["malformed", "unsupported", "limit"]),
    detail: z.string(),
    fields: fieldsSchema,
  }),
]);

type Outcome = z.output<typeof unityScriptFieldsSchema>;
type Fields = z.output<typeof fieldsSchema>;
interface Field {
  readonly type: string;
  readonly name: string;
  readonly kind: "int" | "float" | "bool" | "string" | "pointer" | "vector";
  readonly bytes: number;
  readonly align: boolean;
}
export interface UnityBehaviourLayout {
  readonly fields: Field[];
  readonly cost: number;
  readonly failure?: ParseFailureError;
}

export function readUnityBehaviourLayout(
  reader: BinaryReader,
  start: number,
  stride: number,
  budget: Budget,
): UnityBehaviourLayout {
  const count = reader.i32(start);
  const first = start + 8;
  const strings = reader.range(
    first + count * stride,
    reader.i32(start + 4),
    "type_tree_strings",
  );
  const mark = budget.used;
  const fields: Field[] = [];
  let index = 0;
  function charge(amount: number) {
    budget.charge(amount, () =>
      decodeLimit(
        format,
        "The TypeTree exceeds the 64 MiB Unity page working allowance. Select a single PathID or extract the member for further inspection.",
        { name: "unity-object-page", maximum: budget.maximum },
      ),
    );
  }
  function text(key: number) {
    if (key >= 0x80000000) {
      const known = common.get(key - 0x80000000);
      if (known === undefined)
        throw unsupportedInput(
          format,
          "Unknown Unity common string in TypeTree node " + String(index) + ".",
        );
      return known;
    }
    const end = strings.indexOf(0, key);
    if (end < 0)
      throw malformedInput(
        format,
        "Invalid TypeTree string offset or missing terminator at node " +
          String(index) +
          ".",
      );
    charge((end - key) * 8);
    const s = decodeUtf8PreservingBomOrNull(strings.subarray(key, end));
    if (s === null)
      throw malformedInput(
        format,
        "Invalid UTF-8 at TypeTree node " + String(index) + ".",
      );
    return s;
  }
  function node(level: number, array = false) {
    const at = first + index * stride;
    if (index >= count || reader.u8(at + 2) !== level)
      throw malformedInput(
        format,
        "Invalid TypeTree hierarchy at node " + String(index) + ".",
      );
    if (reader.u8(at + 3) !== Number(array))
      throw unsupportedInput(
        format,
        "Unsupported TypeTree flags at node " + String(index) + ".",
      );
    charge(256);
    const type = text(reader.u32(at + 4));
    const name = text(reader.u32(at + 8));
    const bytes = reader.i32(at + 12);
    const align = (reader.u32(at + 20) & 0x4000) !== 0;
    index++;
    return { type, name, bytes, align };
  }
  function expectNode(
    level: number,
    type: string,
    name: string,
    size: number,
    align = false,
    array = false,
  ) {
    const n = node(level, array);
    if (n.type !== type || n.name !== name)
      throw unsupportedInput(
        format,
        "Unexpected MonoBehaviour layout at TypeTree node " +
          String(index - 1) +
          ".",
      );
    if (n.bytes !== size || n.align !== align)
      throw malformedInput(
        format,
        "Unexpected size or alignment at TypeTree node " +
          String(index - 1) +
          ".",
      );
  }
  const pointer = () => {
    expectNode(2, "int", "m_FileID", 4);
    expectNode(2, "SInt64", "m_PathID", 8);
  };
  const string = () => {
    expectNode(2, "Array", "Array", -1, true, true);
    expectNode(3, "int", "size", 4);
    expectNode(3, "char", "data", 1);
  };
  const result = captureParseFailure(() => {
    expectNode(0, "MonoBehaviour", "Base", -1);
    expectNode(1, "PPtr<GameObject>", "m_GameObject", 12);
    pointer();
    expectNode(1, "UInt8", "m_Enabled", 1, true);
    expectNode(1, "PPtr<MonoScript>", "m_Script", 12);
    pointer();
    expectNode(1, "string", "m_Name", -1);
    string();
    while (index < count) {
      const field = node(1);
      const { type, bytes } = field;
      let kind: Field["kind"];
      let size: number;
      if (
        type === "int" ||
        type === "SInt32" ||
        type === "float" ||
        type === "bool"
      ) {
        kind = type === "SInt32" ? "int" : type;
        size = kind === "bool" ? 1 : 4;
      } else if (type === "string") {
        kind = "string";
        size = -1;
        string();
      } else if (/^PPtr<[^<>]+>$/u.test(type)) {
        kind = "pointer";
        size = 12;
        pointer();
      } else if (
        type === "Vector2f" ||
        type === "Vector3f" ||
        type === "Vector4f"
      ) {
        kind = "vector";
        size = type === "Vector2f" ? 8 : type === "Vector3f" ? 12 : 16;
        for (const axis of "xyzw".slice(0, size / 4))
          expectNode(2, "float", axis, 4);
      } else
        throw unsupportedInput(
          format,
          "Unsupported field type at TypeTree node " +
            String(index - 1) +
            ". Later fields are unknown.",
        );
      if (
        bytes !== size ||
        (index < count && reader.u8(first + index * stride + 2) !== 1)
      )
        throw malformedInput(
          format,
          "Unexpected TypeTree field size or children before node " +
            String(index) +
            ".",
        );
      charge(kind === "pointer" ? 1024 : 512);
      fields.push({ ...field, kind });
    }
  });
  return {
    fields,
    cost: budget.used - mark,
    ...(result.ok ? {} : { failure: result.error }),
  };
}

interface FieldReader {
  readonly reader: BinaryReader;
  readonly start: number;
  readonly objectSize: number;
  readonly range: (at: number, length: number) => Buffer;
  readonly stringAt: (at: number) => { value: string; end: number };
  readonly pointerAt: (at: number) => number;
}

export function decodeUnityBehaviourFields(
  layout: UnityBehaviourLayout,
  { reader, start, objectSize, range, stringAt, pointerAt }: FieldReader,
): Outcome {
  const fields: Fields = [];
  let at = start;
  const float = (offset: number) => {
    const value = reader.f32(offset);
    if (!Number.isFinite(value))
      throw malformedInput(
        format,
        "Non-finite float at object offset " + String(offset) + ".",
      );
    return value;
  };
  const result = captureParseFailure(() => {
    for (const { type, name, kind, bytes, align } of layout.fields) {
      const offset = at;
      let value: Fields[number]["value"];
      if (kind === "string") {
        const s = stringAt(at);
        value = s.value;
        at = s.end;
      } else {
        at += bytes;
        if (align) at = Math.ceil(at / 4) * 4;
        range(offset, at - offset);
        switch (kind) {
          case "int":
            value = reader.i32(offset);
            break;
          case "float":
            value = float(offset);
            break;
          case "bool": {
            const v = reader.u8(offset);
            if (v > 1)
              throw malformedInput(
                format,
                "Invalid boolean at object offset " + String(offset) + ".",
              );
            value = v === 1;
            break;
          }
          case "pointer":
            value = { link_index: pointerAt(offset) };
            break;
          case "vector":
            value = Array.from({ length: bytes / 4 }, (_, i) =>
              float(offset + 4 * i),
            );
            break;
        }
      }
      fields.push({ type, name, offset, byte_size: at - offset, value });
    }
    if (layout.failure !== undefined) throw layout.failure;
    if (at !== objectSize)
      throw unsupportedInput(
        format,
        "The TypeTree leaves unaccounted object bytes. Remaining fields are unknown.",
      );
  });
  if (result.ok) return { status: "read", fields };
  const { kind, message } = result.error;
  return {
    status: kind === "limit" || kind === "unsupported" ? kind : "malformed",
    detail: message,
    fields,
  };
}
