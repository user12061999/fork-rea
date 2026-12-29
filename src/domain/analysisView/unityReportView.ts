import type { z } from "zod";
import { ok } from "../result.js";
import { unityBuildOwnerLookup, unityScriptName } from "../unityObjectLinks.js";
import type { UnityObjectRecord } from "../unityObjectPage.js";
import type {
  UnityProjectComparison,
  UnityProjectFiles,
} from "../unityProject.js";
import {
  boundedViewLimitations,
  boundedViewMessages,
  byteBoundedItemsPage,
  pageViewCoverage,
} from "./analysisViewCoverage.js";
import {
  INSPECT_ANALYSIS_VIEW_OPERATION,
  invalidAnalysisViewOperation,
  analysisViewPageTooLarge,
} from "./analysisViewErrors.js";
import {
  createAnalysisViewResultReader,
  type AnalysisViewParent,
} from "./analysisViewParent.js";
import { analysisViewDigest } from "./analysisViewProjection.js";
import { artifactInventoryPageSchema } from "./analysisViewResult.js";
import {
  byteBoundedItemsPageOwner,
  selectByteBoundedViewRows,
} from "./byteBoundedViewRows.js";
import type {
  UnityClassRow,
  UnityReportItem,
  UnityReportRequest,
} from "./unityReportSchema.js";
import { viewParentIdentity } from "./viewParentIdentity.js";

const readPage = createAnalysisViewResultReader(artifactInventoryPageSchema);
const requiresPage = () =>
  invalidAnalysisViewOperation(
    'For unity-report, select the saved inspect_analysis_view Evidence for an inventory page with collection "unity_objects". Use the page evidence_id, not its parent_evidence_id.',
  );
type Page = z.output<typeof artifactInventoryPageSchema>;
type UnityPageView = Extract<Page["view"], { collection: "unity_objects" }>;
type FileRole = "script" | "asset" | undefined;

function pageConsistent(page: Page) {
  const { view_digest, ...unsigned } = page;
  const { coverage, view, items } = page;
  const expected = pageViewCoverage(view.offset, items.length, coverage.total);
  return (
    (page.parent_operation === "inspect_artifact" ||
      page.parent_operation === "inventory_artifact") &&
    page.parent_digest === page.parent_evidence_id.slice(3) &&
    page.artifact.sha256 === page.manifest.root_sha256 &&
    items.length <= view.limit &&
    items.length <= Math.max(0, coverage.total - view.offset) &&
    coverage.examined === items.length &&
    coverage.status === expected.status &&
    coverage.next_offset === expected.next_offset &&
    coverage.exhausted === expected.exhausted &&
    (items.length > 0 || expected.exhausted) &&
    analysisViewDigest(unsigned) === view_digest
  );
}

function addClass(classes: Map<number, UnityClassRow>, row: UnityObjectRecord) {
  const { class_id, class_name, byte_size, index, path_id, name } = row;
  const group = classes.get(class_id);
  if (!group)
    classes.set(class_id, {
      kind: "class",
      class_id,
      class_name,
      objects: 1,
      serialized_bytes: byte_size,
      largest_object: { index, path_id, byte_size, name },
    });
  else {
    group.objects++;
    group.serialized_bytes += byte_size;
    if (byte_size > group.largest_object.byte_size)
      group.largest_object = { index, path_id, byte_size, name };
  }
}

function countReferences(
  comparison: Extract<UnityProjectComparison, { status: "candidate" }>,
  roles: readonly FileRole[],
  project_references: Record<
    "local" | "resolved" | "unresolved" | "null",
    number
  >,
) {
  if (roles[comparison.script_meta_index] !== "script") return false;
  for (const field of comparison.fields) {
    if (!("references" in field)) continue;
    for (const { status, target, guid } of field.references) {
      if (
        status === "resolved"
          ? !target || !guid || roles[target.file_index] !== "asset"
          : target !== undefined
      )
        return false;
      if (status === "local" || status === "resolved" || status === "null")
        project_references[status]++;
      else project_references.unresolved++;
    }
  }
  return true;
}

function projectFileRoles(
  files: UnityProjectFiles | undefined,
  sources: UnityPageView["project_sources"],
) {
  if (!files) return [];
  if (!sources || !files.some((file) => file.path === sources.scene_path))
    return undefined;
  const scripts = new Set(sources.script_meta_paths);
  const assets = new Set(sources.asset_paths);
  return files.map<FileRole>(({ path }) =>
    scripts.has(path) ? "script" : assets.has(path) ? "asset" : undefined,
  );
}

function summarize(
  rows: readonly UnityObjectRecord[],
  files: UnityProjectFiles | undefined,
  source: UnityPageView,
) {
  const roles = projectFileRoles(files, source.project_sources);
  if (!roles) return undefined;
  const classIds = source.class_ids && new Set(source.class_ids);
  const pathIds = source.path_ids && new Set(source.path_ids);
  const classes = new Map<number, UnityClassRow>();
  const details: UnityObjectRecord[] = [];
  const project_references = { local: 0, resolved: 0, unresolved: 0, null: 0 };
  const totals = {
    objects: rows.length,
    serialized_bytes: 0,
    game_objects: 0,
    mono_behaviours: 0,
    named_scripts: 0,
    missing_type_trees: 0,
    project_candidates: 0,
    project_references,
  };
  let previous = -1;
  for (const row of rows) {
    const { class_id, byte_size, index, project_comparison: comparison } = row;
    if (
      index <= previous ||
      (classIds && !classIds.has(class_id)) ||
      (pathIds && !pathIds.has(row.path_id))
    )
      return undefined;
    previous = index;
    totals.serialized_bytes += byte_size;
    addClass(classes, row);
    if (class_id === 1) {
      totals.game_objects++;
    }
    if (class_id === 141) details.push(row);
    if (class_id !== 114) continue;
    details.push(row);
    totals.mono_behaviours++;
    if (unityScriptName(row)) totals.named_scripts++;
    if (row.script_fields?.status === "no_type_tree")
      totals.missing_type_trees++;
    if (comparison?.status !== "candidate") continue;
    if (!countReferences(comparison, roles, project_references))
      return undefined;
    totals.project_candidates++;
  }
  const ranked = [...classes.values()].sort(
    (a, b) =>
      b.serialized_bytes - a.serialized_bytes || a.class_id - b.class_id,
  );
  return { totals, rows: [...ranked, ...details] };
}

function selectAssets(
  comparison: UnityProjectComparison,
  fields: ReadonlySet<string> | undefined,
): UnityProjectComparison {
  if (!fields || comparison.status !== "candidate") return comparison;
  return {
    ...comparison,
    fields: comparison.fields.map((field) => {
      if (!("references" in field)) return field;
      return {
        ...field,
        references: field.references.map((ref) => {
          const target = ref.target;
          if (!target) return ref;
          return {
            ...ref,
            target: {
              ...target,
              scalars: target.scalars.filter((scalar) =>
                fields.has(scalar.name),
              ),
            },
          };
        }),
      };
    }),
  };
}

function reportItem(
  row: UnityClassRow | UnityObjectRecord,
  ownerName: ReturnType<typeof unityBuildOwnerLookup>,
  fields: ReadonlySet<string> | undefined,
): UnityReportItem {
  if ("kind" in row) return row;
  const {
    index,
    path_id,
    payload_status,
    build_scenes,
    links,
    script_fields,
    project_comparison,
  } = row;
  if (row.class_id === 141)
    return {
      kind: "build-settings",
      index,
      path_id,
      payload_status,
      ...(build_scenes === undefined ? {} : { build_scenes }),
    };
  return {
    kind: "component",
    index,
    path_id,
    payload_status,
    script_name: unityScriptName(row) ?? null,
    game_object_name:
      project_comparison?.status === "candidate"
        ? project_comparison.game_object
        : (ownerName(row) ?? null),
    links,
    ...(script_fields === undefined ? {} : { script_fields }),
    ...(project_comparison === undefined
      ? {}
      : { project_comparison: selectAssets(project_comparison, fields) }),
  };
}

export function projectUnityReport(
  parent: AnalysisViewParent,
  view: UnityReportRequest,
) {
  if (
    parent.operation !== INSPECT_ANALYSIS_VIEW_OPERATION ||
    parent.predicateType !== "rea.analysis-view" ||
    typeof parent.normalizedResult !== "object" ||
    parent.normalizedResult === null ||
    !("kind" in parent.normalizedResult) ||
    parent.normalizedResult.kind !== "inventory"
  )
    return requiresPage();
  const parsed = readPage(parent);
  if (!parsed.ok) return parsed;
  const page = parsed.value;
  const { view: source, items, project_files } = page;
  if (
    source.collection !== "unity_objects" ||
    !items.every((row) => "links" in row)
  )
    return requiresPage();
  const summary = pageConsistent(page)
    ? summarize(items, project_files, source)
    : undefined;
  if (!summary)
    return invalidAnalysisViewOperation(
      "The saved Unity page has inconsistent coverage, digest, object selection or project file references. Use the original, unedited unity_objects page Evidence.",
    );
  const {
    occurrence_id,
    member_index,
    class_ids,
    path_ids,
    offset,
    decode_fields,
    resolve_external,
  } = source;
  const context = {
    ...viewParentIdentity(parent, INSPECT_ANALYSIS_VIEW_OPERATION),
    kind: view.kind,
    view,
    artifact: page.artifact,
    source_page: {
      inventory_parent_id: page.parent_evidence_id,
      occurrence_id,
      offset,
      coverage: page.coverage,
      inventory_complete: page.source_complete,
      byte_limited: page.byte_limited === true,
      ...(member_index === undefined ? {} : { member_index }),
      ...(resolve_external === undefined ? {} : { resolve_external }),
      ...(decode_fields === undefined ? {} : { decode_fields }),
      ...(class_ids === undefined ? {} : { class_ids }),
      ...(path_ids === undefined ? {} : { path_ids }),
    },
    totals: summary.totals,
    ...(project_files === undefined ? {} : { project_files }),
    limitations: boundedViewLimitations(parent, page.limitations),
    unknowns: boundedViewMessages(
      page.unknowns,
      parent.evidenceId,
      "unknowns",
      [
        "Totals and class rankings cover only the saved object page. Use source_page.coverage.next_offset with the inventory parent for more objects. Use coverage.next_offset with this same saved page for more report rows.",
        "Serialized bytes exclude external streams and do not measure memory, frame time or savings. Check the largest objects before optimizing. Project values cannot establish runtime gameplay or level order.",
      ],
    ),
  };
  const fields =
    view.asset_fields === undefined ? undefined : new Set(view.asset_fields);
  const ownerName = unityBuildOwnerLookup(items);
  const selected = selectByteBoundedViewRows(
    summary.rows,
    view,
    {
      matches: undefined,
      project: (row) => reportItem(row, ownerName, fields),
    },
    byteBoundedItemsPageOwner(parent.evidenceId, "unity-report", context),
  );
  return selected.ok
    ? ok(byteBoundedItemsPage(context, selected.value))
    : analysisViewPageTooLarge(
        parent.evidenceId,
        "The Unity report context or a single component exceeds the analysis-view page allowance.",
        {
          facet: "unity-report",
          narrowing:
            "Use asset_fields: [] to leave out asset scalars. For a smaller source page, select fewer project files or PathIDs in the original unity_objects request. The saved page still contains the full source rows.",
        },
      );
}
