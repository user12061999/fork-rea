import {
  artifactIdForContent,
  occurrenceIdForLocation,
  artifactEdgeId,
  artifactGraphDigest,
  artifactManifestId,
} from "../artifactIdentity.js";
import { afterEach, expect, it, vi } from "vitest";
import { ARTIFACT_COMPARISON_EXAMPLE } from "../../contracts/artifactComparisonExample.js";
import {
  artifactInventoryResultSchema,
  type ArtifactInventoryResult,
} from "../artifactGraph.js";
import { freezeJsonSnapshot } from "../immutableJson.js";
import { projectAnalysisError } from "../analysisErrorProjection.js";
import type { UnityObjectRecord } from "../unityObjectPage.js";
import { resolve } from "node:path";
import { analysisViewRequestSchema } from "./analysisViewRequest.js";
import {
  artifactInventoryViewRequestSchema,
  projectArtifactInventoryView,
  unityObjectPageSource,
} from "./artifactInventoryView.js";
import type { AnalysisViewParent } from "./analysisViewParent.js";
import { changedEvidenceSubject } from "../../../tests/fixtures/evidenceSubject.js";
import { projectAnalysisView, sealAnalysisView } from "./analysisView.js";
import { ANALYSIS_VIEW_PAGE_BYTES } from "./analysisViewErrors.js";

const carrier = ARTIFACT_COMPARISON_EXAMPLE.left;
const fixtureManifest = (inventory: ArtifactInventoryResult) => {
  const graph = artifactGraphDigest({
    nodes: inventory.nodes,
    occurrences: inventory.occurrences,
    edges: inventory.edges,
    contradictions: inventory.integrity_contradictions,
  });
  return {
    ...inventory.manifest,
    node_count: inventory.nodes.length,
    occurrence_count: inventory.occurrences.length,
    edge_count: inventory.edges.length,
    graph_sha256: graph,
    manifest_id: artifactManifestId(inventory.manifest.root_artifact_id, graph),
  };
};

const freshInventory = (version: "current" | "historical" = "current") => {
  const inventory = artifactInventoryResultSchema.parse(
    carrier.normalized_result,
  );
  const root = inventory.occurrences[0]!;
  if (version === "historical") delete root.relationship_coverage;
  const rootNode = inventory.nodes[0]!;
  root.artifact_kind = "container";
  root.artifact_format = "zip";
  rootNode.format = "zip";
  const sha256 = "1".repeat(64);
  const child = {
    ...root,
    occurrence_id: occurrenceIdForLocation({
      rootArtifactId: rootNode.artifact_id,
      logicalPath: "child.txt",
      entryKind: "file",
    }),
    artifact_id: artifactIdForContent(sha256),
    parent_occurrence_id: root.occurrence_id,
    logical_path: "child.txt",
    artifact_kind: "resource" as const,
    artifact_format: "file" as const,
    declared_size: 2,
    limitations: [...root.limitations],
  };
  inventory.nodes.push({
    ...rootNode,
    artifact_id: child.artifact_id,
    sha256,
    format: "file",
    size: 2,
    content_state: "embedded",
    limitations: [...rootNode.limitations],
  });
  inventory.nodes.sort((left, right) =>
    left.artifact_id < right.artifact_id
      ? -1
      : left.artifact_id > right.artifact_id
        ? 1
        : 0,
  );
  inventory.occurrences.push(child);
  const edge = {
    ordinal: 0,
    parent_artifact_id: rootNode.artifact_id,
    relation: "contains" as const,
    occurrence_id: child.occurrence_id,
    producer: null,
  };
  inventory.edges.push({ ...edge, edge_id: artifactEdgeId(edge, child) });
  inventory.manifest = { ...fixtureManifest(inventory), root_format: "zip" };
  return inventory;
};
const parent = (normalizedResult: unknown): AnalysisViewParent => ({
  predicateType: carrier.predicate_type,
  evidenceId: carrier.evidence_id,
  operation: "inventory_artifact",
  subject: changedEvidenceSubject(carrier.subject, {
    format: "zip",
    architecture: null,
  }),
  normalizedResult,
  sealedResult: true,
  limitations: [],
});
const page = (source: AnalysisViewParent, view: unknown) => {
  const result = projectArtifactInventoryView(
    source,
    artifactInventoryViewRequestSchema.parse(view),
  );
  if (!result.ok) throw result.error;
  if (!("items" in result.value)) throw new Error("Expected an inventory page");
  return result.value;
};
afterEach(() => vi.restoreAllMocks());

function unityInventory() {
  const inventory = freshInventory();
  const root = inventory.occurrences[0]!;
  const file = inventory.occurrences[1]!;
  root.artifact_format = "unityfs";
  inventory.nodes.find((n) => n.artifact_id === root.artifact_id)!.format =
    "unityfs";
  inventory.coverage = { scope: "container-entries", status: "complete" };
  file.unity_asset = {
    kind: "serialized-file",
    format_version: 22,
    metadata_size: 256,
    data_offset: 304,
    endianness: "little",
    engine_version: "2021.3.32f1",
    target_platform: 13,
    type_tree: false,
    objects: {
      status: "counted",
      total: 2,
      by_class: [{ class_id: 1, class_name: "GameObject", count: 2 }],
    },
  };
  inventory.manifest = {
    ...fixtureManifest(inventory),
    root_format: "unityfs",
  };
  const source = {
    ...parent(inventory),
    subject: changedEvidenceSubject(carrier.subject, {
      format: "unityfs",
      architecture: null,
    }),
  };
  const view = {
    kind: "inventory",
    collection: "unity_objects",
    occurrence_id: file.occurrence_id,
    resolve_external: true,
    artifact_path: resolve("scene.bundle"),
    offset: 0,
    limit: 2,
  } as const;
  return { source, inventory, view };
}

it("requires both a complete inventory and complete entry coverage for an external file match", () => {
  for (const state of ["complete", "partial", "unknown", "root"]) {
    const { source, inventory, view } = unityInventory();
    if (state === "partial") inventory.manifest.occurrence_count++;
    if (state === "unknown") inventory.coverage.status = "unknown";
    if (state === "root") inventory.coverage.scope = "root";
    const selected = unityObjectPageSource(source, view);
    if (!selected.ok) throw selected.error;
    expect(selected.value.externalScope?.complete).toBe(state === "complete");
  }
});

it("charges repeated external names to each delivered object and gives a usable recovery for a single oversized row", () => {
  const { source, view } = unityInventory();
  const link: UnityObjectRecord["links"][number] = {
    field: "m_Component",
    file_id: 1,
    path_id: "12",
    resolution: "external",
    external: {
      status: "matched",
      declaration: { path: "sibling", guid_hex: "0".repeat(32), type: 0 },
      file: { occurrence_id: "occ_" + "a".repeat(64), sha256: "1".repeat(64) },
      object: {
        index: 0,
        class_id: 114,
        class_name: "MonoBehaviour",
        name: "x".repeat(60000),
        payload_status: "read",
      },
    },
  };
  const row = (index: number, count: number): UnityObjectRecord => ({
    index,
    path_id: String(index + 1),
    type_index: 0,
    class_id: 1,
    class_name: "GameObject",
    byte_offset: 304 + index * 128,
    byte_size: 128,
    name: "level",
    payload_status: "read",
    links: Array.from({ length: count }, () => link),
  });
  const first = page(
    {
      ...source,
      formatRecordPage: { items: [row(0, 10), row(1, 10)], total: 2 },
    },
    view,
  );
  expect(first).toMatchObject({
    byte_limited: true,
    coverage: { examined: 1, total: 2, next_offset: 1 },
  });
  const next = page(
    { ...source, formatRecordPage: { items: [row(1, 10)], total: 2 } },
    { ...view, offset: first.coverage.next_offset },
  );
  expect(next).toMatchObject({
    items: [{ index: 1 }],
    coverage: { examined: 1, exhausted: true, next_offset: null },
  });
  const oversized = projectArtifactInventoryView(
    { ...source, formatRecordPage: { items: [row(0, 20)], total: 2 } },
    artifactInventoryViewRequestSchema.parse(view),
  );
  if (oversized.ok) throw new Error("Expected a page budget error");
  expect(projectAnalysisError(oversized.error).remediation.action).toContain(
    "Omit resolve_external",
  );
});

const unityRow = (
  index: number,
  class_id: number,
  byte_size: number,
): UnityObjectRecord => ({
  index,
  path_id: String(index + 1),
  type_index: 0,
  class_id,
  class_name: null,
  byte_offset: 304 + index * 128,
  byte_size,
  name: null,
  payload_status: "read",
  links: [],
});

const unityReport = (
  source: AnalysisViewParent,
  normalizedResult: unknown,
  options: object = {},
) =>
  projectAnalysisView(
    {
      ...source,
      operation: "inspect_analysis_view",
      predicateType: "rea.analysis-view",
      normalizedResult,
    },
    analysisViewRequestSchema.parse({ kind: "unity-report", ...options }),
  );

it("ranks serialized classes on a partial Unity page and requires a unique component backlink", () => {
  const { source, view } = unityInventory();
  const owner = unityRow(3, 1, 80);
  owner.name = "Controller";
  const component = unityRow(4, 114, 30);
  component.links = [
    {
      field: "m_GameObject",
      resolution: "local",
      target_index: 3,
      target_class_id: 1,
      path_id: "4",
      file_id: 0,
    },
  ];
  owner.links = [
    {
      field: "m_Component",
      resolution: "local",
      target_index: 4,
      target_class_id: 114,
      path_id: "5",
      file_id: 0,
    },
  ];
  const settings = unityRow(7, 141, 20);
  settings.build_scenes = ["Assets/Z.unity", "Assets/A.unity"];
  const items = [
    owner,
    component,
    unityRow(5, 198, 60),
    unityRow(6, 198, 60),
    settings,
  ];
  const saved = () =>
    sealAnalysisView(
      page(
        {
          ...source,
          formatRecordPage: { items, total: 12, byte_limited: true },
        },
        { ...view, offset: 3, limit: 6 },
      ),
    );
  const original = saved();
  expect(unityReport(source, original)).toMatchObject({
    ok: true,
    value: {
      source_page: {
        offset: 3,
        byte_limited: true,
        coverage: { examined: 5, next_offset: 8, exhausted: false },
      },
      coverage: { total: 6, examined: 6, exhausted: true },
      totals: {
        objects: 5,
        serialized_bytes: 250,
        game_objects: 1,
        mono_behaviours: 1,
        named_scripts: 0,
        missing_type_trees: 0,
      },
      items: [
        {
          kind: "class",
          class_id: 198,
          objects: 2,
          serialized_bytes: 120,
          largest_object: { index: 5, path_id: "6", byte_size: 60 },
        },
        { class_id: 1 },
        { class_id: 114 },
        { class_id: 141 },
        {
          kind: "component",
          index: 4,
          game_object_name: "Controller",
          script_name: null,
        },
        {
          kind: "build-settings",
          build_scenes: ["Assets/Z.unity", "Assets/A.unity"],
        },
      ],
    },
  });
  owner.links.push(owner.links[0]!);
  const ambiguous = unityReport(source, saved());
  if (!ambiguous.ok || ambiguous.value.kind !== "unity-report")
    throw new Error("Expected Unity report");
  expect(ambiguous.value.items[4]).toMatchObject({
    kind: "component",
    game_object_name: null,
  });
  expect(
    unityReport(source, { ...original, view_digest: "0".repeat(64) }).ok,
  ).toBe(false);
  const inconsistent = sealAnalysisView(
    page(
      { ...source, formatRecordPage: { items, total: 2 } },
      { ...view, limit: 6 },
    ),
  );
  expect(unityReport(source, inconsistent).ok).toBe(false);
  const empty = sealAnalysisView(
    page(
      { ...source, formatRecordPage: { items: [], total: 0 } },
      { ...view, class_ids: [] },
    ),
  );
  expect(unityReport(source, empty)).toMatchObject({
    ok: true,
    value: {
      source_page: { class_ids: [] },
      totals: { objects: 0 },
      items: [],
      coverage: { status: "empty" },
    },
  });
});

it("checks script and asset indices against the selected project files", () => {
  const { source, view } = unityInventory();
  const scene_path = resolve("Level.unity");
  const script = resolve("Counter.cs.meta");
  const asset = resolve("Level.prefab");
  const project_sources = {
    scene_path,
    script_meta_paths: [script],
    asset_paths: [asset],
  };
  const project_files = [scene_path, script, asset, asset + ".meta"].map(
    (path) => ({ path, sha256: "a".repeat(64) }),
  );
  function saved(script_meta_index: number, file_index: number) {
    const component = unityRow(1, 114, 40);
    component.project_comparison = {
      status: "candidate",
      game_object: "Level",
      game_object_file_id: "11",
      component_file_id: "12",
      build_enabled: true,
      source_enabled: true,
      script_guid: "b".repeat(32),
      script_meta_index,
      fields: [
        {
          name: "level",
          references: [
            {
              status: "resolved",
              guid: "c".repeat(32),
              file_id: "10",
              target: { file_index, class_id: 114, scalars: [] },
            },
          ],
        },
      ],
    };
    return sealAnalysisView(
      page(
        {
          ...source,
          formatRecordPage: { items: [component], total: 1, project_files },
        },
        { ...view, project_sources },
      ),
    );
  }
  expect(unityReport(source, saved(1, 2))).toMatchObject({
    ok: true,
    value: { totals: { project_references: { resolved: 1 } } },
  });
  expect(unityReport(source, saved(0, 2)).ok).toBe(false);
  expect(unityReport(source, saved(1, 3)).ok).toBe(false);
  expect(unityReport(source, saved(1, 4)).ok).toBe(false);
});

it("budgets repeated GameObject names, resumes at the first omitted component and rejects oversized report context", () => {
  const { source, view } = unityInventory();
  const owner = unityRow(0, 1, 61000);
  owner.name = "A".repeat(60000);
  const components = Array.from({ length: 20 }, (_, index) => {
    const row = unityRow(index + 1, 114, 32);
    row.links.push({
      field: "m_GameObject",
      file_id: 0,
      path_id: owner.path_id,
      resolution: "local",
      target_index: owner.index,
      target_class_id: 1,
    });
    owner.links.push({
      field: "m_Component",
      file_id: 0,
      path_id: row.path_id,
      resolution: "local",
      target_index: row.index,
      target_class_id: 114,
    });
    return row;
  });
  const items = [owner, ...components];
  const saved = sealAnalysisView(
    page(
      { ...source, formatRecordPage: { items, total: items.length } },
      { ...view, limit: items.length },
    ),
  );
  const first = unityReport(source, saved);
  if (!first.ok || first.value.kind !== "unity-report")
    throw Error("Expected a report");
  expect(first.value.byte_limited).toBe(true);
  expect(
    Buffer.byteLength(JSON.stringify(sealAnalysisView(first.value))),
  ).toBeLessThanOrEqual(ANALYSIS_VIEW_PAGE_BYTES);
  const offset = first.value.coverage.next_offset;
  expect(offset).toBe(first.value.items.length);
  const last = unityReport(source, saved, { offset });
  if (!last.ok || last.value.kind !== "unity-report")
    throw Error("Expected a report continuation");
  expect(last.value.coverage.exhausted).toBe(true);
  expect(
    [...first.value.items, ...last.value.items].flatMap((row) =>
      row.kind === "component" ? [row.index] : [],
    ),
  ).toEqual(components.map((row) => row.index));
  const large = unityReport(source, saved, {
    asset_fields: ["X".repeat(ANALYSIS_VIEW_PAGE_BYTES)],
  });
  if (large.ok) throw Error("Expected a report size error");
  expect(projectAnalysisError(large.error).remediation.action).toContain(
    "asset_fields: []",
  );
});

it("pages Unity graph roots atomically and keeps duplicate PathIDs separate", () => {
  const { source, view } = unityInventory();
  const root = (index: number, count: number): UnityObjectRecord => ({
    index,
    path_id: "1",
    type_index: 0,
    class_id: 1,
    class_name: "GameObject",
    byte_offset: 304 + index * 65536,
    byte_size: 65536,
    name: "Factory",
    payload_status: "read",
    links: Array.from({ length: count }, (_, i) => ({
      field: "m_Component",
      file_id: 0,
      path_id: String(i + 2 + index * count),
      resolution: "local",
      target_index: i + 2 + index * count,
      target_class_id: 114,
    })),
  });
  const items = [root(0, 2100), root(1, 2100)];
  const all = { ...source, formatRecordPage: { items, total: 2 } };
  const selector = { ...view, dependency_graph: true };
  expect(page(all, { ...view, dependency_graph: false })).toMatchObject({
    coverage: { examined: 2 },
  });
  const first = page(all, selector);
  expect(first).toMatchObject({
    byte_limited: true,
    coverage: { examined: 1, next_offset: 1, exhausted: false },
  });
  const last = page(
    { ...source, formatRecordPage: { items: items.slice(1), total: 2 } },
    { ...selector, offset: first.coverage.next_offset },
  );
  expect(last.coverage).toMatchObject({
    examined: 1,
    next_offset: null,
    exhausted: true,
  });
  for (const [index, result] of [first, last].entries()) {
    const graph = result.dependency_graph!;
    expect(graph.nodes).toHaveLength(2101);
    expect(graph.edges).toHaveLength(2100);
    expect(graph.nodes[0]).toMatchObject({
      kind: "build",
      index,
      path_id: "1",
    });
    expect(
      graph.edges.every(
        (e, i) => e.row_index === index && e.from === 0 && e.to === i + 1,
      ),
    ).toBe(true);
    expect(
      Buffer.byteLength(JSON.stringify(sealAnalysisView(result))),
    ).toBeLessThanOrEqual(ANALYSIS_VIEW_PAGE_BYTES);
  }
  const duplicates = page(
    {
      ...source,
      formatRecordPage: { items: [root(0, 0), root(1, 0)], total: 2 },
    },
    selector,
  );
  expect(duplicates.dependency_graph?.nodes).toMatchObject([
    { index: 0 },
    { index: 1 },
  ]);
  const empty = page(
    { ...source, formatRecordPage: { items: [], total: 0 } },
    selector,
  );
  expect(empty.dependency_graph).toEqual({ nodes: [], edges: [] });
  const tooLarge = projectArtifactInventoryView(
    { ...source, formatRecordPage: { items: [root(0, 4800)], total: 1 } },
    artifactInventoryViewRequestSchema.parse(selector),
  );
  if (tooLarge.ok) throw new Error("Expected a graph budget error");
  expect(projectAnalysisError(tooLarge.error).remediation.action).toContain(
    "Omit dependency_graph",
  );
});

it("fits sorted archive members to the page budget and resumes without losing rows", () => {
  const inventory = freshInventory();
  const [root, child] = inventory.occurrences;
  const rootArtifactId = inventory.manifest.root_artifact_id;
  const folder = Array.from({ length: 2 }, () => "a".repeat(200)).join("/");
  const wideFolder = [
    folder,
    ...Array.from({ length: 38 }, () => "z".repeat(200)),
  ].join("/");
  const members = Array.from({ length: 640 }, (_, index) => {
    const directory = index < 500 ? folder : wideFolder;
    const logicalPath = `${directory}/${String(index).padStart(3, "0")}.txt`;
    return {
      ...child!,
      logical_path: logicalPath,
      declared_size: index,
      compressed_size:
        index === 123 ? 11 : index === 42 || index === 222 ? 24 : null,
      occurrence_id: occurrenceIdForLocation({
        rootArtifactId,
        logicalPath,
        entryKind: "file",
      }),
    };
  });
  inventory.occurrences = [root!, ...members];
  inventory.edges = members
    .map((member, ordinal) => {
      const edge = {
        ...inventory.edges[0]!,
        occurrence_id: member.occurrence_id,
        ordinal,
      };
      return { ...edge, edge_id: artifactEdgeId(edge, member) };
    })
    .sort((left, right) =>
      left.edge_id < right.edge_id ? -1 : left.edge_id > right.edge_id ? 1 : 0,
    );
  inventory.manifest = fixtureManifest(inventory);
  const source = parent(freezeJsonSnapshot(inventory));
  const request = {
    kind: "inventory",
    collection: "occurrences",
    path_globs: ["**"],
    order_by: { field: "declared_size", direction: "descending" },
    limit: members.length / 4,
    offset: 0,
  };
  const first = page(source, request);
  expect(first.byte_limited).toBe(true);
  expect(first.coverage).toMatchObject({
    next_offset: first.items.length,
    total: members.length,
  });
  const second = page(source, {
    ...request,
    offset: first.coverage.next_offset,
    limit: members.length,
  });
  for (const result of [first, second]) {
    expect(
      Buffer.byteLength(JSON.stringify(sealAnalysisView(result))),
    ).toBeLessThanOrEqual(ANALYSIS_VIEW_PAGE_BYTES);
  }
  expect(second.coverage).toMatchObject({
    exhausted: true,
    next_offset: null,
    total: members.length,
  });
  expect(
    [...first.items, ...second.items].map((row) =>
      "occurrence_id" in row ? row.occurrence_id : undefined,
    ),
  ).toEqual(members.toReversed().map((member) => member.occurrence_id));

  for (const [direction, indices] of [
    ["ascending", [42, 222, 0, 1]],
    ["descending", [222, 123, 0, 1]],
  ] as const) {
    const shallow = page(source, {
      ...request,
      order_by: { field: "compressed_size", direction },
      offset: 1,
      limit: 4,
      fields: ["logical_path"],
    });
    expect(shallow.items).toMatchObject(
      indices.map((index) => ({ logical_path: members[index]!.logical_path })),
    );
    expect(shallow.coverage).toMatchObject({
      examined: 4,
      exhausted: false,
      next_offset: 5,
      total: members.length,
    });
  }
  const exhausted = page(source, { ...request, offset: members.length + 1 });
  expect(exhausted.items).toEqual([]);
  expect(exhausted.coverage).toMatchObject({
    exhausted: true,
    next_offset: null,
    total: members.length,
  });
});

it.each(["node_count", "occurrence_count", "edge_count"] as const)(
  "rejects inventory views whose retained members exceed %s",
  (count) => {
    const inventory = freshInventory();
    inventory.manifest[count] -= 1;
    const result = projectArtifactInventoryView(
      parent(inventory),
      artifactInventoryViewRequestSchema.parse({
        kind: "inventory",
        collection: "nodes",
      }),
    );
    expect(result).toMatchObject({
      ok: false,
      error: {
        issues: [
          {
            path: ["source"],
            reason: "invalid_value",
            message: expect.stringMatching(/members.*manifest.*counts/iu),
          },
        ],
      },
    });
  },
);

it("intersects and deduplicates exact occurrence IDs and paths before paging in source order", () => {
  const inventory = freshInventory();
  const [root, child] = inventory.occurrences;
  if (root === undefined || child === undefined)
    throw new Error("Expected root and child occurrences");
  const source = parent(freezeJsonSnapshot(inventory));
  const selection = {
    kind: "inventory",
    collection: "occurrences",
    occurrence_ids: [
      child.occurrence_id,
      root.occurrence_id,
      child.occurrence_id,
    ],
    logical_paths: [child.logical_path, root.logical_path],
    limit: 1,
  };
  const first = page(source, { ...selection, fields: [] });
  expect(first.items).toEqual([
    {
      occurrence_id: root.occurrence_id,
      artifact_id: root.artifact_id,
      parent_occurrence_id: root.parent_occurrence_id,
    },
  ]);
  expect(first.coverage).toMatchObject({
    total: 2,
    examined: 1,
    next_offset: 1,
  });
  const next = page(source, {
    ...selection,
    fields: ["logical_path"],
    offset: 1,
  });
  expect(next.items).toEqual([
    {
      occurrence_id: child.occurrence_id,
      artifact_id: child.artifact_id,
      parent_occurrence_id: root.occurrence_id,
      logical_path: child.logical_path,
    },
  ]);
  expect(next.coverage).toMatchObject({
    total: 2,
    examined: 1,
    next_offset: null,
  });
  expect(
    page(source, {
      ...selection,
      occurrence_ids: [root.occurrence_id],
      logical_paths: [child.logical_path],
    }).items,
  ).toEqual([]);

  const request = { kind: "inventory", collection: "occurrences" };
  expect(
    page(source, {
      ...request,
      logical_paths: [child.logical_path, child.logical_path],
    }).items,
  ).toEqual([child]);
  expect(
    page(source, {
      ...request,
      entry_kinds: [child.entry_kind],
      offset: 1,
    }).items,
  ).toEqual([child]);
  expect(page(source, { ...selection, fields: [] })).toEqual(first);
});

it("keeps an explicitly empty occurrence ID selection empty", () => {
  expect(
    page(parent(freshInventory()), {
      kind: "inventory",
      collection: "occurrences",
      occurrence_ids: [],
    }).items,
  ).toEqual([]);
});

it("fetches only selected content identities and fields, in canonical node order", () => {
  const inventory = freshInventory();
  const selected = inventory.nodes.slice(0, 2);
  const result = page(parent(inventory), {
    kind: "inventory",
    collection: "nodes",
    artifact_ids: [...selected].reverse().map((row) => row.artifact_id),
    fields: ["sha256", "size"],
  });
  expect(result.items).toEqual(
    selected.map((row) => ({
      artifact_id: row.artifact_id,
      sha256: row.sha256,
      size: row.size,
    })),
  );
  expect(
    page(parent(inventory), {
      kind: "inventory",
      collection: "nodes",
      artifact_ids: [selected[0]!.artifact_id],
      fields: [],
    }).items,
  ).toEqual([{ artifact_id: selected[0]!.artifact_id }]);
  expect(
    page(parent(inventory), {
      kind: "inventory",
      collection: "nodes",
      artifact_ids: [],
    }).items,
  ).toEqual([]);
});

it("does not fabricate a selected field absent from the owning report", () => {
  const inventory = freshInventory();
  expect(
    page(parent(inventory), {
      kind: "inventory",
      collection: "occurrences",
      fields: ["format_metadata"],
      limit: 1,
    }).items,
  ).toEqual([
    {
      occurrence_id: inventory.occurrences[0]!.occurrence_id,
      artifact_id: inventory.occurrences[0]!.artifact_id,
      parent_occurrence_id: inventory.occurrences[0]!.parent_occurrence_id,
    },
  ]);
  expect(() =>
    artifactInventoryViewRequestSchema.parse({
      kind: "inventory",
      collection: "nodes",
      fields: ["logical_path"],
    }),
  ).toThrow(
    expect.objectContaining({
      issues: [
        expect.objectContaining({ path: ["fields", 0], code: "invalid_value" }),
      ],
    }),
  );
});

it("reads absent historical relationship coverage as unknown without changing the retained row", () => {
  const inventory = freezeJsonSnapshot(freshInventory("historical"));
  expect(
    page(parent(inventory), {
      kind: "inventory",
      collection: "occurrences",
      fields: ["relationship_coverage"],
      limit: 1,
    }).items,
  ).toMatchObject([{ relationship_coverage: "unknown" }]);
  expect(inventory.occurrences[0]).not.toHaveProperty("relationship_coverage");
});

it("does not reuse validation for a mutable object carrying a forged sealing flag", () => {
  const inventory = freshInventory();
  const source = parent(inventory);
  page(source, { kind: "inventory", collection: "nodes", fields: [] });
  inventory.manifest.graph_sha256 = "0".repeat(64);
  expect(() =>
    page(source, { kind: "inventory", collection: "nodes", fields: [] }),
  ).toThrow(
    expect.objectContaining({
      _tag: "AnalysisInputError",
      issues: [
        expect.objectContaining({ path: ["source"], reason: "invalid_value" }),
      ],
    }),
  );
});

it("reuses immutable facts while binding each view to its current Evidence identity", () => {
  const inventory = freezeJsonSnapshot(freshInventory());
  const first = parent(inventory);
  const parse = vi.spyOn(artifactInventoryResultSchema, "parse");
  const projected = page(first, {
    kind: "inventory",
    collection: "occurrences",
    limit: 1,
  });
  expect(projected.items[0]).toBe(inventory.occurrences[0]);
  const next = { ...first, evidenceId: `ev_${"f".repeat(64)}` };
  expect(
    page(next, {
      kind: "inventory",
      collection: "nodes",
      artifact_ids: [inventory.nodes[0]!.artifact_id],
      fields: [],
    }).inventory_evidence_ids,
  ).toEqual([next.evidenceId]);
  expect(parse).toHaveBeenCalledOnce();
  const subject = next.subject;
  if (subject === undefined || subject.identity.kind !== "file")
    throw new Error("Expected a subject");
  expect(() =>
    page(
      {
        ...next,
        subject: changedEvidenceSubject(subject, { sha256: "f".repeat(64) }),
      },
      { kind: "inventory", collection: "nodes" },
    ),
  ).toThrow(
    expect.objectContaining({
      _tag: "AnalysisInputError",
      issues: [
        expect.objectContaining({ path: ["source"], reason: "invalid_value" }),
      ],
    }),
  );
  expect(() =>
    page(
      { ...next, operation: "inspect_artifact" },
      { kind: "inventory", collection: "nodes" },
    ),
  ).toThrow(
    expect.objectContaining({
      _tag: "AnalysisInputError",
      issues: expect.arrayContaining([
        expect.objectContaining({
          path: ["source", "normalized_result", "inspection_id"],
          reason: "missing_argument",
        }),
      ]),
    }),
  );
});

it("includes hash status counts in a windows-prefetch summary", () => {
  const inventory = freshInventory();
  const prefetch = parent(inventory);
  if (prefetch.subject === undefined) throw new Error("Expected a subject");
  inventory.manifest = {
    ...inventory.manifest,
    root_format: "windows-prefetch",
  };
  inventory.occurrences[0]!.artifact_format = "windows-prefetch";
  inventory.nodes[0]!.format = "windows-prefetch";
  const graph = artifactGraphDigest({
    nodes: inventory.nodes,
    occurrences: inventory.occurrences,
    edges: inventory.edges,
    contradictions: inventory.integrity_contradictions,
  });
  inventory.manifest = {
    ...inventory.manifest,
    graph_sha256: graph,
    manifest_id: artifactManifestId(inventory.manifest.root_artifact_id, graph),
  };
  const result = projectArtifactInventoryView(
    {
      ...prefetch,
      subject: changedEvidenceSubject(prefetch.subject, {
        format: "windows-prefetch",
      }),
    },
    analysisViewRequestSchema.parse({ kind: "summary" }),
  );
  if (!result.ok) throw result.error;
  if (!("summary" in result.value))
    throw new Error("Expected a summary result");
  expect(result.value.summary).toMatchObject({
    available_hash_status_counts: expect.any(Object),
  });
});
