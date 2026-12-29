import { z } from "zod";
import { prefixedDigestSchema } from "../digests.js";
import { uint32 } from "../formatMetadata/primitives.js";
import { unityPathIdSchema } from "../unityAsset.js";
import { unityObjectRecordSchema } from "../unityObjectPage.js";
import { unityProjectFilesSchema } from "../unityProject.js";
import { viewResultBaseFields } from "./analysisViewBase.js";
import { analysisViewCoverageSchema } from "./analysisViewCoverage.js";
import { INSPECT_ANALYSIS_VIEW_OPERATION } from "./analysisViewErrors.js";

const count = z.int().nonnegative();
export const unityReportRequestSchema = z.strictObject({
  kind: z.literal("unity-report"),
  asset_fields: z
    .array(z.string())
    .optional()
    .describe(
      "Exact scalar names to include on referenced project assets. Omit to include all. An empty list keeps references without their scalars.",
    ),
  offset: count.default(0),
  limit: z.int().positive().default(64),
});
export type UnityReportRequest = z.output<typeof unityReportRequestSchema>;

const classRow = z.strictObject({
  kind: z.literal("class"),
  class_id: z.int32(),
  class_name: z.string().nullable(),
  objects: count,
  serialized_bytes: count,
  largest_object: unityObjectRecordSchema.pick({
    index: true,
    path_id: true,
    byte_size: true,
    name: true,
  }),
});
export type UnityClassRow = z.output<typeof classRow>;
const componentRow = unityObjectRecordSchema
  .pick({
    index: true,
    path_id: true,
    payload_status: true,
    links: true,
    script_fields: true,
    project_comparison: true,
  })
  .extend({
    kind: z.literal("component"),
    game_object_name: z.string().nullable(),
    script_name: z.string().nullable(),
  });
const scenesRow = unityObjectRecordSchema
  .pick({
    index: true,
    path_id: true,
    payload_status: true,
    build_scenes: true,
  })
  .extend({ kind: z.literal("build-settings") });

export const unityReportResultSchema = z.strictObject({
  ...viewResultBaseFields,
  kind: z.literal("unity-report"),
  parent_operation: z.literal(INSPECT_ANALYSIS_VIEW_OPERATION),
  view: unityReportRequestSchema,
  source_page: z.strictObject({
    inventory_parent_id: prefixedDigestSchema("ev"),
    occurrence_id: prefixedDigestSchema("occ"),
    member_index: uint32.exactOptional(),
    resolve_external: z.boolean().exactOptional(),
    decode_fields: z.boolean().exactOptional(),
    class_ids: z.array(z.int32()).exactOptional(),
    path_ids: z.array(unityPathIdSchema).exactOptional(),
    offset: count,
    coverage: analysisViewCoverageSchema,
    inventory_complete: z.boolean(),
    byte_limited: z.boolean(),
  }),
  totals: z.strictObject({
    objects: count,
    serialized_bytes: count,
    game_objects: count,
    mono_behaviours: count,
    named_scripts: count,
    missing_type_trees: count,
    project_candidates: count,
    project_references: z.strictObject({
      local: count,
      resolved: count,
      unresolved: count,
      null: count,
    }),
  }),
  project_files: unityProjectFilesSchema.exactOptional(),
  items: z.array(
    z.discriminatedUnion("kind", [classRow, componentRow, scenesRow]),
  ),
  byte_limited: z.boolean(),
});
export type UnityReportItem = z.output<
  typeof unityReportResultSchema
>["items"][number];
