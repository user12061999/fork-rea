import { z } from "zod";
import { uint32 } from "../formatMetadata/primitives.js";
import { unityPathIdSchema } from "../unityAsset.js";
import {
  unityExternalFileSchema,
  unityExternalResolutionSchema,
} from "../unityExternalReferences.js";
import { unityLinkSchema, type UnityObjectRecord } from "../unityObjectPage.js";
import {
  unityProjectReferenceStatusSchema,
  unityScriptFileId,
  type UnityProjectComparison,
  type UnityProjectFiles,
} from "../unityProject.js";
import { createRowByteBudget } from "./analysisViewPageBudget.js";
import type { ByteBoundedPageOwner } from "./byteBoundedViewRows.js";

const object = {
  index: uint32,
  path_id: unityPathIdSchema,
  class_id: z.int32(),
};
const graphNode = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("build"), ...object }),
  z.strictObject({
    kind: z.literal("external"),
    ...object,
    file: unityExternalFileSchema,
    name: z.string().nullable(),
  }),
  z.strictObject({
    kind: z.enum(["scene", "script", "prefab", "asset"]),
    file_index: uint32,
    file_id: unityPathIdSchema,
  }),
]);
const endpoints = { from: uint32, to: uint32, row_index: uint32 };
const graphEdge = z.discriminatedUnion("kind", [
  z.strictObject({
    ...endpoints,
    kind: z.literal("build"),
    to: uint32.nullable(),
    link_index: uint32,
    field: unityLinkSchema.shape.field,
    status: z.union([
      unityLinkSchema.shape.resolution,
      ...unityExternalResolutionSchema.options.map(
        (option) => option.shape.status,
      ),
    ]),
    field_name: z.string().exactOptional(),
  }),
  z.strictObject({ ...endpoints, kind: z.literal("candidate") }),
  z.strictObject({
    ...endpoints,
    kind: z.literal("scene"),
    field: z.enum(["m_GameObject", "m_Script"]),
  }),
  z.strictObject({
    ...endpoints,
    kind: z.literal("reference"),
    to: uint32.nullable(),
    field: z.string(),
    field_index: uint32,
    reference_index: uint32,
    status: unityProjectReferenceStatusSchema,
  }),
]);
export const unityDependencyGraphSchema = z.strictObject({
  nodes: z.array(graphNode),
  edges: z.array(graphEdge),
});
export type UnityDependencyGraph = z.output<typeof unityDependencyGraphSchema>;
type Node = z.output<typeof graphNode>;
type Edge = z.output<typeof graphEdge>;
type Candidate = Extract<UnityProjectComparison, { status: "candidate" }>;
type AddNode = (node: Node) => number;

function nodeKey(node: Node) {
  if (node.kind === "build") return "build/" + String(node.index);
  if (node.kind === "external")
    return [node.file.occurrence_id, node.file.member_index, node.index].join(
      "/",
    );
  return String(node.file_index) + "/" + node.file_id;
}

function* buildEdges(
  row: UnityObjectRecord,
  from: number,
  add: AddNode,
): Generator<Edge> {
  const names = new Map<number, string>();
  if (row.script_fields && "fields" in row.script_fields)
    for (const field of row.script_fields.fields)
      if (typeof field.value === "object" && "link_index" in field.value)
        names.set(field.value.link_index, field.name);
  for (const [link_index, link] of row.links.entries()) {
    const { external, path_id, target_index, target_class_id } = link;
    let to = null;
    if (
      link.resolution === "local" &&
      target_index !== undefined &&
      target_class_id !== undefined
    )
      to = add({
        kind: "build",
        index: target_index,
        path_id,
        class_id: target_class_id,
      });
    else if (external?.status === "matched") {
      const { index, class_id, name } = external.object;
      to = add({
        kind: "external",
        file: external.file,
        index,
        path_id,
        class_id,
        name,
      });
    }
    const field_name = names.get(link_index);
    yield {
      kind: "build",
      from,
      to,
      row_index: row.index,
      link_index,
      field: link.field,
      status: external?.status ?? link.resolution,
      ...(field_name === undefined ? {} : { field_name }),
    };
  }
}

interface Project {
  readonly sceneIndex: number;
  readonly files: UnityProjectFiles;
}
function* projectEdges(
  candidate: Candidate,
  root: { from: number; row_index: number },
  project: Project,
  add: AddNode,
): Generator<Edge> {
  const scene = (file_id: string) =>
    add({ kind: "scene", file_index: project.sceneIndex, file_id });
  const from = scene(candidate.component_file_id);
  yield { kind: "candidate", ...root, to: from };
  const { row_index } = root;
  yield {
    kind: "scene",
    from,
    to: scene(candidate.game_object_file_id),
    row_index,
    field: "m_GameObject",
  };
  yield {
    kind: "scene",
    from,
    to: add({
      kind: "script",
      file_index: candidate.script_meta_index,
      file_id: unityScriptFileId,
    }),
    row_index,
    field: "m_Script",
  };
  for (const [field_index, field] of candidate.fields.entries()) {
    if (!("references" in field)) continue;
    for (const [reference_index, reference] of field.references.entries()) {
      const { file_id, target, status } = reference;
      let to = null;
      if (status === "local") to = scene(file_id);
      else if (status === "resolved" && target) {
        const { file_index } = target;
        to = add({
          kind: project.files[file_index]!.path.toLowerCase().endsWith(
            ".prefab",
          )
            ? "prefab"
            : "asset",
          file_index,
          file_id,
        });
      }
      yield {
        kind: "reference",
        from,
        to,
        row_index,
        field: field.name,
        field_index,
        reference_index,
        status,
      };
    }
  }
}

export function selectUnityGraphPage(
  items: readonly UnityObjectRecord[],
  project: Project | undefined,
  owner: ByteBoundedPageOwner,
) {
  const budget = createRowByteBudget(owner.envelope, "reject");
  if (!budget.envelopeFits) return undefined;
  const nodes: Node[] = [],
    edges: Edge[] = [],
    rows: UnityObjectRecord[] = [];
  const indices = new Map<string, number>();
  const add = (node: Node) => {
    const key = nodeKey(node);
    const index = indices.get(key);
    if (index !== undefined) return index;
    const next = nodes.length;
    if (budget.admit(node)) {
      indices.set(key, next);
      nodes.push(node);
    }
    return next;
  };
  function* links(row: UnityObjectRecord) {
    const { index, path_id, class_id, project_comparison } = row;
    const from = add({ kind: "build", index, path_id, class_id });
    yield* buildEdges(row, from, add);
    if (project_comparison?.status === "candidate" && project)
      yield* projectEdges(
        project_comparison,
        { from, row_index: index },
        project,
        add,
      );
  }
  for (const row of items) {
    if (!budget.admit(row)) break;
    const startNodes = nodes.length,
      startEdges = edges.length;
    for (const edge of links(row)) {
      if (!budget.admit(edge)) break;
      edges.push(edge);
    }
    if (!budget.canAdmitMore()) {
      nodes.length = startNodes;
      edges.length = startEdges;
      break;
    }
    rows.push(row);
  }
  if (items.length && !rows.length) return undefined;
  return {
    rows,
    byte_limited: rows.length < items.length,
    dependency_graph: { nodes, edges },
  };
}
