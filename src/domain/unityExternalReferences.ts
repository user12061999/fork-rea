import { z } from "zod";
import { appendToMapList } from "./appendToMapList.js";
import { digestSchema, prefixedDigestSchema } from "./digests.js";
import { uint32 } from "./formatMetadata/primitives.js";
import {
  unityInspectionFailureSchema,
  unityExternalDeclarationSchema as declaration,
  type UnityExternalDeclaration,
} from "./unityAsset.js";
import type { UnityObjectTable } from "./unitySerializedFile.js";

export const unityExternalFileSchema = z.strictObject({
  occurrence_id: prefixedDigestSchema("occ"),
  member_index: uint32.exactOptional(),
  sha256: digestSchema,
});
export const unityPayloadStatusSchema = z.enum([
  "read",
  "unsupported",
  "malformed",
  "limit",
]);
const targetObject = z.strictObject({
  index: uint32,
  class_id: z.int32(),
  class_name: z.string().nullable(),
  name: z.string().nullable(),
  payload_status: unityPayloadStatusSchema,
});

export const unityExternalResolutionSchema = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("missing_declaration") }),
  z.strictObject({
    status: z.literal("invalid_table"),
    failure: unityInspectionFailureSchema,
  }),
  z.strictObject({
    status: z.enum([
      "unsupported_path",
      "incomplete_scope",
      "missing_file",
      "ambiguous_file",
      "unavailable_file",
      "self_reference",
    ]),
    declaration,
  }),
  z.strictObject({
    status: z.enum(["missing_object", "ambiguous_object"]),
    declaration,
    file: unityExternalFileSchema,
  }),
  z.strictObject({
    status: z.literal("matched"),
    declaration,
    file: unityExternalFileSchema,
    object: targetObject,
  }),
]);

interface Link {
  readonly file_id: number;
  readonly path_id: string;
  readonly resolution: string;
  external?: z.output<typeof unityExternalResolutionSchema>;
}

export interface UnityExternalTarget {
  readonly file: z.output<typeof unityExternalFileSchema>;
  readonly objectCount: number;
}

export interface UnityExternalScope {
  readonly complete: boolean;
  readonly path: string;
  readonly files: (
    paths: ReadonlySet<string>,
  ) => Iterable<{ path: string; target: UnityExternalTarget | undefined }>;
}

interface Reference {
  readonly link: Link;
  readonly declaration: UnityExternalDeclaration;
}

export interface UnityExternalBatch extends UnityExternalTarget {
  readonly path: string;
  readonly references: Map<bigint, Reference[]>;
}

export function planUnityExternals(
  table: UnityObjectTable,
  rows: readonly { readonly links: readonly Link[] }[],
  scope: UnityExternalScope,
): UnityExternalBatch[] {
  const byId = new Map<number, Link[]>();
  for (const row of rows)
    for (const link of row.links) {
      if (link.resolution !== "external") continue;
      appendToMapList(byId, link.file_id, link);
    }
  const declarations = table.externals(new Set(byId.keys()));
  const byPath = new Map<string, Reference[]>();
  const directory = scope.path.slice(0, scope.path.lastIndexOf("/") + 1);
  for (const [id, links] of byId) {
    const entry = declarations.get(id)!;
    if (!entry.ok || entry.value === undefined) {
      for (const link of links)
        link.external = !entry.ok
          ? { status: "invalid_table", failure: entry.error }
          : { status: "missing_declaration" };
      continue;
    }
    const declaration = entry.value;
    const relative = declaration.path;
    const unsupported = /[\\:]|(?:^|\/)\.{0,2}(?:\/|$)/u.test(relative);
    if (unsupported || !scope.complete) {
      for (const link of links)
        link.external = {
          status: unsupported ? "unsupported_path" : "incomplete_scope",
          declaration,
        };
      continue;
    }
    const path = directory + relative;
    for (const link of links)
      appendToMapList(byPath, path, { link, declaration });
  }
  if (byPath.size === 0) return [];
  const files = new Map<
    string,
    UnityExternalTarget | "ambiguous_file" | "unavailable_file"
  >();
  for (const { path, target } of scope.files(new Set(byPath.keys()))) {
    files.set(
      path,
      files.has(path) ? "ambiguous_file" : (target ?? "unavailable_file"),
    );
  }
  const batches: UnityExternalBatch[] = [];
  for (const [path, refs] of byPath) {
    const target = files.get(path) ?? "missing_file";
    if (typeof target === "string" || path === scope.path) {
      for (const { link, declaration } of refs)
        link.external = {
          status: typeof target === "string" ? target : "self_reference",
          declaration,
        };
      continue;
    }
    const references = new Map<bigint, Reference[]>();
    for (const ref of refs)
      appendToMapList(references, BigInt(ref.link.path_id), ref);
    batches.push({ path, ...target, references });
  }
  return batches;
}

export function completeUnityExternal(
  batch: UnityExternalBatch,
  id: bigint,
  row: z.output<typeof targetObject> | null | undefined,
) {
  const file = batch.file;
  const object =
    row == null
      ? undefined
      : {
          index: row.index,
          class_id: row.class_id,
          class_name: row.class_name,
          name: row.name,
          payload_status: row.payload_status,
        };
  for (const { link, declaration } of batch.references.get(id)!) {
    link.external =
      object === undefined
        ? {
            status: row === null ? "ambiguous_object" : "missing_object",
            declaration,
            file,
          }
        : { status: "matched", declaration, file, object };
  }
}
