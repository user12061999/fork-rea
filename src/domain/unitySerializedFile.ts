import { BinaryReader } from "./binaryContainer.js";
import type { Budget } from "./budget.js";
import {
  decodeLimit,
  malformedInput,
  ParseFailureError,
  truncatedInput,
  unsupportedInput,
} from "./parseFailure.js";
import { err, ok, type Result } from "./result.js";
import { decodeUtf8PreservingBomOrNull } from "./strictUtf8.js";
import {
  readUnityBehaviourLayout,
  type UnityBehaviourLayout,
} from "./unityBehaviourFields.js";
import {
  unityInspectionIssue,
  type UnityExternalDeclaration,
  type UnitySerializedInspection,
} from "./unityAsset.js";
import {
  UNITY_TABLE_BYTES,
  UNITY_VERSION_STRING_BYTES,
} from "./unityfsFormat.js";

const format = "unity-serialized-file";
const extendedHeaderBytes = 48;
const classNames = new Map<number, string>([
  [1, "GameObject"],
  [4, "Transform"],
  [5, "TimeManager"],
  [11, "AudioManager"],
  [13, "InputManager"],
  [19, "Physics2DSettings"],
  [20, "Camera"],
  [21, "Material"],
  [23, "MeshRenderer"],
  [28, "Texture2D"],
  [30, "GraphicsSettings"],
  [33, "MeshFilter"],
  [43, "Mesh"],
  [47, "QualitySettings"],
  [48, "Shader"],
  [49, "TextAsset"],
  [55, "PhysicsManager"],
  [64, "MeshCollider"],
  [65, "BoxCollider"],
  [72, "ComputeShader"],
  [74, "AnimationClip"],
  [78, "TagManager"],
  [81, "AudioListener"],
  [82, "AudioSource"],
  [83, "AudioClip"],
  [89, "Cubemap"],
  [91, "AnimatorController"],
  [94, "ShaderNameRegistry"],
  [95, "Animator"],
  [98, "DelayedCallManager"],
  [104, "RenderSettings"],
  [108, "Light"],
  [114, "MonoBehaviour"],
  [115, "MonoScript"],
  [116, "MonoManager"],
  [126, "NavMeshProjectSettings"],
  [128, "Font"],
  [129, "PlayerSettings"],
  [137, "SkinnedMeshRenderer"],
  [141, "BuildSettings"],
  [142, "AssetBundle"],
  [147, "ResourceManager"],
  [150, "PreloadData"],
  [157, "LightmapSettings"],
  [196, "NavMeshSettings"],
  [198, "ParticleSystem"],
  [199, "ParticleSystemRenderer"],
  [212, "SpriteRenderer"],
  [213, "Sprite"],
  [222, "CanvasRenderer"],
  [223, "Canvas"],
  [224, "RectTransform"],
  [225, "CanvasGroup"],
  [300, "RuntimeInitializeOnLoadManager"],
  [655991488, "MultiplayerManager"],
  [937362698, "VFXManager"],
  [1403656975, "StreamingManager"],
]);

type SerializedFile = Extract<
  UnitySerializedInspection,
  { kind: "serialized-file" }
>;
type Header = Pick<
  SerializedFile,
  "format_version" | "metadata_size" | "data_offset" | "endianness"
> & { headerBytes: number };
type Issue = Omit<
  Extract<UnitySerializedInspection, { kind: "unresolved" }>,
  "kind"
>;

function issue(cause: unknown): Issue {
  if (!(cause instanceof ParseFailureError)) throw cause;
  return unityInspectionIssue(cause.failure);
}

function readHeader(bytes: Buffer, size: number): Result<Header, Issue> {
  const reader = new BinaryReader(bytes, false, format);
  try {
    reader.range(0, 12, "header");
    const version = reader.u32(8);
    if (version < 17 || version > 22)
      throw unsupportedInput(
        format,
        `Expected SerializedFile format 17 through 22. The value at offset 8 is ${String(version)}.`,
        { field: "format_version", offset: 8 },
      );
    const wide = version === 22;
    const headerBytes = wide ? extendedHeaderBytes : 20;
    reader.range(0, headerBytes, "header");
    const endian = reader.u8(16);
    if (endian > 1)
      throw malformedInput(format, "Invalid SerializedFile byte order.", {
        field: "endianness",
        offset: 16,
      });
    const declared = wide ? reader.word(24, 64) : reader.word(4, 32);
    const sizeSite = { field: "file_size", offset: wide ? 24 : 4 };
    if (declared > BigInt(size))
      throw truncatedInput(format, "SerializedFile size exceeds the member.", {
        ...sizeSite,
        ...(declared <= BigInt(Number.MAX_SAFE_INTEGER)
          ? {
              extent: { availableBytes: size, requiredBytes: Number(declared) },
            }
          : {}),
      });
    if (declared !== BigInt(size))
      throw malformedInput(
        format,
        "SerializedFile size differs from the member.",
        sizeSite,
      );
    const metadataSize = reader.u32(wide ? 20 : 0);
    const dataOffset = wide ? reader.word(32, 64) : reader.word(12, 32);
    if (
      dataOffset < BigInt(headerBytes + metadataSize) ||
      dataOffset > declared
    )
      throw malformedInput(
        format,
        "SerializedFile data offset overlaps metadata or exceeds the file.",
        { field: "data_offset", offset: wide ? 32 : 12 },
      );
    return ok({
      headerBytes,
      format_version: version,
      metadata_size: metadataSize,
      data_offset: Number(dataOffset),
      endianness: endian === 0 ? "little" : "big",
    });
  } catch (cause) {
    return err(issue(cause));
  }
}

export interface UnityObjectTable {
  readonly total: number;
  readonly little: boolean;
  readonly targetPlatform: number;
  readonly engineVersion: string;
  readonly pathId: (i: number) => bigint;
  readonly classId: (i: number) => number;
  readonly behaviourLayout: (
    typeIndex: number,
    budget: Budget,
  ) => UnityBehaviourLayout | undefined;
  readonly externals: (
    ids: ReadonlySet<number>,
  ) => ReadonlyMap<number, Result<UnityExternalDeclaration | undefined, Issue>>;
  readonly row: (i: number) => {
    index: number;
    path_id: string;
    type_index: number;
    class_id: number;
    class_name: string | null;
    byte_offset: number;
    byte_size: number;
  };
}

function metadataCursor(reader: BinaryReader, start: number) {
  let cursor = start;
  const take = (length: number, field: string) => {
    const at = cursor;
    reader.range(at, length, field);
    cursor += length;
    return at;
  };
  const count = (stride: number, field: string) => {
    const offset = take(4, field);
    const value = reader.i32(offset);
    if (value < 0 || value * stride > reader.bytes.length - cursor)
      throw malformedInput(
        format,
        "SerializedFile count exceeds its metadata extent.",
        { field, offset },
      );
    return value;
  };
  return {
    take,
    count,
    position: () => cursor,
    align: (field: string) => take((4 - (cursor % 4)) % 4, field),
  };
}

function readExternals(
  reader: BinaryReader,
  start: number,
  ids: ReadonlySet<number>,
) {
  const results = new Map<
    number,
    Result<UnityExternalDeclaration | undefined, Issue>
  >();
  if (ids.size === 0) return results;
  const { count, take, position, align } = metadataCursor(reader, start);
  const skipString = (field: string) => {
    const offset = position();
    const end = reader.bytes.indexOf(0, offset);
    if (end < 0)
      throw malformedInput(format, "Unterminated Unity file identifier.", {
        field,
        offset,
      });
    return take(end - offset + 1, field);
  };
  const string = (offset: number, after: number, field: string) => {
    const value = decodeUtf8PreservingBomOrNull(
      reader.bytes.subarray(offset, after - 1),
    );
    if (value === null)
      throw malformedInput(
        format,
        "Invalid UTF-8 in a Unity file identifier.",
        { field, offset },
      );
    return value;
  };
  try {
    const scripts = count(12, "script_count");
    if (scripts > 0) {
      take(4, "script_file_index");
      align("script_alignment");
      take(scripts * 12 - 4, "script_types");
    }
    const total = count(22, "external_count");
    for (const id of ids)
      if (id < 1 || id > total) results.set(id, ok(undefined));
    for (let id = 1; id <= total && results.size < ids.size; id++) {
      const prefixStart = skipString("external_prefix");
      const at = take(20, "external_identifier");
      const pathStart = skipString("external_path");
      if (!ids.has(id)) continue;
      try {
        const prefix = string(prefixStart, at, "external_prefix");
        const path = string(pathStart, position(), "external_path");
        results.set(
          id,
          ok({
            path,
            guid_hex: reader.bytes.subarray(at, at + 16).toString("hex"),
            type: reader.i32(at + 16),
            ...(prefix === "" ? {} : { prefix }),
          }),
        );
      } catch (cause) {
        results.set(id, err(issue(cause)));
      }
    }
  } catch (cause) {
    const failure = err(issue(cause));
    for (const id of ids) if (!results.has(id)) results.set(id, failure);
  }
  return results;
}

type TableSink = (table: UnityObjectTable) => void;

function readObjects(
  reader: BinaryReader,
  start: number,
  {
    version,
    tree,
    dataBytes,
    dataOffset,
    targetPlatform,
    engineVersion,
  }: {
    version: number;
    tree: boolean;
    dataBytes: number;
    dataOffset: number;
    targetPlatform: number;
    engineVersion: string;
  },
  budget: Budget,
  onTable: TableSink | undefined,
): SerializedFile["objects"] {
  const { take, count, position, align } = metadataCursor(reader, start);
  const mark = budget.used;
  try {
    const types = new Int32Array(count(23, "type_count"));
    const trees =
      tree && onTable !== undefined ? new Uint32Array(types.length) : undefined;
    const nodeBytes = version >= 19 ? 32 : 24;
    for (let i = 0; i < types.length; i++) {
      const at = take(23, "type");
      const id = reader.i32(at);
      types[i] = id;
      if (reader.u8(at + 4) > 1)
        throw malformedInput(format, "Invalid stripped type flag.", {
          field: "stripped",
          offset: at + 4,
        });
      if (id === 114) take(16, "script_id");
      if (!tree) continue;
      if (trees !== undefined) trees[i] = position();
      const nodes = count(nodeBytes, "tree_node_count");
      const strings = count(1, "tree_string_bytes");
      take(nodes * nodeBytes + strings, "type_tree");
      if (version >= 21)
        take(count(4, "type_dependencies") * 4, "type_dependencies");
    }
    const wide = version === 22;
    const stride = wide ? 24 : 20;
    const total = count(stride, "object_count");
    if (total > 0) align("object_alignment");
    const first = position();
    const typeIndex = (at: number) => reader.i32(at + stride - 4);
    const startOffset = (at: number) => reader.word(at + 8, wide ? 64 : 32);
    const byteSize = (at: number) => reader.u32(at + stride - 8);
    const counts = new Map<number, number>();
    for (let i = 0; i < total; i++) {
      const at = take(stride, "object");
      const index = typeIndex(at);
      const id = types[index];
      if (id === undefined)
        throw malformedInput(
          format,
          "Object references a missing serialized type.",
          { field: "type_index", offset: at + stride - 4 },
        );
      const offset = startOffset(at);
      const length = byteSize(at);
      if (offset + BigInt(length) > BigInt(dataBytes))
        throw malformedInput(
          format,
          "Object extends beyond the SerializedFile data.",
          { field: "object_range", offset: at + 8 },
        );
      const previous = counts.get(id);
      if (previous === undefined && !budget.tryCharge(512))
        throw decodeLimit(
          format,
          `Unity class summaries exceed the inventory representation budget of ${String(budget.maximum)} bytes. Inspect bundles separately to isolate their class tables.`,
          {
            name: "unity-class-summaries",
            maximum: budget.maximum,
          },
          { field: "class_id", offset: at + stride - 4 },
        );
      counts.set(id, (previous ?? 0) + 1);
    }
    if (onTable !== undefined) {
      const pathId = (i: number) => reader.i64(first + i * stride);
      const classId = (i: number) => types[typeIndex(first + i * stride)]!;
      onTable({
        total,
        little: reader.little,
        targetPlatform,
        engineVersion,
        pathId,
        classId,
        behaviourLayout: (index, budget) =>
          trees === undefined
            ? undefined
            : readUnityBehaviourLayout(
                reader,
                trees[index]!,
                nodeBytes,
                budget,
              ),
        externals: (ids) => readExternals(reader, position(), ids),
        row: (index) => {
          const at = first + index * stride;
          const class_id = classId(index);
          return {
            index,
            path_id: String(pathId(index)),
            type_index: typeIndex(at),
            class_id,
            class_name: classNames.get(class_id) ?? null,
            byte_offset: dataOffset + Number(startOffset(at)),
            byte_size: byteSize(at),
          };
        },
      });
    }
    return {
      status: "counted",
      total,
      by_class: Array.from(counts, ([class_id, count]) => ({
        class_id,
        class_name: classNames.get(class_id) ?? null,
        count,
      })).sort((a, b) => a.class_id - b.class_id),
    };
  } catch (cause) {
    budget.restore(mark);
    return { status: "unknown", ...issue(cause) };
  }
}

function inspectMetadata(
  bytes: Buffer,
  header: Header,
  size: number,
  budget: Budget,
  onTable: TableSink | undefined,
): UnitySerializedInspection {
  const { headerBytes, ...fields } = header;
  const reader = new BinaryReader(
    bytes,
    fields.endianness === "little",
    format,
  );
  const end = bytes
    .subarray(0, headerBytes + UNITY_VERSION_STRING_BYTES)
    .indexOf(0, headerBytes);
  if (end < 0 && bytes.length - headerBytes >= UNITY_VERSION_STRING_BYTES)
    throw decodeLimit(
      format,
      "Unity version exceeds the 1024-byte version field buffer. This release has no runtime override.",
      { name: "unity-version-bytes", maximum: UNITY_VERSION_STRING_BYTES },
      { field: "engine_version", offset: headerBytes },
    );
  if (end < 0)
    throw malformedInput(
      format,
      "Missing Unity version terminator in SerializedFile metadata.",
      { field: "engine_version", offset: headerBytes },
    );
  const engine_version = decodeUtf8PreservingBomOrNull(
    bytes.subarray(headerBytes, end),
  );
  if (engine_version === null)
    throw malformedInput(format, "Invalid UTF-8 in the Unity version.", {
      field: "engine_version",
      offset: headerBytes,
    });
  const target_platform = reader.i32(end + 1);
  const tree = reader.u8(end + 5);
  if (tree > 1)
    throw malformedInput(format, "Invalid type tree flag.", {
      field: "type_tree",
      offset: end + 5,
    });
  return {
    kind: "serialized-file",
    ...fields,
    engine_version,
    target_platform,
    type_tree: tree === 1,
    objects:
      fields.metadata_size > UNITY_TABLE_BYTES
        ? {
            status: "unknown",
            reason: "limit",
            detail:
              "SerializedFile metadata exceeds the 16 MiB Unity table buffer. This release has no runtime override. Extract the member for further inspection.",
          }
        : readObjects(
            reader,
            end + 6,
            {
              version: fields.format_version,
              tree: tree === 1,
              dataBytes: size - fields.data_offset,
              dataOffset: fields.data_offset,
              targetPlatform: target_platform,
              engineVersion: engine_version,
            },
            budget,
            onTable,
          ),
  };
}

export class UnitySerializedFileProbe {
  #bytes = Buffer.alloc(extendedHeaderBytes);
  #used = 0;
  #header: Result<Header, Issue> | undefined;

  constructor(private readonly size: number) {}

  write(chunk: Buffer): void {
    if (this.#used === this.#bytes.length) return;
    const added = chunk.copy(this.#bytes, this.#used);
    this.#used += added;
    if (this.#header !== undefined || this.#used < extendedHeaderBytes) return;
    this.#header = readHeader(this.#bytes, this.size);
    if (!this.#header.ok) return;
    const { headerBytes, metadata_size } = this.#header.value;
    const length =
      headerBytes +
      (metadata_size > UNITY_TABLE_BYTES
        ? UNITY_VERSION_STRING_BYTES + 5
        : metadata_size);
    if (length <= this.#used) return;
    const bytes = Buffer.alloc(length);
    this.#bytes.copy(bytes);
    this.#bytes = bytes;
    this.#used += chunk.copy(bytes, this.#used, added);
  }

  get metadataReady(): boolean {
    return this.#used === this.#bytes.length || this.#used === this.size;
  }

  finish(
    observedSize: number,
    budget: Budget,
    onTable?: TableSink,
  ): UnitySerializedInspection {
    if (this.size !== observedSize)
      return {
        kind: "unresolved",
        reason: "malformed",
        detail: "Member length differs from its declaration.",
      };
    const header =
      this.#header ??
      readHeader(this.#bytes.subarray(0, this.#used), observedSize);
    if (!header.ok) return { kind: "unresolved", ...header.error };
    const end = header.value.headerBytes + header.value.metadata_size;
    try {
      return inspectMetadata(
        this.#bytes.subarray(0, Math.min(this.#used, end)),
        header.value,
        observedSize,
        budget,
        onTable,
      );
    } catch (cause) {
      return { kind: "unresolved", ...issue(cause) };
    }
  }
}
