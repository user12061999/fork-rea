import { isMap, isScalar, parseDocument, type YAMLMap } from "yaml";
import type { Budget } from "./budget.js";
import {
  decodeLimit,
  malformedInput,
  isHostLimitFailure,
} from "./parseFailure.js";
import { decodeUtf8PreservingBomOrNull } from "./strictUtf8.js";
import { unityPathIdSchema } from "./unityAsset.js";
import { UNITY_REPRESENTATION_BYTES } from "./unityfsFormat.js";

const format = "unity-project-yaml";
const invalid = (message: string) => malformedInput(format, message);
export const sourceLimit = () =>
  decodeLimit(
    format,
    "Unity source data exceeds the 64 MiB working allowance. Narrow the selected scene or project files, or omit project_sources.",
    { name: "unity-project-working", maximum: UNITY_REPRESENTATION_BYTES },
  );
export function sourceText(bytes: Buffer, path: string) {
  const text = decodeUtf8PreservingBomOrNull(bytes);
  if (text === null)
    throw invalid("Select a UTF-8 text serialization for " + path + ".");
  return text.startsWith("\uFEFF") ? text.slice(1) : text;
}
function mapping(body: string, location: string) {
  if (body.length * 128 > UNITY_REPRESENTATION_BYTES) throw sourceLimit();
  try {
    const parsed = parseDocument(body, {
      schema: "failsafe",
      logLevel: "silent",
      prettyErrors: false,
    });
    if (
      parsed.errors.length !== 0 ||
      parsed.warnings.length !== 0 ||
      !isMap(parsed.contents)
    )
      throw invalid("Invalid YAML mapping at " + location + ".");
    return parsed.contents;
  } catch (cause) {
    if (isHostLimitFailure(cause)) throw sourceLimit();
    throw cause;
  }
}
export function scalar(value: unknown): string | undefined {
  return isScalar(value) && typeof value.value === "string"
    ? value.value
    : undefined;
}
export const getText = (map: YAMLMap, key: string) =>
  scalar(map.get(key, true));
const validGuid = (value: string | undefined): value is string =>
  value !== undefined && /^[0-9a-fA-F]{32}$/u.test(value);
export function metaGuid(bytes: Buffer, path: string) {
  const guid = getText(mapping(sourceText(bytes, path), path), "guid");
  if (!validGuid(guid))
    throw invalid("Missing or invalid Unity GUID in " + path + ".");
  return guid;
}
function isFileId(id: string | undefined): id is string {
  return (
    id !== undefined &&
    unityPathIdSchema.safeParse(id).success &&
    BigInt.asIntN(64, BigInt(id)) === BigInt(id)
  );
}
export function sourcePointer(value: unknown) {
  if (!isMap(value)) return undefined;
  const file_id = getText(value, "fileID");
  const guid = getText(value, "guid");
  const type = getText(value, "type");
  if (
    !isFileId(file_id) ||
    (value.has("guid") && !validGuid(guid)) ||
    (value.has("type") &&
      (type === undefined ||
        !/^-?[0-9]+$/u.test(type) ||
        Number(type) !== (Number(type) | 0))) ||
    value.items.length !==
      1 + Number(guid !== undefined) + Number(type !== undefined)
  )
    return undefined;
  return {
    file_id,
    ...(guid === undefined ? {} : { guid }),
    ...(type === undefined ? {} : { type: Number(type) }),
  };
}
export type SourcePointer = NonNullable<ReturnType<typeof sourcePointer>>;
export function ownerId(map: YAMLMap) {
  const pointer = sourcePointer(map.get("m_GameObject", true));
  return pointer?.guid === undefined ? pointer?.file_id : undefined;
}
export interface UnityDocument {
  readonly class_id: number;
  readonly file_id: string;
  readonly stripped: boolean;
  readonly body: string;
}
export function indexUnityDocuments(
  bytes: Buffer,
  path: string,
  budget: Budget,
) {
  const text = sourceText(bytes, path);
  if (!/^%YAML 1\.1\r?\n%TAG !u! tag:unity3d\.com,2011:\r?\n--- /u.test(text))
    throw invalid("Select Unity text YAML for " + path + ".");
  const documents = new Map<string, UnityDocument | null>();
  const marker = /^---(?:[ \t].*)?$/gmu;
  let current = marker.exec(text);
  while (current !== null) {
    const match = /^--- !u!([0-9]+) &(-?[0-9]+)( stripped)?[ \t]*$/u.exec(
      current[0],
    );
    if (
      match === null ||
      !isFileId(match[2]) ||
      match[2] === "0" ||
      Number(match[1]) > 0x7fff_ffff
    )
      throw invalid("Invalid Unity document header in " + path + ".");
    const file_id = match[2];
    const start = marker.lastIndex;
    current = marker.exec(text);
    budget.charge(512, sourceLimit);
    documents.set(
      file_id,
      documents.has(file_id)
        ? null
        : {
            file_id,
            class_id: Number(match[1]),
            stripped: match[3] !== undefined,
            body: text.slice(start, current?.index ?? text.length),
          },
    );
  }
  return documents;
}
export function objectMap(doc: UnityDocument) {
  const root = mapping(doc.body, "fileID " + doc.file_id);
  const pair = root.items[0];
  const name = scalar(pair?.key);
  if (
    root.items.length !== 1 ||
    !isMap(pair?.value) ||
    !name ||
    (doc.class_id === 1 && name !== "GameObject") ||
    (doc.class_id === 114 && name !== "MonoBehaviour")
  )
    throw invalid("Invalid Unity object at fileID " + doc.file_id + ".");
  return pair.value;
}
const builtin = new Set([
  "m_ObjectHideFlags",
  "m_CorrespondingSourceObject",
  "m_PrefabInstance",
  "m_PrefabAsset",
  "m_GameObject",
  "m_Enabled",
  "m_EditorHideFlags",
  "m_Script",
  "m_Name",
  "m_EditorClassIdentifier",
]);
export function* customFields(map: YAMLMap) {
  for (const pair of map.items) {
    const name = scalar(pair.key);
    if (name === undefined) throw invalid("Unity field name must be a scalar.");
    if (!builtin.has(name)) yield { name, value: pair.value };
  }
}
