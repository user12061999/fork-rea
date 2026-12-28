import { Budget } from "./budget.js";
import type { UnitySerializedInspection } from "./unityAsset.js";
import { UnityObjectPageProbe } from "./unityObjectPage.js";
import { UnitySerializedFileProbe } from "./unitySerializedFile.js";
import { UNITY_REPRESENTATION_BYTES } from "./unityfsFormat.js";

export function serializedInventoryProbe(size: number, path: string) {
  if (
    path !== "globalgamemanagers" &&
    path !== "assets/bin/Data/globalgamemanagers"
  )
    return new UnitySerializedFileProbe(size);
  const classes = new Budget(UNITY_REPRESENTATION_BYTES);
  const probe = new UnityObjectPageProbe(
    size,
    { offset: 0, limit: 1, class_ids: [141] },
    classes,
  );
  return {
    write(chunk: Buffer) {
      probe.write(chunk);
    },
    finish(observed: number, budget: Budget): UnitySerializedInspection {
      if (observed === 0) probe.write(Buffer.alloc(0));
      const file = probe.inspection;
      if (observed !== size || file === undefined)
        return {
          kind: "unresolved",
          reason: "malformed",
          detail: "Member length differs from its declaration.",
        };
      if (file.kind !== "serialized-file" || file.objects.status !== "counted")
        return file;
      const limit = {
        status: "unknown",
        reason: "limit",
        detail: `Unity metadata exceeds the ${String(budget.maximum)}-byte inventory representation budget. Inspect this bundle separately.`,
      } as const;
      if (!budget.tryCharge(classes.used)) return { ...file, objects: limit };
      const page = probe.finish(observed);
      if (page === undefined || page.total === 0) return file;
      const row = page.items[0]!;
      if (page.total !== 1)
        return {
          ...file,
          build_settings: {
            status: "unknown",
            reason: "malformed",
            detail:
              "Multiple BuildSettings objects do not select one scene list.",
          },
        };
      if (row.build_scenes === undefined)
        return {
          ...file,
          build_settings: {
            status: "unknown",
            reason:
              row.payload_status === "read" ? "malformed" : row.payload_status,
            detail:
              row.payload_status === "limit"
                ? "Scene names exceed the 64 KiB Unity object prefix. Extract the file for further analysis."
                : "Cannot establish the BuildSettings scene list from this object layout.",
          },
        };
      const scenes = row.build_scenes;
      if (
        !budget.tryCharge(
          512 +
            scenes.reduce(
              (sum, name) => sum + 128 + 24 * Buffer.byteLength(name),
              0,
            ),
        )
      )
        return { ...file, build_settings: limit };
      return {
        ...file,
        build_settings: {
          status: "read",
          object_index: row.index,
          path_id: row.path_id,
          scenes,
        },
      };
    },
  };
}
