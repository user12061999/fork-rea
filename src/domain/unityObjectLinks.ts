import type { UnityObjectRecord } from "./unityObjectPage.js";

export function unityBuildOwnerLookup(rows: readonly UnityObjectRecord[]) {
  const owners = new Map<
    number,
    { name: string | null; components: Map<number, boolean> }
  >();
  for (const owner of rows) {
    if (owner.class_id !== 1 || owner.payload_status !== "read") continue;
    const components = new Map<number, boolean>();
    for (const { field, resolution, target_index } of owner.links) {
      if (
        field === "m_Component" &&
        resolution === "local" &&
        target_index !== undefined
      )
        components.set(target_index, !components.has(target_index));
    }
    owners.set(owner.index, { name: owner.name, components });
  }
  return (row: UnityObjectRecord) => {
    const link = row.links.find((p) => p.field === "m_GameObject");
    if (link?.resolution !== "local" || link.target_index === undefined)
      return undefined;
    const owner = owners.get(link.target_index);
    return owner?.components.get(row.index) ? owner.name : undefined;
  };
}
export function unityScriptName(row: UnityObjectRecord) {
  const script = row.links.find((link) => link.field === "m_Script")?.external;
  if (
    script?.status === "matched" &&
    script.object.class_id === 115 &&
    script.object.payload_status === "read"
  )
    return script.object.name;
  return undefined;
}
