import { z } from "zod";
import { digestSchema } from "./digests.js";
import { uint32 } from "./formatMetadata/primitives.js";
import { absoluteLocalPathStringSchema } from "./localPath.js";
import { unityPathIdSchema } from "./unityAsset.js";

const guid = z.string().regex(/^[0-9a-fA-F]{32}$/u);
export const unityScriptFileId = "11500000";
export const unityProjectSourcesSchema = z.strictObject({
  scene_path: absoluteLocalPathStringSchema.regex(/\.unity$/iu),
  script_meta_paths: z
    .array(absoluteLocalPathStringSchema.regex(/\.cs\.meta$/iu))
    .min(1),
  asset_paths: z
    .array(absoluteLocalPathStringSchema.regex(/\.(?:prefab|asset)$/iu))
    .optional()
    .describe(
      "Selected Unity text assets. Each path also selects its adjacent .meta file.",
    ),
});
export type UnityProjectSources = z.output<typeof unityProjectSourcesSchema>;
export const unityProjectFilesSchema = z.array(
  z.strictObject({ path: absoluteLocalPathStringSchema, sha256: digestSchema }),
);
export type UnityProjectFiles = z.output<typeof unityProjectFilesSchema>;
const scalar = z.strictObject({ name: z.string(), text: z.string() });
export const unityProjectReferenceStatusSchema = z.enum([
  "null",
  "local",
  "unselected",
  "ambiguous_guid",
  "missing_object",
  "ambiguous_object",
  "invalid_asset",
  "resolved",
]);
const reference = z.strictObject({
  file_id: unityPathIdSchema,
  guid: guid.exactOptional(),
  type: z.int32().exactOptional(),
  status: unityProjectReferenceStatusSchema,
  target: z
    .strictObject({
      file_index: uint32,
      class_id: z.int32(),
      scalars: z.array(scalar),
    })
    .exactOptional(),
});
const projectField = z.union([
  scalar.extend({ comparison: z.enum(["equal", "different"]).exactOptional() }),
  z.strictObject({ name: z.string(), references: z.array(reference) }),
  z.strictObject({ name: z.string(), status: z.literal("unsupported") }),
]);
export type UnityProjectReference = z.output<typeof reference>;
export type UnityProjectField = z.output<typeof projectField>;
const build = { build_enabled: z.boolean().nullable() };
export const unityProjectComparisonSchema = z.discriminatedUnion("status", [
  z.strictObject({
    ...build,
    status: z.enum([
      "script_unavailable",
      "owner_unavailable",
      "no_candidate",
      "ambiguous",
      "invalid_source",
      "limit",
    ]),
    detail: z.string(),
  }),
  z.strictObject({
    ...build,
    status: z.literal("candidate"),
    game_object: z.string(),
    game_object_file_id: unityPathIdSchema,
    component_file_id: unityPathIdSchema,
    script_guid: guid,
    script_meta_index: uint32,
    source_enabled: z.boolean().nullable(),
    fields: z.array(projectField),
  }),
]);
export type UnityProjectComparison = z.output<
  typeof unityProjectComparisonSchema
>;
