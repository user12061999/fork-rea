import { basename } from "node:path";
import { isMap, isSeq, type YAMLMap } from "yaml";
import { Budget } from "./budget.js";
import { captureParseFailure, malformedInput } from "./parseFailure.js";
import type { UnityObjectPage, UnityObjectRecord } from "./unityObjectPage.js";
import {
  unityScriptFileId,
  type UnityProjectComparison,
  type UnityProjectField,
  type UnityProjectReference,
  type UnityProjectSources,
} from "./unityProject.js";
import {
  customFields,
  getText,
  indexUnityDocuments,
  metaGuid,
  objectMap,
  ownerId,
  scalar,
  sourceLimit,
  sourcePointer,
  type SourcePointer,
  type UnityDocument,
} from "./unityProjectYaml.js";
import { UNITY_REPRESENTATION_BYTES } from "./unityfsFormat.js";

interface ProjectFile {
  readonly bytes: Buffer;
  readonly sha256: string;
}
type Files = ReadonlyMap<string, ProjectFile>;
type Documents = ReturnType<typeof indexUnityDocuments>;
interface Asset {
  index: number;
  path: string;
  documents?: Documents;
}
interface Candidate {
  component: UnityDocument;
  owner: string;
  guid: string;
  metaIndex: number;
}
function unique<T>(map: Map<string, T | null>, key: string, value: T) {
  map.set(key, map.has(key) ? null : value);
}
function scriptName(row: UnityObjectRecord) {
  const script = row.links.find((link) => link.field === "m_Script")?.external;
  if (
    script?.status === "matched" &&
    script.object.class_id === 115 &&
    script.object.payload_status === "read"
  )
    return script.object.name;
  return undefined;
}
export function projectOwnerPaths(page: UnityObjectPage) {
  const ids = new Set<string>();
  for (const row of page.items) {
    if (!row.project_comparison || !scriptName(row)) continue;
    const owner = row.links.find((link) => link.field === "m_GameObject");
    if (owner?.resolution === "local" && owner.target_class_id === 1)
      ids.add(owner.path_id);
  }
  return [...ids];
}
function buildOwner(
  row: UnityObjectRecord,
  owners: ReadonlyMap<number, UnityObjectRecord>,
) {
  const link = row.links.find((link) => link.field === "m_GameObject");
  if (link?.target_index === undefined) return undefined;
  const owner = owners.get(link.target_index);
  if (
    owner?.class_id !== 1 ||
    owner.payload_status !== "read" ||
    owner.links.filter(
      (p) =>
        p.field === "m_Component" &&
        p.resolution === "local" &&
        p.target_index === row.index,
    ).length !== 1
  )
    return undefined;
  return owner.name;
}
function projectIndex(
  sources: UnityProjectSources,
  files: Files,
  budget: Budget,
) {
  const paths = new Map([...files.keys()].map((path, i) => [path, i]));
  const assets = new Map<string, Asset | null>();
  const scripts = new Map<string, { guid: string; index: number } | null>();
  const guids = new Map<string, string | null>();
  for (const path of new Set(sources.script_meta_paths)) {
    const guid = metaGuid(files.get(path)!.bytes, path).toLowerCase();
    unique(guids, guid, path);
    unique(scripts, basename(path).slice(0, -8), {
      guid,
      index: paths.get(path)!,
    });
  }
  for (const path of new Set(sources.asset_paths)) {
    const meta = path + ".meta";
    const guid = metaGuid(files.get(meta)!.bytes, meta).toLowerCase();
    unique(guids, guid, path);
    unique(assets, guid, { index: paths.get(path)!, path });
  }
  const scene = indexUnityDocuments(
    files.get(sources.scene_path)!.bytes,
    sources.scene_path,
    budget,
  );
  const candidates = new Map<string, Map<string, Candidate | null>>();
  const objects = new Map<string, { name: string; components: Set<string> }>();
  for (const doc of scene.values()) {
    if (doc === null)
      throw malformedInput(
        "unity-project-yaml",
        "Duplicate scene fileID. Select a scene with unique object IDs.",
      );
    if (doc.stripped || doc.class_id !== 1) continue;
    const map = objectMap(doc);
    const name = getText(map, "m_Name");
    if (!name) continue;
    const components = map.get("m_Component", true);
    if (!isSeq(components)) continue;
    const ids = new Set<string>();
    for (const item of components.items) {
      const id = sourceComponentId(item);
      if (id !== undefined) {
        if (ids.has(id))
          throw malformedInput(
            "unity-project-yaml",
            "Repeated component fileID on GameObject " + doc.file_id + ".",
          );
        budget.charge(128, sourceLimit);
        ids.add(id);
      }
    }
    objects.set(doc.file_id, { name, components: ids });
  }
  for (const doc of scene.values()) {
    if (!doc || doc.class_id !== 114 || doc.stripped) continue;
    const map = objectMap(doc);
    const script = sourcePointer(map.get("m_Script", true));
    if (!script?.guid || script.file_id !== unityScriptFileId) continue;
    const key = script.guid.toLowerCase();
    const path = guids.get(key);
    if (!path || assets.has(key)) continue;
    const owner = ownerId(map);
    if (!owner) continue;
    const obj = objects.get(owner);
    if (!obj?.components.has(doc.file_id)) continue;
    const group = candidates.get(key) ?? new Map<string, Candidate | null>();
    unique(group, obj.name, {
      component: doc,
      owner,
      guid: script.guid,
      metaIndex: paths.get(path)!,
    });
    candidates.set(key, group);
  }
  function reference(pointer: SourcePointer): UnityProjectReference {
    const { guid, file_id } = pointer;
    if (file_id === "0") return { ...pointer, status: "null" };
    const key = guid?.toLowerCase();
    const source = key === undefined ? undefined : assets.get(key);
    if (key !== undefined && guids.get(key) === null)
      return { ...pointer, status: "ambiguous_guid" };
    if (key !== undefined && !source)
      return { ...pointer, status: "unselected" };
    const checked = captureParseFailure(() => {
      const documents = source
        ? (source.documents ??= indexUnityDocuments(
            files.get(source.path)!.bytes,
            source.path,
            budget,
          ))
        : scene;
      const doc = documents.get(file_id);
      if (doc === undefined)
        return { ...pointer, status: "missing_object" as const };
      if (doc === null)
        return { ...pointer, status: "ambiguous_object" as const };
      if (!source) return { ...pointer, status: "local" as const };
      if (doc.stripped) return { ...pointer, status: "invalid_asset" as const };
      const scalars = [];
      for (const { name, value } of customFields(objectMap(doc))) {
        const text = scalar(value);
        if (text !== undefined) {
          budget.charge(256 + 8 * (name.length + text.length), sourceLimit);
          scalars.push({ name, text });
        }
      }
      return {
        ...pointer,
        status: "resolved" as const,
        target: { file_index: source.index, class_id: doc.class_id, scalars },
      };
    });
    if (checked.ok) return checked.value;
    if (checked.error.kind === "limit") throw checked.error;
    return { ...pointer, status: "invalid_asset" };
  }
  return { scripts, guids, candidates, reference };
}
function sourceComponentId(item: unknown) {
  const ptr = isMap(item)
    ? sourcePointer(item.get("component", true))
    : undefined;
  return ptr?.guid === undefined ? ptr?.file_id : undefined;
}
function compareScalar(
  field: { type: string; value: unknown } | null | undefined,
  text: string,
) {
  if (!field) return undefined;
  if (field.type === "string") return text === field.value;
  if (field.type === "bool" && (text === "0" || text === "1"))
    return (text === "1") === field.value;
  if (
    (field.type === "int" || field.type === "SInt32") &&
    /^-?[0-9]+$/u.test(text)
  )
    return Number(text) === field.value;
  if (
    field.type === "float" &&
    /^[+-]?(?:[0-9]+\.?[0-9]*|\.[0-9]+)(?:[Ee][+-]?[0-9]+)?$/u.test(text) &&
    Number.isFinite(Number(text))
  )
    return Math.fround(Number(text)) === field.value;
  return undefined;
}
function sourceFields(
  row: UnityObjectRecord,
  map: YAMLMap,
  reference: (ptr: SourcePointer) => UnityProjectReference,
  budget: Budget,
) {
  const fields: UnityProjectField[] = [];
  const known = new Map<string, { type: string; value: unknown } | null>();
  if (row.script_fields && "fields" in row.script_fields)
    for (const field of row.script_fields.fields)
      unique(known, field.name, field);
  for (const { name, value } of customFields(map)) {
    const text = scalar(value);
    budget.charge(512 + 8 * (name.length + (text?.length ?? 0)), sourceLimit);
    if (text !== undefined) {
      const equal = compareScalar(known.get(name), text);
      fields.push({
        name,
        text,
        ...(equal === undefined
          ? {}
          : {
              comparison: equal ? ("equal" as const) : ("different" as const),
            }),
      });
    } else {
      const items = isSeq(value) ? value.items : [value];
      budget.charge(512 * items.length, sourceLimit);
      const pointers = items.map(sourcePointer);
      if (pointers.length > 0 && pointers.every((p) => p !== undefined))
        fields.push({ name, references: pointers.map(reference) });
      else fields.push({ name, status: "unsupported" });
    }
  }
  return fields;
}
export function compareUnityProject(
  page: UnityObjectPage,
  owners: readonly UnityObjectRecord[],
  sources: UnityProjectSources,
  files: Files,
): UnityObjectPage {
  const budget = new Budget(UNITY_REPRESENTATION_BYTES);
  const indexed = captureParseFailure(() =>
    projectIndex(sources, files, budget),
  );
  const byIndex = new Map(owners.map((o) => [o.index, o]));
  for (const row of page.items) {
    if (!row.project_comparison) continue;
    const previous = row.project_comparison;
    const { build_enabled } = previous;
    const result = captureParseFailure((): UnityProjectComparison => {
      if (!indexed.ok) throw indexed.error;
      const script = scriptName(row);
      if (!script) return previous;
      const game_object = buildOwner(row, byIndex);
      if (!game_object)
        return {
          build_enabled,
          status: "owner_unavailable",
          detail:
            "No unique named GameObject with a verified component backlink on this page.",
        };
      const { scripts, guids, candidates, reference } = indexed.value;
      const meta = scripts.get(script);
      const found = meta
        ? candidates.get(meta.guid)?.get(game_object)
        : undefined;
      if (
        meta === null ||
        found === null ||
        (meta && guids.get(meta.guid) === null)
      )
        return {
          build_enabled,
          status: "ambiguous",
          detail:
            "More than one selected script name, GUID or scene component fits. Check the supplied files.",
        };
      if (!found)
        return {
          build_enabled,
          status: "no_candidate",
          detail:
            "No matching direct component in the selected scene. Check the .cs.meta file and GameObject name.",
        };
      const map = objectMap(found.component);
      const enabled = getText(map, "m_Enabled");
      return {
        build_enabled,
        status: "candidate",
        game_object,
        game_object_file_id: found.owner,
        component_file_id: found.component.file_id,
        script_guid: found.guid,
        script_meta_index: found.metaIndex,
        source_enabled: enabled === "1" ? true : enabled === "0" ? false : null,
        fields: sourceFields(row, map, reference, budget),
      };
    });
    row.project_comparison = result.ok
      ? result.value
      : {
          build_enabled,
          status: result.error.kind === "limit" ? "limit" : "invalid_source",
          detail: result.error.message,
        };
  }
  return {
    ...page,
    project_files: [...files].map(([path, { sha256 }]) => ({ path, sha256 })),
  };
}
