import { completeSummaryView, selectedReportView } from "./analysisViewBase.js";
import {
  analysisViewInputError,
  analysisViewPageTooLarge,
  invalidAnalysisView,
} from "./analysisViewErrors.js";
import { viewParentIdentity } from "./viewParentIdentity.js";
import { appendToMapList } from "../appendToMapList.js";
import {
  artifactGraphManifestSchema,
  artifactInventoryCoverageSchema,
  artifactNodeSchema,
  artifactOccurrenceSchema,
  artifactOccurrenceRelationshipCoverage,
  artifactRootOccurrence,
  artifactEdgeSchema,
  integrityContradictionSchema,
} from "../artifactGraph.js";
import { artifactInspectionResultSchema } from "../artifactInspection.js";
import {
  artifactFormatMetadataSchema,
  type ArtifactFormatMetadata,
} from "../artifactFormatMetadata.js";
import { unityObjectRecordSchema } from "../unityObjectPage.js";
import {
  selectUnityGraphPage,
  type UnityDependencyGraph,
} from "./unityDependencyGraph.js";
import { unityProjectSourcesSchema } from "../unityProject.js";
import type {
  UnityExternalScope,
  UnityExternalTarget,
} from "../unityExternalReferences.js";
import { unityPathIdSchema, type UnityAsset } from "../unityAsset.js";
import { prefixedDigestSchema } from "../digests.js";
import { absoluteLocalPathStringSchema } from "../localPath.js";
import type { ArtifactOccurrence } from "../artifactGraph.js";
import { isImmutableJsonSnapshot } from "../immutableJson.js";
import { z } from "zod";
import { artifactReaderLimitsSchema } from "../artifactReaderLimits.js";
import type { AnalysisError } from "../analysisErrorBase.js";
import { sortedPrefix, uniqueSorted } from "../canonicalOrdering.js";
import { err, ok, type Result } from "../result.js";
import {
  hasCompleteInventoryCoverage,
  validateArtifactInventorySubject,
  parseArtifactInspectionInventoryResult,
  parseArtifactInventoryResult,
  ArtifactInventoryValidationError,
  type InventorySet,
} from "../artifactInventoryEvidence.js";
import type { ArtifactInspectionResult } from "../artifactInspection.js";
import { matchingViewFields, selectViewRows } from "./selectViewRows.js";
import {
  byteBoundedItemsPageOwner,
  selectByteBoundedViewRows,
} from "./byteBoundedViewRows.js";
import type { AnalysisViewParent } from "./analysisViewParent.js";
import {
  assertOwnedView,
  type AdmittedView,
  type SummaryAnalysisView,
} from "./analysisViewShape.js";
import { analysisViewResultInputError } from "./analysisViewParent.js";
import { ARTIFACT_INVENTORY_VIEW_CAVEATS } from "./artifactInventoryViewCaveats.js";
import {
  compileInventoryPathGlob,
  inventoryPathGlobSchema,
} from "./inventoryPathGlob.js";
import { androidOtaPayloadSummaryMetadataSchema } from "./androidOtaPayloadSummary.js";
import { androidVbmetaSummaryMetadataSchema } from "./androidVbmetaSummary.js";
import { mcubootSummaryMetadataSchema } from "./mcubootSummary.js";
import { ubiImageSummaryMetadataSchema } from "./ubiImageSummary.js";
import { systemdJournalObjectHeaderSchema } from "../formatMetadata/androidAndSystemMetadata.js";
import {
  espFlashImageSummaryMetadataSchema,
  summaryRootMetadata,
} from "./espFlashImageSummary.js";

const page = {
  kind: z.literal("inventory"),
  offset: z.number().int().nonnegative().default(0),
  limit: z.number().int().positive().default(64),
};

const filePage = {
  ...page,
  artifact_path: absoluteLocalPathStringSchema.describe(
    "Absolute local path of the inventoried root file to re-read for this page. Its digest must match. Evidence never selects the file.",
  ),
};
const unityView = z.strictObject({
  ...filePage,
  collection: z
    .literal("unity_objects")
    .describe(
      "Page one counted SerializedFile by object-table order. Select the APK or standalone bundle occurrence and, only for a bundle inside an APK, the nested member index.",
    ),
  occurrence_id: prefixedDigestSchema("occ"),
  member_index: z.uint32().optional(),
  dependency_graph: z
    .boolean()
    .optional()
    .describe(
      "Link the returned objects to their components and scripts. Include project_sources for scene and prefab references. Edges point into this page's nodes and identify their evidence row.",
    ),
  project_sources: unityProjectSourcesSchema
    .optional()
    .describe(
      "Compare MonoBehaviours to a selected Unity scene, script .cs.meta files and optional prefab or .asset paths with adjacent .meta files. Requires resolve_external: true. Project values are separate from build data.",
    ),
  decode_fields: z
    .boolean()
    .optional()
    .describe(
      "Set true to read supported top-level MonoBehaviour fields from the embedded TypeTree. Check script_fields.status. A missing tree leaves values unknown. Use resolve_external separately for script names.",
    ),
  resolve_external: z
    .boolean()
    .optional()
    .describe(
      "Set true to trace external pointers one hop to an exact relative path in the same container. Check links[].external.status. Omitted or false keeps only the reference IDs.",
    ),
  class_ids: z
    .array(z.int32())
    .optional()
    .describe(
      "Unity class IDs, e.g. [1] for GameObjects. An empty list matches nothing.",
    ),
  path_ids: z
    .array(unityPathIdSchema)
    .optional()
    .describe(
      "Exact signed decimal PathIDs within the file. Applied together with class_ids before paging.",
    ),
});

export const artifactInventoryViewRequestSchema = z.discriminatedUnion(
  "collection",
  [
    z.strictObject({
      ...page,
      collection: z.literal("occurrences"),
      occurrence_ids: z.array(prefixedDigestSchema("occ")).optional(),
      logical_paths: z.array(z.string()).optional(),
      entry_kinds: z
        .array(artifactOccurrenceSchema.shape.entry_kind)
        .optional(),
      artifact_kinds: z
        .array(artifactOccurrenceSchema.shape.artifact_kind)
        .optional()
        .describe(
          'Exact recognized artifact kinds, e.g. ["native-addon"]; [] matches none. Unrecognized bytes keep kind unknown.',
        ),
      path_globs: z
        .array(inventoryPathGlobSchema)
        .optional()
        .describe(
          'Whole-path globs over recorded logical paths, any of which may match: * and ? stay within one segment, a ** segment spans segments, e.g. ["lib/*/*.so"], ["META-INF/*"], ["*"] for root entries, ["assets/**"] for everything below; [] matches none. "." names the container itself and never matches.',
        ),
      order_by: z
        .strictObject({
          field: z.enum(["declared_size", "compressed_size"]),
          direction: z.enum(["ascending", "descending"]),
        })
        .optional()
        .describe(
          'Order selected rows by size before paging; unknown sizes come last and ties keep inventory order. Omit for inventory order. The container itself (".") is a sized row; add path_globs ["**"] to rank only its entries.',
        ),
      fields: z.array(artifactOccurrenceSchema.keyof()).optional(),
    }),
    z.strictObject({
      ...page,
      collection: z.literal("nodes"),
      artifact_ids: z.array(prefixedDigestSchema("art")).optional(),
      fields: z.array(artifactNodeSchema.keyof()).optional(),
    }),
    z.strictObject({
      ...page,
      collection: z.enum(["edges", "integrity_contradictions"]),
    }),
    unityView,
    z.strictObject({
      ...filePage,
      collection: z
        .literal("format_record_headers")
        .describe(
          "Per-record headers of the root artifact past its inline window (systemd journal object headers).",
        ),
    }),
  ],
);
export const artifactInventoryItemsSchema = z.array(
  z.union([
    artifactNodeSchema.partial().required({ artifact_id: true }).strict(),
    artifactOccurrenceSchema
      .partial()
      .required({
        occurrence_id: true,
        artifact_id: true,
        parent_occurrence_id: true,
      })
      .strict(),
    artifactEdgeSchema,
    integrityContradictionSchema,
    systemdJournalObjectHeaderSchema,
    unityObjectRecordSchema,
  ]),
);

const FORMAT_RECORD_HEADER_TOTALS: Readonly<
  Partial<Record<string, (metadata: ArtifactFormatMetadata) => number | null>>
> = {
  "systemd-journal": (metadata) =>
    metadata.kind === "systemd-journal" ? metadata.object_count : null,
};

const INVENTORY_SOURCE_REQUIRED =
  "Inventory views require inventory_artifact or inspect_artifact Evidence.";

export interface UnityObjectSource {
  readonly format: "apk" | "unityfs";
  readonly rootArtifactId: string;
  readonly rootSha256: string;
  readonly path: string;
  readonly occurrenceId: string;
  readonly sha256: string;
  readonly objectCount: number;
  readonly nested: { index: number; path: string; sha256: string } | undefined;
  readonly externalScope?: UnityExternalScope;
  readonly expandedBytes: number | undefined;
  readonly zipMembers: number | undefined;
}

function countedTarget(
  occurrence_id: string,
  sha256: string | undefined,
  asset: UnityAsset | undefined,
  member_index?: number,
): UnityExternalTarget | undefined {
  if (
    sha256 === undefined ||
    asset?.kind !== "serialized-file" ||
    asset.objects.status !== "counted"
  )
    return undefined;
  return {
    file: {
      occurrence_id,
      sha256,
      ...(member_index === undefined ? {} : { member_index }),
    },
    objectCount: asset.objects.total,
  };
}

function unityExternalScope(
  source: InventorySource,
  occurrence: ArtifactOccurrence,
  nested: UnityObjectSource["nested"],
): UnityExternalScope {
  const { inventory } = source;
  const complete = hasCompleteInventoryCoverage(inventory, "container-entries");
  if (
    nested !== undefined &&
    occurrence.unity_asset?.kind === "unityfs-header"
  ) {
    const bundle = occurrence.unity_asset.bundle!;
    return {
      path: nested.path,
      complete:
        complete &&
        bundle.directory_status === "complete" &&
        bundle.failure === undefined &&
        bundle.node_count === bundle.members.length,
      *files(paths) {
        for (const member of bundle.members) {
          if (!paths.has(member.path) || (member.flags & 1) !== 0) continue;
          const target =
            (member.flags & 4) !== 0
              ? countedTarget(
                  occurrence.occurrence_id,
                  member.sha256,
                  member.inspection,
                  member.index,
                )
              : undefined;
          yield { path: member.path, target };
        }
      },
    };
  }
  return {
    path: occurrence.logical_path,
    complete,
    *files(paths) {
      for (const row of inventory.occurrences) {
        if (
          !paths.has(row.logical_path) ||
          row.entry_kind !== "file" ||
          row.parent_occurrence_id !== occurrence.parent_occurrence_id
        )
          continue;
        const index =
          row.artifact_id === null
            ? undefined
            : nodesById(source).get(row.artifact_id);
        const target =
          !row.encrypted &&
          row.hash_status === "verified" &&
          index !== undefined
            ? countedTarget(
                row.occurrence_id,
                inventory.nodes[index]?.sha256,
                row.unity_asset,
              )
            : undefined;
        yield { path: row.logical_path, target };
      }
    },
  };
}

export const unityObjectPageSource = (
  parent: AnalysisViewParent,
  view: z.output<typeof unityView>,
): Result<UnityObjectSource, AnalysisError> => {
  if (view.project_sources !== undefined && !view.resolve_external)
    return invalidAnalysisView(
      "Set resolve_external to true for project_sources to compare verified external MonoScript names, or omit project_sources.",
      "resolve_external",
    );
  if (
    parent.operation !== "inventory_artifact" &&
    parent.operation !== "inspect_artifact"
  )
    return invalidInventorySource(INVENTORY_SOURCE_REQUIRED);
  const parsed = parseSource(parent);
  if (!parsed.ok) return parsed;
  const { inventory } = parsed.value;
  const { manifest } = inventory;
  const format = manifest.root_format;
  if (format !== "apk" && format !== "unityfs")
    return invalidAnalysisView(
      "Unity object pages need APK or UnityFS inventory Evidence.",
      "collection",
    );
  const occurrence = inventory.occurrences.find(
    (row) => row.occurrence_id === view.occurrence_id,
  );
  const node = inventory.nodes.find(
    (row) => row.artifact_id === occurrence?.artifact_id,
  );
  if (
    occurrence?.hash_status !== "verified" ||
    occurrence.entry_kind !== "file" ||
    node === undefined ||
    occurrence.unity_asset === undefined
  )
    return invalidAnalysisView(
      "Choose a verified file occurrence with unity_asset metadata from the inventory.",
      "occurrence_id",
    );
  let file = occurrence.unity_asset;
  let nested: UnityObjectSource["nested"];
  if (file.kind === "unityfs-header") {
    const member = file.bundle?.members.find(
      (m) => m.index === view.member_index,
    );
    if (
      format !== "apk" ||
      member?.sha256 === undefined ||
      member.inspection === undefined
    )
      return invalidAnalysisView(
        "Select the index of a readable serialized member from unity_asset.bundle.members.",
        "member_index",
      );
    file = member.inspection;
    nested = { index: member.index, path: member.path, sha256: member.sha256 };
  } else if (view.member_index !== undefined)
    return invalidAnalysisView(
      "Omit member_index when the occurrence itself is a SerializedFile.",
      "member_index",
    );
  if (file.kind !== "serialized-file" || file.objects.status !== "counted")
    return invalidAnalysisView(
      "Select a SerializedFile with counted objects. Inspect unresolved or unknown metadata for the failure reason.",
      nested === undefined ? "occurrence_id" : "member_index",
    );
  return ok({
    format,
    rootArtifactId: manifest.root_artifact_id,
    rootSha256: manifest.root_sha256,
    path: occurrence.logical_path,
    occurrenceId: occurrence.occurrence_id,
    sha256: node.sha256,
    objectCount: file.objects.total,
    nested,
    ...(view.resolve_external
      ? { externalScope: unityExternalScope(parsed.value, occurrence, nested) }
      : {}),
    expandedBytes: inventory.effectiveLimits?.expanded_bytes,
    zipMembers: inventory.effectiveLimits?.zip?.member_count,
  });
};

export interface FormatRecordPageSource {
  readonly format: string;
  readonly sha256: string;
  readonly total: number;
}

export const formatRecordPageSource = (
  parent: AnalysisViewParent,
): Result<FormatRecordPageSource, AnalysisError> => {
  const operation = parent.operation;
  if (operation !== "inventory_artifact" && operation !== "inspect_artifact")
    return invalidInventorySource(INVENTORY_SOURCE_REQUIRED);
  const parsed = parseSource(parent);
  if (!parsed.ok) return parsed;
  const {
    inventory: { manifest },
    rootMetadata: metadata,
  } = parsed.value;
  const total =
    metadata === null
      ? null
      : (FORMAT_RECORD_HEADER_TOTALS[manifest.root_format]?.(metadata) ?? null);
  if (total === null)
    return invalidAnalysisView(
      `format_record_headers pages per-record headers of a root artifact that retains them; ${manifest.root_format} inventory declares none.`,
    );
  return ok({
    format: manifest.root_format,
    sha256: manifest.root_sha256,
    total,
  });
};

export const artifactInventorySummarySchema = z.strictObject({
  effective_limits: artifactReaderLimitsSchema.exactOptional(),
  source_coverage: artifactInventoryCoverageSchema.exactOptional(),
  available_hash_status_counts: z
    .strictObject({
      verified: z.number().int().nonnegative(),
      mismatched: z.number().int().nonnegative(),
      unavailable: z.number().int().nonnegative(),
      "not-hashed": z.number().int().nonnegative(),
    })
    .exactOptional(),
  manifest: artifactGraphManifestSchema,
  root_format_metadata: z
    .union([
      artifactFormatMetadataSchema,
      espFlashImageSummaryMetadataSchema,
      androidOtaPayloadSummaryMetadataSchema,
      androidVbmetaSummaryMetadataSchema,
      mcubootSummaryMetadataSchema,
      ubiImageSummaryMetadataSchema,
    ])
    .exactOptional(),
  available_counts: z.strictObject({
    nodes: z.number().int().nonnegative(),
    occurrences: z.number().int().nonnegative(),
    edges: z.number().int().nonnegative(),
    integrity_contradictions: z.number().int().nonnegative(),
  }),
  observed_entry_kind_counts: z.strictObject({
    file: z.number().int().nonnegative(),
    directory: z.number().int().nonnegative(),
    symlink: z.number().int().nonnegative(),
    slice: z.number().int().nonnegative(),
    metadata: z.number().int().nonnegative().exactOptional(),
  }),
  source_complete: z.boolean(),
  inventory_evidence_ids: z.array(prefixedDigestSchema("ev")).min(1),
  inspection: z
    .strictObject({
      coverage: artifactInspectionResultSchema.shape.coverage,
      unexplored_branches:
        artifactInspectionResultSchema.shape.unexplored_branches,
    })
    .nullable(),
  limitation_count: z.number().int().nonnegative(),
});

const invalidInventorySource = (message: string) =>
  err(
    analysisViewInputError([
      { path: ["source"], reason: "invalid_value", message },
    ]),
  );

interface InventoryCounts {
  readonly kinds: Readonly<Record<ArtifactOccurrence["entry_kind"], number>>;
  readonly hashes: Readonly<Record<ArtifactOccurrence["hash_status"], number>>;
}

interface InventorySource {
  readonly inventory: InventorySet;
  readonly evidenceIds: readonly string[];
  readonly inspection: ArtifactInspectionResult | null;
  readonly rootMetadata: ArtifactFormatMetadata | null;
  nodeIndex?: ReadonlyMap<string, number>;
  byId?: ReadonlyMap<string, number>;
  byPath?: ReadonlyMap<string, readonly number[]>;
  byKind?: ReadonlyMap<ArtifactOccurrence["entry_kind"], readonly number[]>;
  counts?: InventoryCounts;
}

const checkedSources = new WeakMap<
  object,
  { readonly operation: string; readonly source: InventorySource }
>();

const parseSource = (
  parent: AnalysisViewParent,
): Result<InventorySource, AnalysisError> => {
  const key = parent.normalizedResult;
  const reusable =
    parent.sealedResult === true &&
    typeof key === "object" &&
    key !== null &&
    isImmutableJsonSnapshot(key);
  const cached = reusable ? checkedSources.get(key) : undefined;
  if (cached !== undefined && cached.operation === parent.operation) {
    try {
      validateArtifactInventorySubject(parent.subject, {
        manifest: cached.source.inventory.manifest,
        root_digest: cached.source.inventory.rootDigest,
      });
    } catch (cause: unknown) {
      return sourceFailure(parent.normalizedResult, cause);
    }
    return ok(cached.source);
  }
  const parsed = parseSourceUncached(parent);
  if (parsed.ok && reusable)
    checkedSources.set(key, {
      operation: parent.operation,
      source: parsed.value,
    });
  return parsed;
};

const parseSourceUncached = (
  parent: AnalysisViewParent,
): Result<InventorySource, AnalysisError> => {
  try {
    const { normalizedResult, subject, operation } = parent;
    const source =
      operation === "inventory_artifact"
        ? {
            inventory: parseArtifactInventoryResult(normalizedResult, subject),
            evidenceIds: [],
            inspection: null,
          }
        : parseArtifactInspectionInventoryResult(normalizedResult, subject);
    const rootMetadata =
      artifactRootOccurrence(source.inventory)?.format_metadata ?? null;
    return ok({ ...source, rootMetadata });
  } catch (cause: unknown) {
    return sourceFailure(parent.normalizedResult, cause);
  }
};

const sourceFailure = (
  input: unknown,
  cause: unknown,
): Result<never, AnalysisError> => {
  if (cause instanceof z.ZodError)
    return err(analysisViewResultInputError(input, cause));
  if (!(cause instanceof ArtifactInventoryValidationError)) throw cause;
  return invalidInventorySource(cause.message);
};

function selectUnityRows(
  page: NonNullable<AnalysisViewParent["formatRecordPage"]>,
  view: z.output<typeof unityView>,
  evidenceId: string,
  pageContext: object,
) {
  if (view.dependency_graph) {
    if (!page.items.every((row) => "links" in row))
      return invalidAnalysisView(
        "Select a Unity object page to build a dependency graph.",
      );
    const files = page.project_files;
    const scene = view.project_sources?.scene_path;
    const sceneIndex = files?.findIndex((file) => file.path === scene) ?? -1;
    const graph = selectUnityGraphPage(
      page.items.slice(0, view.limit),
      files && sceneIndex >= 0 ? { files, sceneIndex } : undefined,
      byteBoundedItemsPageOwner(evidenceId, view.collection, {
        ...pageContext,
        dependency_graph: { nodes: [], edges: [] },
      }),
    );
    if (!graph)
      return analysisViewPageTooLarge(
        evidenceId,
        "The Unity dependency graph and its source row exceed the analysis-view page allowance.",
        {
          facet: view.collection,
          narrowing:
            "Omit dependency_graph to read the original links. Select fewer project sources if the row still exceeds the allowance.",
        },
      );
    return ok({
      ...graph,
      total: page.total,
      byte_limited: page.byte_limited === true || graph.byte_limited,
    });
  }
  const selected = selectByteBoundedViewRows(
    page.items,
    { offset: 0, limit: view.limit },
    { project: (row) => row, matches: undefined },
    byteBoundedItemsPageOwner(evidenceId, view.collection, pageContext),
  );
  if (!selected.ok)
    return view.resolve_external ||
      view.decode_fields ||
      view.project_sources !== undefined
      ? analysisViewPageTooLarge(
          evidenceId,
          "One expanded Unity object exceeds the analysis-view page allowance.",
          {
            facet: view.collection,
            narrowing:
              "Omit " +
              [
                view.resolve_external && "resolve_external",
                view.decode_fields && "decode_fields",
                view.project_sources && "project_sources",
              ]
                .filter(Boolean)
                .join(" and ") +
              " to read the source row and its reference IDs. Extract the member to inspect data that exceeds one page.",
          },
        )
      : selected;
  return ok({
    rows: selected.value.rows,
    total: page.total,
    byte_limited: page.byte_limited === true || selected.value.byte_limited,
  });
}

export const projectArtifactInventoryView = (
  parent: AnalysisViewParent,
  view: AdmittedView,
) => {
  const operation = parent.operation;
  if (operation !== "inventory_artifact" && operation !== "inspect_artifact")
    return invalidInventorySource(INVENTORY_SOURCE_REQUIRED);
  if (view.kind !== "summary" && view.kind !== "inventory")
    return invalidAnalysisView(
      "Artifact Evidence supports summary and inventory views.",
    );
  assertOwnedView<
    SummaryAnalysisView | z.output<typeof artifactInventoryViewRequestSchema>
  >(view, "summary", "inventory");
  const parsed = parseSource(parent);
  if (!parsed.ok) return parsed;
  const source = parsed.value;
  const { inventory, inspection, rootMetadata } = source;
  const evidenceIds =
    inspection === null ? [parent.evidenceId] : source.evidenceIds;
  const sourceCoverage = { source_coverage: inventory.coverage };
  const includeHashCounts =
    view.kind === "inventory" ||
    inventory.manifest.root_format === "godot-pck" ||
    inventory.manifest.root_format === "unityfs" ||
    inventory.manifest.root_format === "wxapkg" ||
    inventory.manifest.root_format === "iso9660" ||
    inventory.manifest.root_format === "tar" ||
    inventory.manifest.root_format === "ar" ||
    inventory.manifest.root_format === "dotnet-resources" ||
    inventory.manifest.root_format === "nso" ||
    inventory.manifest.root_format === "nro" ||
    inventory.manifest.root_format === "pyinstaller" ||
    inventory.manifest.root_format === "node-sea" ||
    inventory.manifest.root_format === "intel-hex" ||
    inventory.manifest.root_format === "srec" ||
    inventory.manifest.root_format === "esp-image" ||
    inventory.manifest.root_format === "uf2" ||
    inventory.manifest.root_format === "dfuse" ||
    inventory.manifest.root_format === "amiga-hunk" ||
    inventory.manifest.root_format === "bflt" ||
    inventory.manifest.root_format === "esp-flash-image" ||
    inventory.manifest.root_format === "fit" ||
    inventory.manifest.root_format === "swf" ||
    inventory.manifest.root_format === "mcuboot" ||
    inventory.manifest.root_format === "game-boy-rom" ||
    inventory.manifest.root_format === "gba-rom" ||
    inventory.manifest.root_format === "nds" ||
    inventory.manifest.root_format === "lua-bytecode" ||
    inventory.manifest.root_format === "mega-drive-rom" ||
    inventory.manifest.root_format === "n64-rom" ||
    inventory.manifest.root_format === "psx-exe" ||
    inventory.manifest.root_format === "qualcomm-mbn" ||
    inventory.manifest.root_format === "apple-img4" ||
    inventory.manifest.root_format === "apple-pef" ||
    inventory.manifest.root_format === "mql-program" ||
    inventory.manifest.root_format === "esp8266-image" ||
    inventory.manifest.root_format === "android-ota-payload" ||
    inventory.manifest.root_format === "android-vbmeta" ||
    inventory.manifest.root_format === "android-dtbo" ||
    inventory.manifest.root_format === "android-sparse-image" ||
    inventory.manifest.root_format === "ubi-image" ||
    inventory.manifest.root_format === "windows-prefetch" ||
    inventory.manifest.root_format === "romfs";
  const counts = inventoryCounts(source);
  const limitations = uniqueSorted([
    ...parent.limitations,
    ...inventory.limitations,
    ...(inspection?.limitations ?? []),
  ]);
  const shared = {
    ...viewParentIdentity(parent, operation),
    artifact: {
      path: parent.artifact?.path ?? "",
      sha256: inventory.manifest.root_sha256,
    },
    limitations,
    unknowns: [
      "Inventory does not establish application runtime behavior or complete format-specific analysis.",
      ...(view.kind === "inventory" &&
      view.collection === "unity_objects" &&
      view.dependency_graph
        ? [
            "The dependency graph covers reported pointers on this page only. Candidate edges are inferred. A null destination retains the pointer status. Use row_index to find the source item's index and coverage.next_offset to continue.",
          ]
        : []),
      ...(view.kind === "inventory" &&
      view.collection === "unity_objects" &&
      view.project_sources !== undefined
        ? [
            "Project candidates depend on matching GameObject and script names within the selected files. Project values and GUIDs do not establish build identity, prefab overrides or runtime behavior. File indices refer to project_files.",
          ]
        : []),
      ...(view.kind === "inventory" &&
      view.collection === "unity_objects" &&
      view.decode_fields
        ? [
            "MonoBehaviour fields describe serialized values only. Check script_fields.status for each component. Missing TypeTrees and unread fields leave values unknown.",
          ]
        : []),
      ...(view.kind === "inventory" &&
      view.collection === "unity_objects" &&
      view.resolve_external
        ? [
            "External matches are inferred from a unique relative path and PathID in this container. They do not verify GUIDs, other containers or runtime binding.",
          ]
        : []),
      ...(inventory.coverage.status === "unknown"
        ? [ARTIFACT_INVENTORY_VIEW_CAVEATS.unknownTraversal]
        : []),
      ...(counts.hashes.unavailable > 0 || counts.hashes["not-hashed"] > 0
        ? [ARTIFACT_INVENTORY_VIEW_CAVEATS.unknownContentHashes]
        : []),
      ...(inventory.complete
        ? []
        : [
            "Parent inventory is partial; counts and exhausted pages cover only available records. Missing matches do not establish absence.",
          ]),
    ],
  } satisfies {
    parent_evidence_id: string;
    parent_operation: "inspect_artifact" | "inventory_artifact";
    parent_digest: string;
    artifact: { path: string; sha256: string };
    limitations: readonly string[];
    unknowns: readonly string[];
  };
  if (view.kind === "summary") {
    const examined =
      inventory.nodes.length +
      inventory.occurrences.length +
      inventory.edges.length;
    return completeSummaryView(
      shared,
      view,
      {
        ...(inventory.effectiveLimits === undefined
          ? {}
          : { effective_limits: inventory.effectiveLimits }),
        manifest: inventory.manifest,
        available_counts: {
          nodes: inventory.nodes.length,
          occurrences: inventory.occurrences.length,
          edges: inventory.edges.length,
          integrity_contradictions: inventory.integrityContradictions.length,
        },
        observed_entry_kind_counts: {
          file: counts.kinds.file,
          directory: counts.kinds.directory,
          symlink: counts.kinds.symlink,
          slice: counts.kinds.slice,
          ...(counts.kinds.metadata === 0
            ? {}
            : { metadata: counts.kinds.metadata }),
        },
        ...(includeHashCounts
          ? { available_hash_status_counts: counts.hashes }
          : {}),
        source_complete: inventory.complete,
        ...sourceCoverage,
        inventory_evidence_ids: [...evidenceIds],
        ...(rootMetadata === null
          ? {}
          : { root_format_metadata: summaryRootMetadata(rootMetadata) }),
        inspection:
          inspection === null
            ? null
            : {
                coverage: inspection.coverage,
                unexplored_branches: inspection.unexplored_branches,
              },
        limitation_count: limitations.length,
      },
      examined,
    );
  }
  const pageDetails = {
    ...(view.collection === "unity_objects" &&
    parent.formatRecordPage?.project_files !== undefined
      ? { project_files: parent.formatRecordPage.project_files }
      : {}),
    manifest: inventory.manifest,
    inventory_evidence_ids: [...evidenceIds],
    source_complete: inventory.complete,
    ...sourceCoverage,
  };
  const pageContext = {
    kind: "inventory" as const,
    view,
    ...pageDetails,
    ...shared,
  };
  const inventoryPage = <Items extends readonly unknown[]>(
    page: {
      rows: Items;
      total: number;
      byte_limited?: boolean;
      dependency_graph?: UnityDependencyGraph;
    },
    matchingTotal = page.total,
  ) =>
    selectedReportView(
      shared,
      view,
      {
        ...pageDetails,
        ...(page.dependency_graph
          ? { dependency_graph: page.dependency_graph }
          : {}),
        ...(page.byte_limited ? { byte_limited: true as const } : {}),
      },
      { rows: page.rows, total: matchingTotal },
    );
  if (
    view.collection === "format_record_headers" ||
    view.collection === "unity_objects"
  ) {
    const page = parent.formatRecordPage;
    if (page === undefined)
      return invalidAnalysisView(
        view.collection +
          " pages require the inventoried root file. This source cannot reopen it. Use an evidence-file source with the parent evidence_id and provide the root in view.artifact_path.",
      );
    if (view.collection === "unity_objects") {
      const selected = selectUnityRows(
        page,
        view,
        parent.evidenceId,
        pageContext,
      );
      return selected.ok ? inventoryPage(selected.value) : selected;
    }
    return inventoryPage({ rows: [...page.items], total: page.total });
  }
  const owner = byteBoundedItemsPageOwner(
    parent.evidenceId,
    view.collection,
    pageContext,
  );
  const deliverRows = <Source, Row>(
    rows: readonly Source[],
    project: (row: Source) => Row,
    candidateIndices?: readonly number[],
    matches?: (row: Source) => boolean,
    matchingTotal?: number,
  ) => {
    const selection = { matches, project, candidateIndices };
    const page = selectByteBoundedViewRows(rows, view, selection, owner);
    if (page.ok) return inventoryPage(page.value, matchingTotal);
    const single = { ...view, limit: 1 };
    return inventoryPage(
      selectViewRows(rows, single, matches, project, candidateIndices),
      matchingTotal,
    );
  };
  if (view.collection === "occurrences") {
    const rows = inventory.occurrences;
    const { candidateIndices, matches } = occurrenceSelection(source, view);
    const total = candidateIndices?.length ?? rows.length;
    const indices =
      view.order_by === undefined
        ? candidateIndices
        : sizeOrder(rows, candidateIndices, view.order_by, total, view);
    const { fields } = view;
    return deliverRows(
      rows,
      (row) => selectOccurrenceFields(row, fields),
      indices,
      matches,
      view.order_by === undefined ? undefined : total,
    );
  }
  if (view.collection === "nodes") {
    const { fields } = view;
    return deliverRows(
      inventory.nodes,
      (row) =>
        fields === undefined
          ? row
          : { ...selectFields(row, fields), artifact_id: row.artifact_id },
      nodeIndices(source, view.artifact_ids),
    );
  }
  return view.collection === "edges"
    ? deliverRows(inventory.edges, (row) => row)
    : deliverRows(inventory.integrityContradictions, (row) => row);
};

const sizeOrder = (
  rows: readonly ArtifactOccurrence[],
  selected: number[] | undefined,
  { field, direction }: NonNullable<OccurrenceView["order_by"]>,
  total: number,
  { offset, limit }: OccurrenceView,
): number[] => {
  if (offset >= total) return [];
  const end = Math.min(total, offset + limit);
  const sign = direction === "ascending" ? 1 : -1;
  const compare = (left: number, right: number) => {
    const a = rows[left]![field];
    const b = rows[right]![field];
    if (a === b) return left - right;
    if (a === null) return 1;
    if (b === null) return -1;
    return (a - b) * sign;
  };
  return end === 1 || end <= total / 4
    ? sortedPrefix(selected ?? rows.keys(), end, compare)
    : (selected ?? rows.map((_, index) => index)).sort(compare);
};

const inventoryCounts = (source: InventorySource): InventoryCounts => {
  if (source.counts !== undefined) return source.counts;
  const kinds = { file: 0, directory: 0, symlink: 0, slice: 0, metadata: 0 };
  const hashes = {
    verified: 0,
    mismatched: 0,
    unavailable: 0,
    "not-hashed": 0,
  };
  for (const occurrence of source.inventory.occurrences) {
    kinds[occurrence.entry_kind]++;
    if (occurrence.entry_kind === "file" || occurrence.entry_kind === "slice")
      hashes[occurrence.hash_status]++;
  }
  source.counts = Object.freeze({
    kinds: Object.freeze(kinds),
    hashes: Object.freeze(hashes),
  });
  return source.counts;
};

type OccurrenceView = Extract<
  z.output<typeof artifactInventoryViewRequestSchema>,
  { kind: "inventory"; collection: "occurrences" }
>;

const occurrenceSelection = (
  source: InventorySource,
  view: OccurrenceView,
): {
  readonly candidateIndices?: number[];
  readonly matches?: (row: ArtifactOccurrence) => boolean;
} => {
  const selectors = [
    view.occurrence_ids,
    view.logical_paths,
    view.entry_kinds,
    view.artifact_kinds,
    view.path_globs,
  ];
  if (selectors.every((selector) => selector === undefined)) return {};
  if (selectors.some((selector) => selector?.length === 0))
    return { candidateIndices: [] };
  const rows = source.inventory.occurrences;
  const matchesFields = matchingViewFields<ArtifactOccurrence>([
    ["logical_path", view.logical_paths],
    ["entry_kind", view.entry_kinds],
    ["artifact_kind", view.artifact_kinds],
  ]);
  const globs = view.path_globs?.map(compileInventoryPathGlob);
  const matches = (row: ArtifactOccurrence) =>
    matchesFields?.(row) !== false &&
    (globs === undefined ||
      (row.logical_path !== "." &&
        globs.some((glob) => glob(row.logical_path))));
  const exact = exactCandidates(source, view);
  if (exact !== undefined) {
    const candidateIndices = exact.filter((index) => matches(rows[index]!));
    if (view.order_by === undefined)
      candidateIndices.sort((left, right) => left - right);
    return { candidateIndices };
  }
  if (view.order_by === undefined) return { matches };
  const candidateIndices: number[] = [];
  for (let index = 0; index < rows.length; index++) {
    if (matches(rows[index]!)) candidateIndices.push(index);
  }
  return { candidateIndices };
};

const indicesForValues = <Value>(
  values: readonly Value[] | undefined,
  index: ReadonlyMap<Value, number | readonly number[]>,
): number[] => [...new Set(values)].flatMap((value) => index.get(value) ?? []);

const identityIndex = <Row>(
  rows: readonly Row[],
  identity: (row: Row) => string,
): ReadonlyMap<string, number> => {
  const lookup = new Map<string, number>();
  for (let index = 0; index < rows.length; index++)
    lookup.set(identity(rows[index]!), index);
  return lookup;
};

const occurrenceGroups = <Key extends "logical_path" | "entry_kind">(
  rows: readonly ArtifactOccurrence[],
  key: Key,
): ReadonlyMap<ArtifactOccurrence[Key], readonly number[]> => {
  const lookup = new Map<ArtifactOccurrence[Key], number[]>();
  for (let index = 0; index < rows.length; index++)
    appendToMapList(lookup, rows[index]![key], index);
  return lookup;
};

const exactCandidates = (
  source: InventorySource,
  view: OccurrenceView,
): number[] | undefined => {
  const rows = source.inventory.occurrences;
  if (view.occurrence_ids !== undefined) {
    source.byId ??= identityIndex(rows, (row) => row.occurrence_id);
    return indicesForValues(view.occurrence_ids, source.byId);
  }
  if (view.logical_paths !== undefined) {
    source.byPath ??= occurrenceGroups(rows, "logical_path");
    return indicesForValues(view.logical_paths, source.byPath);
  }
  if (view.entry_kinds !== undefined) {
    source.byKind ??= occurrenceGroups(rows, "entry_kind");
    return indicesForValues(view.entry_kinds, source.byKind);
  }
  return undefined;
};

const nodesById = (source: InventorySource) =>
  (source.nodeIndex ??= identityIndex(
    source.inventory.nodes,
    (row) => row.artifact_id,
  ));

const nodeIndices = (
  source: InventorySource,
  ids: string[] | undefined,
): number[] | undefined => {
  if (ids === undefined) return undefined;
  if (ids.length === 0) return [];
  return indicesForValues(ids, nodesById(source)).sort(
    (left, right) => left - right,
  );
};

const selectFields = <Row extends object>(
  row: Row,
  fields: readonly (keyof Row)[],
): Partial<Row> => {
  const selected: Partial<Row> = {};
  for (const field of fields) {
    const value = row[field];
    if (value !== undefined) selected[field] = value;
  }
  return selected;
};

const selectOccurrenceFields = (
  row: ArtifactOccurrence,
  fields: OccurrenceView["fields"],
) =>
  fields === undefined
    ? row
    : {
        ...selectFields(row, fields),
        ...(fields.includes("relationship_coverage")
          ? {
              relationship_coverage:
                artifactOccurrenceRelationshipCoverage(row),
            }
          : {}),
        occurrence_id: row.occurrence_id,
        artifact_id: row.artifact_id,
        parent_occurrence_id: row.parent_occurrence_id,
      };
