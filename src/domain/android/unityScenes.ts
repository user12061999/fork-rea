import { z } from "zod";
import { prefixedDigestSchema } from "../digests.js";
import { uint32 } from "../formatMetadata/primitives.js";
import { unityPathIdSchema, type UnityAsset } from "../unityAsset.js";
import type { ProjectedInventoryEntry } from "../mobileApplicationGraphProjection.js";

const identity = {
  occurrence_id: prefixedDigestSchema("occ"),
  member_index: uint32.exactOptional(),
};
export const unitySceneSchema = z.strictObject({
  basis: z.literal("build-settings-index-and-level-name"),
  build_index: uint32,
  scene_path: z.string().min(1),
  game_object_count: uint32,
  settings: z.strictObject({
    ...identity,
    object_index: uint32,
    path_id: unityPathIdSchema,
  }),
  level: z.strictObject(identity),
});

type Scene = z.output<typeof unitySceneSchema>;
type Candidate = {
  location: Scene["level"];
  inspection: UnityAsset | undefined;
};
class SceneFiles {
  readonly #files = new Map<string, Candidate | null>();
  add(
    path: string,
    location: Scene["level"],
    inspection: UnityAsset | undefined,
  ) {
    if (
      path !== "globalgamemanagers" &&
      !/^level(?:0|[1-9][0-9]*)$/u.test(path)
    )
      return;
    this.#files.set(
      path,
      this.#files.has(path) ? null : { location, inspection },
    );
  }
  scenes(): Scene[] {
    const manager = this.#files.get("globalgamemanagers");
    if (manager?.inspection?.kind !== "serialized-file") return [];
    const settings = manager.inspection.build_settings;
    if (settings?.status !== "read") return [];
    const result: Scene[] = [];
    for (const [build_index, scene_path] of settings.scenes.entries()) {
      if (!scene_path) continue;
      const file = this.#files.get("level" + String(build_index));
      if (file?.inspection?.kind !== "serialized-file") continue;
      const objects = file.inspection.objects;
      if (objects.status !== "counted") continue;
      result.push({
        basis: "build-settings-index-and-level-name",
        build_index,
        scene_path,
        game_object_count:
          objects.by_class.find((c) => c.class_id === 1)?.count ?? 0,
        settings: {
          ...manager.location,
          object_index: settings.object_index,
          path_id: settings.path_id,
        },
        level: file.location,
      });
    }
    return result;
  }
}

export function unitySceneMatches(
  entries: readonly ProjectedInventoryEntry[],
  complete: boolean,
): Scene[] {
  const direct = new SceneFiles();
  const matches: Scene[] = [];
  for (const entry of entries) {
    const occurrence_id = entry.occurrenceId;
    const asset = entry.unityAsset;
    if (
      complete &&
      entry.kind === "file" &&
      entry.path.startsWith("assets/bin/Data/")
    )
      direct.add(
        entry.path.slice("assets/bin/Data/".length),
        { occurrence_id },
        asset,
      );
    if (
      asset?.kind !== "unityfs-header" ||
      asset.bundle?.directory_status !== "complete"
    )
      continue;
    const bundle = new SceneFiles();
    for (const m of asset.bundle.members)
      if ((m.flags & 1) === 0)
        bundle.add(
          m.path,
          { occurrence_id, member_index: m.index },
          m.inspection,
        );
    for (const match of bundle.scenes()) matches.push(match);
  }
  return [...direct.scenes(), ...matches];
}
