import { z } from "zod";
import { BinaryReader } from "./binaryContainer.js";
import { Budget } from "./budget.js";
import { offset, uint32 } from "./formatMetadata/primitives.js";
import {
  decodeLimit,
  malformedInput,
  ParseFailureError,
} from "./parseFailure.js";
import { decodeUtf8PreservingBomOrNull } from "./strictUtf8.js";
import {
  unityProjectComparisonSchema,
  type UnityProjectSources,
  type UnityProjectFiles,
} from "./unityProject.js";
import {
  decodeUnityBehaviourFields,
  unityScriptFieldsSchema,
  type UnityBehaviourLayout,
} from "./unityBehaviourFields.js";
import {
  completeUnityExternal,
  planUnityExternals,
  unityExternalResolutionSchema,
  unityPayloadStatusSchema,
  type UnityExternalBatch,
  type UnityExternalScope,
} from "./unityExternalReferences.js";
import {
  UnitySerializedFileProbe,
  type UnityObjectTable,
} from "./unitySerializedFile.js";
import {
  UNITY_REPRESENTATION_BYTES,
  parseUnityRevision,
} from "./unityfsFormat.js";

import {
  unityPathIdSchema,
  type UnitySerializedInspection,
} from "./unityAsset.js";
export const unityLinkSchema = z.strictObject({
  field: z.enum(["m_Component", "m_GameObject", "m_Script", "script_field"]),
  file_id: z.int32(),
  path_id: unityPathIdSchema,
  resolution: z.enum([
    "local",
    "missing",
    "ambiguous",
    "external",
    "null",
    "invalid",
  ]),
  target_index: uint32.exactOptional(),
  target_class_id: z.int32().exactOptional(),
  external: unityExternalResolutionSchema.exactOptional(),
});
export const unityObjectRecordSchema = z.strictObject({
  index: uint32,
  path_id: unityPathIdSchema,
  type_index: uint32,
  class_id: z.int32(),
  class_name: z.string().nullable(),
  byte_offset: offset,
  byte_size: uint32,
  name: z.string().nullable(),
  payload_status: unityPayloadStatusSchema,
  links: z.array(unityLinkSchema),
  script_fields: unityScriptFieldsSchema.exactOptional(),
  project_comparison: unityProjectComparisonSchema.exactOptional(),
  build_scenes: z.array(z.string()).exactOptional(),
});
export type UnityObjectRecord = z.output<typeof unityObjectRecordSchema>;
export interface UnityObjectSelection {
  readonly offset: number;
  readonly limit: number;
  readonly class_ids?: readonly number[] | undefined;
  readonly path_ids?: readonly string[] | undefined;
  readonly resolve_external?: boolean | undefined;
  readonly decode_fields?: boolean | undefined;
  readonly project_sources?: UnityProjectSources | undefined;
}
export interface UnityObjectPage {
  readonly project_files?: UnityProjectFiles;
  readonly total: number;
  readonly items: UnityObjectRecord[];
  readonly byte_limited: boolean;
}

const objectPrefixBytes = 64 * 1024;
const named = new Set([
  21, 28, 43, 48, 49, 72, 74, 83, 89, 91, 115, 128, 142, 213,
]);
const components = new Set([
  4, 20, 23, 33, 64, 65, 81, 82, 95, 108, 114, 137, 198, 199, 212, 222, 223,
  224, 225,
]);
const format = "unity-serialized-object";

function hasSupportedLayout(table: UnityObjectTable): boolean {
  const revision = parseUnityRevision(table.engineVersion);
  if (table.targetPlatform !== 13 || revision === undefined) return false;
  const [major, minor] = revision;
  return (
    (major === 5 && (minor === 5 || minor === 6)) ||
    (major >= 2017 && major <= 2023) ||
    major === 6000
  );
}

function prefixLength(id: number, size: number): number | undefined {
  if (id === 1 || id === 114 || id === 141 || named.has(id))
    return Math.min(size, objectPrefixBytes);
  if (components.has(id)) return Math.min(12, size);
  return undefined;
}

function decodePayload(
  row: UnityObjectRecord,
  bytes: Buffer,
  little: boolean,
  layout: UnityBehaviourLayout | undefined,
): void {
  const reader = new BinaryReader(bytes, little, format);
  const range = (at: number, length: number) => {
    if (length < 0 || length > row.byte_size - at)
      throw malformedInput(format, "Field exceeds the serialized object.");
    if (length > bytes.length - at)
      throw decodeLimit(
        format,
        "Field exceeds the 64 KiB Unity object prefix. Extract the member for further inspection.",
        { name: "unity-object-prefix", maximum: objectPrefixBytes },
      );
    return reader.range(at, length, "object_field");
  };
  const count = (at: number) => {
    range(at, 4);
    const n = reader.i32(at);
    if (n < 0) throw malformedInput(format, "Negative Unity field length.");
    return n;
  };
  const stringAt = (at: number) => {
    const length = count(at);
    const value = decodeUtf8PreservingBomOrNull(range(at + 4, length));
    if (value === null)
      throw malformedInput(format, "Invalid UTF-8 in Unity string.");
    const end = at + 4 + Math.ceil(length / 4) * 4;
    range(at, end - at);
    return { value, end };
  };
  const link = (
    at: number,
    field: UnityObjectRecord["links"][number]["field"],
  ) => {
    range(at, 12);
    const file_id = reader.i32(at),
      path_id = String(reader.i64(at + 4));
    row.links.push({
      field,
      file_id,
      path_id,
      resolution:
        path_id === "0"
          ? "null"
          : file_id === 0
            ? "missing"
            : file_id > 0
              ? "external"
              : "invalid",
    });
    return row.links.length - 1;
  };
  try {
    const id = row.class_id;
    if (id === 1) {
      const n = count(0);
      range(4, n * 12);
      for (let i = 0; i < n; i++) link(4 + i * 12, "m_Component");
      row.name = stringAt(8 + n * 12).value;
    } else if (id === 141) {
      const n = count(0);
      range(4, n * 4);
      const scenes: string[] = [];
      let at = 4;
      for (let i = 0; i < n; i++) {
        const s = stringAt(at);
        scenes.push(s.value);
        at = s.end;
      }
      row.build_scenes = scenes;
    } else if (components.has(id)) {
      link(0, "m_GameObject");
      if (id === 114) {
        if (row.project_comparison !== undefined) {
          const enabled = reader.u8(12);
          row.project_comparison.build_enabled =
            enabled > 1 ? null : enabled === 1;
        }
        link(16, "m_Script");
        const name = stringAt(28);
        row.name = name.value;
        if (layout !== undefined)
          row.script_fields = decodeUnityBehaviourFields(layout, {
            reader,
            start: name.end,
            objectSize: row.byte_size,
            range,
            stringAt,
            pointerAt: (at) => link(at, "script_field"),
          });
      }
    } else row.name = stringAt(0).value;
    row.payload_status = "read";
  } catch (cause) {
    if (!(cause instanceof ParseFailureError)) throw cause;
    row.payload_status = cause.kind === "limit" ? "limit" : "malformed";
    if (layout !== undefined)
      row.script_fields = {
        status: row.payload_status,
        fields: [],
        detail: cause.message,
      };
  }
}

function findPathIds(table: UnityObjectTable, ids: Iterable<bigint>) {
  const targets = new Map<bigint, number | null | undefined>();
  for (const id of ids) targets.set(id, undefined);
  if (targets.size === 0) return targets;
  for (let i = 0; i < table.total; i++) {
    const id = table.pathId(i);
    if (targets.has(id))
      targets.set(id, targets.get(id) === undefined ? i : null);
  }
  return targets;
}

function resolveLocalLinks(
  table: UnityObjectTable,
  items: UnityObjectRecord[],
): void {
  function* requested() {
    for (const row of items)
      for (const link of row.links)
        if (link.resolution === "missing") yield BigInt(link.path_id);
  }
  const targets = findPathIds(table, requested());
  if (targets.size === 0) return;
  for (const row of items)
    for (const link of row.links) {
      if (link.resolution !== "missing") continue;
      const index = targets.get(BigInt(link.path_id));
      if (index === null) link.resolution = "ambiguous";
      else if (index !== undefined) {
        link.resolution = "local";
        link.target_index = index;
        link.target_class_id = table.classId(index);
      }
    }
}

type Prefix = { row: UnityObjectRecord; bytes: Buffer };

interface TargetSelection {
  readonly batch: UnityExternalBatch;
  readonly budget: Budget;
}

export class UnityObjectPageProbe {
  readonly #metadata: UnitySerializedFileProbe;
  #table: UnityObjectTable | undefined;
  #inspection: UnitySerializedInspection | undefined;
  #seen = 0;
  #parsed = false;
  #total = 0;
  #next = 0;
  readonly #prefixes: Prefix[] = [];
  readonly #items: UnityObjectRecord[] = [];
  readonly #layouts = new Map<number, UnityBehaviourLayout>();
  readonly #targets = new Map<bigint, UnityObjectRecord | null | undefined>();
  constructor(
    private readonly size: number,
    private readonly selection: UnityObjectSelection | TargetSelection,
    private readonly summaryBudget = new Budget(UNITY_REPRESENTATION_BYTES),
  ) {
    this.#metadata = new UnitySerializedFileProbe(size);
  }

  #select(table: UnityObjectTable): void {
    this.#table = table;
    const q = this.selection;
    const supported = hasSupportedLayout(table);
    if ("batch" in q) {
      const matches = findPathIds(table, q.batch.references.keys());
      for (const [id, index] of matches) {
        const row =
          typeof index === "number"
            ? this.#prepareRow(table, index, supported, q.budget, true)
            : index;
        this.#targets.set(id, row);
      }
    } else this.#selectPage(table, q, supported);
    this.#prefixes.sort((a, b) => a.row.byte_offset - b.row.byte_offset);
  }

  #selectPage(
    table: UnityObjectTable,
    q: UnityObjectSelection,
    supported: boolean,
  ) {
    const classes =
      q.class_ids === undefined ? undefined : new Set(q.class_ids);
    const paths = q.path_ids === undefined ? undefined : new Set(q.path_ids);
    const budget = new Budget(UNITY_REPRESENTATION_BYTES);
    let full = false;
    for (let i = 0; i < table.total; i++) {
      if (
        (classes !== undefined && !classes.has(table.classId(i))) ||
        (paths !== undefined && !paths.has(String(table.pathId(i))))
      )
        continue;
      if (this.#total++ < q.offset || full || this.#items.length >= q.limit)
        continue;
      const row = this.#prepareRow(table, i, supported, budget, false);
      if (row === undefined) full = true;
      else this.#items.push(row);
    }
  }

  #prepareRow(
    table: UnityObjectTable,
    index: number,
    supported: boolean,
    budget: Budget,
    target: boolean,
  ) {
    const record = table.row(index);
    const length = supported
      ? prefixLength(record.class_id, record.byte_size)
      : undefined;
    const fits = budget.tryCharge(
      1024 +
        (length ?? 0) *
          (record.class_id === 1 ? 48 : record.class_id === 141 ? 24 : 4),
    );
    if (!fits && !target) return undefined;
    const row: UnityObjectRecord = {
      ...record,
      ...(!target &&
      "project_sources" in this.selection &&
      this.selection.project_sources !== undefined &&
      record.class_id === 114
        ? {
            project_comparison: {
              status: "script_unavailable" as const,
              build_enabled: null,
              detail:
                "A verified external MonoScript name is required. Check the m_Script link.",
            },
          }
        : {}),
      payload_status: fits || length === undefined ? "unsupported" : "limit",
      name: null,
      links: [],
    };
    if (
      !target &&
      "decode_fields" in this.selection &&
      this.selection.decode_fields &&
      record.class_id === 114
    ) {
      const cached = this.#layouts.get(record.type_index);
      if (cached !== undefined) {
        if (!budget.tryCharge(cached.cost)) return undefined;
      } else if (!supported)
        row.script_fields = {
          status: "unsupported",
          fields: [],
          detail: "Unsupported Unity player layout.",
        };
      else {
        const layout = table.behaviourLayout(record.type_index, budget);
        if (layout === undefined)
          row.script_fields = { status: "no_type_tree" };
        else {
          if (layout.failure?.kind === "limit" && this.#items.length > 0)
            return undefined;
          this.#layouts.set(record.type_index, layout);
        }
      }
    }
    if (fits && length !== undefined)
      this.#prefixes.push({ row, bytes: Buffer.alloc(length) });
    return row;
  }

  write(chunk: Buffer): void {
    const start = this.#seen;
    this.#seen += chunk.length;
    if (!this.#parsed) {
      this.#metadata.write(chunk);
      if (!this.#metadata.metadataReady) return;
      this.#parsed = true;
      this.#inspection = this.#metadata.finish(
        this.size,
        this.summaryBudget,
        (table) => this.#select(table),
      );
    }
    for (let i = this.#next; i < this.#prefixes.length; i++) {
      const { row, bytes } = this.#prefixes[i]!;
      if (row.byte_offset >= this.#seen) break;
      const first = Math.max(start, row.byte_offset);
      const last = Math.min(this.#seen, row.byte_offset + bytes.length);
      if (first < last)
        chunk.copy(bytes, first - row.byte_offset, first - start, last - start);
      if (i === this.#next && row.byte_offset + bytes.length <= this.#seen)
        this.#next++;
    }
  }

  get inspection(): UnitySerializedInspection | undefined {
    return this.#inspection;
  }

  externalTargets(scope: UnityExternalScope) {
    return this.#table === undefined
      ? []
      : planUnityExternals(this.#table, this.#items, scope);
  }

  #decode(
    observedSize: number,
    expectedCount?: number,
  ): UnityObjectTable | undefined {
    if (
      observedSize !== this.size ||
      this.#seen !== this.size ||
      this.#table === undefined ||
      (expectedCount !== undefined && expectedCount !== this.#table.total)
    )
      return undefined;
    for (const { row, bytes } of this.#prefixes)
      decodePayload(
        row,
        bytes,
        this.#table.little,
        this.#layouts.get(row.type_index),
      );
    this.#layouts.clear();
    this.#prefixes.length = 0;
    return this.#table;
  }

  finishTargets(observedSize: number): boolean {
    if (
      !("batch" in this.selection) ||
      this.#decode(observedSize, this.selection.batch.objectCount) === undefined
    )
      return false;
    for (const [id, row] of this.#targets)
      completeUnityExternal(this.selection.batch, id, row);
    return true;
  }

  finish(
    observedSize: number,
    expectedCount?: number,
  ): UnityObjectPage | undefined {
    const table = this.#decode(observedSize, expectedCount);
    if (table === undefined || "batch" in this.selection) return undefined;
    const items = this.#items;
    resolveLocalLinks(table, items);
    return {
      items,
      total: this.#total,
      byte_limited:
        items.length <
        Math.min(
          this.selection.limit,
          Math.max(0, this.#total - this.selection.offset),
        ),
    };
  }
}
