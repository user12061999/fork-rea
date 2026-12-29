import { digestSchema } from "./digests.js";
import { z } from "zod";
import { offset, uint32 } from "./formatMetadata/primitives.js";
import { unityFsMetadataSchema } from "./formatMetadata/packageAndGameMetadata.js";
import { FORMAT_TARGET_FAILURE_KINDS } from "./targetFailure.js";
import type { ParseFailure } from "./parseFailure.js";

const failure = {
  reason: z.enum([...FORMAT_TARGET_FAILURE_KINDS, "limit"]),
  detail: z.string().min(1),
  offset: offset.exactOptional(),
  field: z.string().exactOptional(),
  available_bytes: offset.exactOptional(),
  required_bytes: offset.exactOptional(),
};

export const unityInspectionFailureSchema = z.strictObject(failure);

export const unityExternalDeclarationSchema = z.strictObject({
  path: z.string(),
  guid_hex: z.string().regex(/^[a-f0-9]{32}$/u),
  type: z.int32(),
  prefix: z.string().exactOptional(),
});
export type UnityExternalDeclaration = z.output<
  typeof unityExternalDeclarationSchema
>;

export const unityPathIdSchema = z
  .string()
  .regex(/^(?:0|-?[1-9][0-9]{0,18})$/u);
const classCount = z.strictObject({
  class_id: z.int32(),
  class_name: z.string().nullable(),
  count: z.int().positive(),
});

const serializedFileSchema = z.strictObject({
  kind: z.literal("serialized-file"),
  format_version: uint32,
  metadata_size: uint32,
  data_offset: offset,
  endianness: z.enum(["little", "big"]),
  engine_version: z.string(),
  target_platform: z.int32(),
  type_tree: z.boolean(),
  build_settings: z
    .discriminatedUnion("status", [
      z.strictObject({
        status: z.literal("read"),
        object_index: uint32,
        path_id: unityPathIdSchema,
        scenes: z.array(z.string()),
      }),
      z.strictObject({ status: z.literal("unknown"), ...failure }),
    ])
    .exactOptional(),
  objects: z.discriminatedUnion("status", [
    z.strictObject({
      status: z.literal("counted"),
      total: uint32,
      by_class: z.array(classCount),
    }),
    z.strictObject({ status: z.literal("unknown"), ...failure }),
  ]),
});
const unresolved = z.strictObject({
  kind: z.literal("unresolved"),
  ...failure,
});
const memberSchema = z.strictObject({
  index: uint32,
  path: z.string().min(1),
  size: offset,
  offset,
  flags: uint32,
  sha256: digestSchema.exactOptional(),
  inspection: z
    .discriminatedUnion("kind", [serializedFileSchema, unresolved])
    .exactOptional(),
});
const bundleSchema = z.strictObject({
  directory_status: z.enum(["complete", "unknown"]),
  block_count: uint32.nullable(),
  node_count: uint32.nullable(),
  members: z.array(memberSchema),
  limitations: z.array(z.string()),
  failure: z.strictObject(failure).exactOptional(),
});
export type UnityBundleInspection = z.infer<typeof bundleSchema>;
export type UnitySerializedInspection =
  | z.infer<typeof serializedFileSchema>
  | z.infer<typeof unresolved>;
export const unityAssetSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("unityfs-header"),
    format_version: uint32,
    player_version: z.string(),
    engine_version: z.string(),
    declared_size: offset,
    flags: uint32,
    bundle: bundleSchema.exactOptional(),
    layout_status: unityFsMetadataSchema.shape.directory_status,
  }),
  serializedFileSchema,
  unresolved,
]);

export type UnityAsset = z.infer<typeof unityAssetSchema>;

export const unityInspectionIssue = (
  failure: ParseFailure,
): Omit<Extract<UnityAsset, { kind: "unresolved" }>, "kind"> => {
  const { kind, detail, field, offset } = failure;
  const extent = failure.kind === "truncated" ? failure.extent : undefined;
  return {
    reason: kind,
    detail,
    ...(field === undefined ? {} : { field }),
    ...(offset === undefined ? {} : { offset }),
    ...(extent === undefined
      ? {}
      : {
          available_bytes: extent.availableBytes,
          required_bytes: extent.requiredBytes,
        }),
  };
};
