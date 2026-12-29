import { createHash } from "node:crypto";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";
import { parseEvidence } from "../../../src/domain/evidence.js";
import { createEvidenceBundle } from "../../../src/domain/evidenceBundle.js";
import { artifactInspectionResultSchema } from "../../../src/domain/artifactInspection.js";
import { analysisViewResultSchema } from "../../../src/domain/analysisView/analysisViewResult.js";
import { buildUnityFs } from "../../fixtures/unityfs.js";
import {
  buildUnitySerializedFile,
  unityBehaviour,
  unityBehaviourTree,
  unityGameObject,
  unityPointer,
  unitySceneFixture,
  unityString,
} from "../../fixtures/unitySerializedFile.js";
import { writeApplicationZip } from "../../support/applicationSessionFixture.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { cliTest } from "../../support/cli/cliFixture.js";
import {
  inspectEvidenceView,
  inspectViewBundleArgs,
} from "../../support/cli/inspectEvidenceView.js";
import { callOk } from "../../support/mcp/toolResult.js";

const inventoryOf = (input: unknown) =>
  artifactInspectionResultSchema.parse(parseEvidence(input).normalized_result)
    .substeps[0]!.evidence.normalized_result;
const pageOf = (input: unknown) => {
  const p = analysisViewResultSchema.parse(
    parseEvidence(input).normalized_result,
  );
  if (p.kind !== "inventory") throw new Error("Expected an inventory page");
  return p;
};

async function directApkWithExternalLinks() {
  const scene = buildUnitySerializedFile({
    little: false,
    version: 17,
    types: [1],
    objects: [0],
    payloads: [
      unityGameObject(
        "root",
        [
          unityPointer(7n, 1, false),
          unityPointer(8n, 1, false),
          unityPointer(9n, 1, false),
          unityPointer(9n, 2, false),
          unityPointer(9n, 3, false),
          unityPointer(9n, 4, false),
          unityPointer(9n, 5, false),
          unityPointer(9n, 6, false),
          unityPointer(9n, 7, false),
          unityPointer(9n, 8, false),
          unityPointer(9n, 9, false),
          unityPointer(0n, 1, false),
          unityPointer(1n, 0, false),
          unityPointer(1n, -1, false),
        ],
        false,
      ),
    ],
    externals: [
      "shared.assets",
      "absent.assets",
      "../shared.assets",
      "archive:/folder/shared.assets",
      "corrupt.assets",
      "level1",
      "Resources/unity_builtin_extra",
      "duplicate.assets",
    ].map((path) => ({ path })),
  });
  const assets = buildUnitySerializedFile({
    types: [28],
    objects: [0, 0, 0],
    pathIds: [7n, 9n, 7n],
    payloads: [unityString("A"), unityString("B"), unityString("C")],
  });
  return writeApplicationZip("rea-unity-direct-apk-", "App.apk", [
    { path: "assets/bin/Data/shared.assets", content: assets },
    { path: "assets/bin/Data/level1", content: scene },
    { path: "assets/bin/Data/corrupt.assets", content: "short" },
    {
      path: "assets/bin/Data/Resources/unity_builtin_extra",
      content: assets,
    },
    { path: "./assets/bin/Data/duplicate.assets", content: assets },
    { path: "assets/bin/Data/duplicate.assets", content: assets },
  ]);
}

cliTest(
  "keeps direct APK external declarations, file identity and distinct unresolved outcomes",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-unity-direct-");
    const apk = await directApkWithExternalLinks();
    const inspected = await cli.run({
      arguments: ["inspect-artifact", apk, "--detail", "complete", "--json"],
    });
    expect(inspected.exitCode, inspected.stdout + inspected.stderr).toBe(0);
    const inventory = inventoryOf(inspected.json);
    const id = (name: string) =>
      inventory.occurrences.find(
        (row) => row.logical_path === "assets/bin/Data/" + name,
      )!.occurrence_id;
    const parent = join(root, "inspection.json");
    await writeFile(parent, JSON.stringify(inspected.json));
    const result = await inspectEvidenceView(
      cli,
      parent,
      join(root, "query.json"),
    )({
      kind: "inventory",
      collection: "unity_objects",
      artifact_path: apk,
      occurrence_id: id("level1"),
      resolve_external: true,
      dependency_graph: true,
    });
    expect(result).toMatchObject({
      dependency_graph: {
        nodes: [
          { kind: "build", index: 0 },
          {
            kind: "external",
            index: 1,
            file: { occurrence_id: id("shared.assets") },
          },
          {
            kind: "external",
            index: 1,
            file: { occurrence_id: id("Resources/unity_builtin_extra") },
          },
        ],
        edges: [
          { to: null, status: "ambiguous_object" },
          { to: null, status: "missing_object" },
          { to: 1, status: "matched" },
          { to: null, status: "missing_file" },
          { to: null, status: "unsupported_path" },
          { to: null, status: "unsupported_path" },
          { to: null, status: "unavailable_file" },
          { to: null, status: "self_reference" },
          { to: 2, status: "matched" },
          { to: null, status: "ambiguous_file" },
          { to: null, status: "missing_declaration" },
          { to: null, status: "null" },
          { from: 0, to: 0, status: "local" },
          { to: null, status: "invalid" },
        ],
      },
      items: [
        {
          links: [
            { external: { status: "ambiguous_object" } },
            { external: { status: "missing_object" } },
            {
              external: {
                status: "matched",
                file: { occurrence_id: id("shared.assets") },
                object: { index: 1, name: "B" },
              },
            },
            { external: { status: "missing_file" } },
            {
              external: {
                status: "unsupported_path",
                declaration: { path: "../shared.assets" },
              },
            },
            { external: { status: "unsupported_path" } },
            { external: { status: "unavailable_file" } },
            { external: { status: "self_reference" } },
            {
              external: {
                status: "matched",
                file: { occurrence_id: id("Resources/unity_builtin_extra") },
                object: { index: 1, name: "B" },
              },
            },
            { external: { status: "ambiguous_file" } },
            { external: { status: "missing_declaration" } },
            { resolution: "null" },
            { resolution: "local", target_index: 0 },
            { resolution: "invalid" },
          ],
        },
      ],
    });
    expect(result).not.toHaveProperty(
      "items.0.links.2.external.file.member_index",
    );
  },
);

async function typedScriptBundle() {
  const script = -9007199254740995n;
  const name = "globalgamemanagers.assets";
  const scene = buildUnitySerializedFile({
    types: [114, 28],
    trees: [
      unityBehaviourTree(
        [1, 222, "priority", 4],
        [1, 616, "fallback", 12],
        [2, 222, "m_FileID", 4],
        [2, 814, "m_PathID", 8],
      ),
    ],
    objects: [0, 1, 0],
    pathIds: [10n, script, 30n],
    payloads: [
      Buffer.concat([
        unityBehaviour(unityPointer(script, 2)),
        Buffer.from([5, 0, 0, 0]),
        unityPointer(12n, 2),
      ]),
      unityString("wrong file"),
      Buffer.concat([
        unityBehaviour(unityPointer(12n, 2)),
        Buffer.alloc(4),
        unityPointer(0n),
      ]),
    ],
    scriptTypes: [{ file: 2, path: script }],
    externals: [
      { path: "unrelated.assets" },
      { path: name, type: 2, guid: Buffer.alloc(16, 0xab) },
    ],
  });
  const scripts = buildUnitySerializedFile({
    types: [115],
    objects: [0, 0],
    pathIds: [12n, script],
    payloads: [unityString("CameraController"), unityString("SceneController")],
  });
  const bundle = buildUnityFs(
    [
      { path: name, flags: 4, data: scripts },
      { path: "level0", flags: 4, data: scene },
      { path: "other/" + name, flags: 4, data: scene },
    ],
    { blockSize: 33, blocksInfoAtEnd: true },
  );
  const apk = await writeApplicationZip("rea-unity-siblings-", "App.apk", [
    { path: "assets/bin/Data/" + name, content: scene },
    { path: "assets/bin/Data/data.unity3d", content: bundle },
  ]);
  const sha256 = createHash("sha256").update(scripts).digest("hex");
  return { apk, script, name, sha256 };
}
function typedScriptGraph(
  script: bigint,
  occurrence_id: string,
  sha256: string,
) {
  return {
    nodes: [
      { kind: "build", index: 0, path_id: "10" },
      {
        kind: "external",
        index: 1,
        path_id: String(script),
        file: { occurrence_id, member_index: 0, sha256 },
      },
      {
        kind: "external",
        index: 0,
        name: "CameraController",
        path_id: "12",
      },
      { kind: "build", index: 2, path_id: "30" },
    ],
    edges: [
      { from: 0, to: null, status: "missing", field: "m_GameObject" },
      { from: 0, to: 1, status: "matched", field: "m_Script" },
      {
        from: 0,
        to: 2,
        status: "matched",
        field_name: "fallback",
        link_index: 2,
      },
      { from: 3, to: null, status: "missing" },
      { from: 3, to: 2, status: "matched", field: "m_Script" },
      { from: 3, to: null, status: "null", field_name: "fallback" },
    ],
  };
}
cliTest(
  "traces script and typed field references to the same verified APK bundle sibling via CLI and retained MCP",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-unity-external-");
    const { apk, script, name, sha256 } = await typedScriptBundle();
    const inspected = await cli.run({
      arguments: ["inspect-artifact", apk, "--detail", "complete", "--json"],
    });
    expect(inspected.exitCode, inspected.stderr).toBe(0);
    const occurrence = inventoryOf(inspected.json).occurrences.find(
      (o) => o.unity_asset?.kind === "unityfs-header",
    )!;
    const { occurrence_id, unity_asset } = occurrence;
    if (unity_asset?.kind !== "unityfs-header")
      throw new Error("Expected a UnityFS header");
    expect(unity_asset.bundle?.members[0]?.sha256).toBe(sha256);
    const view = {
      kind: "inventory",
      collection: "unity_objects",
      artifact_path: apk,
      occurrence_id,
      member_index: 1,
      class_ids: [114],
    };
    const parent = join(root, "evidence.json");
    await writeFile(parent, JSON.stringify(inspected.json));
    const read = inspectEvidenceView(cli, parent, join(root, "page.json"));
    const traced = {
      ...view,
      resolve_external: true,
      decode_fields: true,
      dependency_graph: true,
    };
    const result = await read(traced);
    if (result.kind !== "inventory")
      throw new Error("Expected an inventory page");
    expect(result).toMatchObject({
      parent_evidence_id: parseEvidence(inspected.json).evidence_id,
      coverage: { total: 2, examined: 2, exhausted: true },
      dependency_graph: typedScriptGraph(script, occurrence_id, sha256),
      items: [
        {
          index: 0,
          script_fields: {
            status: "read",
            fields: [
              { name: "priority", value: 5, offset: 32, byte_size: 4 },
              { name: "fallback", value: { link_index: 2 } },
            ],
          },
          links: [
            { resolution: "missing" },
            {
              field: "m_Script",
              resolution: "external",
              file_id: 2,
              path_id: String(script),
              external: {
                status: "matched",
                declaration: { path: name, guid_hex: "ab".repeat(16), type: 2 },
                file: { occurrence_id, member_index: 0, sha256 },
                object: { index: 1, class_id: 115, name: "SceneController" },
              },
            },
            {
              field: "script_field",
              file_id: 2,
              path_id: "12",
              resolution: "external",
              external: {
                status: "matched",
                file: { occurrence_id, member_index: 0, sha256 },
                object: { class_id: 115, name: "CameraController" },
              },
            },
          ],
        },
        {
          index: 2,
          script_fields: {
            status: "read",
            fields: [
              { name: "priority", value: 0 },
              { name: "fallback", value: { link_index: 2 } },
            ],
          },
          links: [
            { resolution: "missing" },
            {
              external: {
                status: "matched",
                object: { index: 0, name: "CameraController" },
              },
            },
            { field: "script_field", resolution: "null" },
          ],
        },
      ],
    });
    const call = await cli.sharedMcpCall!();
    await callOk(call, "open_binary", { path: apk });
    try {
      const retained = await callOk(call, "inspect_artifact", {
        detail: "complete",
      });
      const source = {
        kind: "retained-evidence",
        evidence_id: parseEvidence(retained.structuredContent).evidence_id,
      };
      const mcpPage = await callOk(call, "inspect_analysis_view", {
        source,
        view: { ...traced, offset: 1, limit: 1 },
      });
      expect(pageOf(mcpPage.structuredContent).items).toEqual(
        result.items.slice(1),
      );
      expect(pageOf(mcpPage.structuredContent).dependency_graph).toMatchObject({
        nodes: [
          { kind: "build", index: 2 },
          { kind: "external", name: "CameraController" },
        ],
        edges: [
          { row_index: 2 },
          { row_index: 2, from: 0, to: 1 },
          { row_index: 2 },
        ],
      });
      const plain = await callOk(call, "inspect_analysis_view", {
        source,
        view,
      });
      expect(pageOf(plain.structuredContent).items[0]).not.toHaveProperty(
        "links.1.external",
      );
      expect(pageOf(plain.structuredContent).items[0]).not.toHaveProperty(
        "script_fields",
      );
      expect(pageOf(plain.structuredContent)).not.toHaveProperty(
        "dependency_graph",
      );
    } finally {
      await callOk(call, "close_binary");
    }
  },
);

cliTest(
  "pages the selected APK bundle occurrence via CLI and retained MCP, preserving duplicates, filters and carrier identity",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-unity-view-");
    const bundle = buildUnityFs(
      [
        {
          path: "level0",
          flags: 4,
          data: buildUnitySerializedFile({ objects: [] }),
        },
        { path: "level0", flags: 4, data: unitySceneFixture() },
      ],
      { blocksInfoAtEnd: true, blockSize: 33 },
    );
    const apk = await writeApplicationZip("rea-unity-view-apk-", "App.apk", [
      { path: "./assets/pack", content: "other" },
      { path: "assets/pack", content: bundle },
      { path: "assets/bin/Data/level1", content: unitySceneFixture(false) },
    ]);
    const inspection = await cli.run({
      arguments: ["inspect-artifact", apk, "--detail", "complete", "--json"],
    });
    expect(inspection.exitCode, inspection.stderr).toBe(0);
    const inventory = inventoryOf(inspection.json);
    const occurrence_id = inventory.occurrences.find(
      (o) => o.unity_asset?.kind === "unityfs-header",
    )!.occurrence_id;
    const view = {
      kind: "inventory",
      collection: "unity_objects",
      artifact_path: apk,
      occurrence_id,
      member_index: 1,
      class_ids: [1, 114],
      offset: 0,
      limit: 1,
    };
    const parent = join(root, "evidence.json");
    await writeFile(parent, JSON.stringify(inspection.json));
    const readPage = async (v: unknown) => {
      const input = join(root, "request.json");
      await writeFile(
        input,
        JSON.stringify({
          source: { kind: "evidence-file", path: parent },
          view: v,
        }),
      );
      return cli.run({ arguments: ["inspect-analysis-view", input, "--json"] });
    };
    const first = await readPage(view);
    expect(first.exitCode, first.stdout + first.stderr).toBe(0);
    const page = pageOf(first.json);
    expect(page).toMatchObject({
      coverage: { total: 2, examined: 1, next_offset: 1, exhausted: false },
      items: [
        {
          name: "Bánh",
          path_id: "-9007199254740993",
          links: [
            { resolution: "local", target_class_id: 4 },
            { resolution: "local", target_class_id: 114 },
          ],
        },
      ],
    });
    const second = await readPage({ ...view, offset: 1, decode_fields: true });
    expect(pageOf(second.json)).toMatchObject({
      coverage: { total: 2, exhausted: true },
      items: [
        {
          index: 3,
          name: "",
          class_id: 114,
          script_fields: { status: "no_type_tree" },
        },
      ],
    });
    const direct = await readPage({
      ...view,
      occurrence_id: inventory.occurrences.find(
        (o) => o.unity_asset?.kind === "serialized-file",
      )!.occurrence_id,
      member_index: undefined,
    });
    expect(pageOf(direct.json).items).toEqual(page.items);
    const call = await cli.sharedMcpCall!();
    await callOk(call, "open_binary", { path: apk });
    try {
      const inspected = await callOk(call, "inspect_artifact", {
        detail: "complete",
      });
      const source = {
        kind: "retained-evidence",
        evidence_id: parseEvidence(inspected.structuredContent).evidence_id,
      };
      const selected = await callOk(call, "inspect_analysis_view", {
        source,
        view,
      });
      expect(pageOf(selected.structuredContent).items).toEqual(page.items);
      const empty = await callOk(call, "inspect_analysis_view", {
        source,
        view: { ...view, member_index: 0 },
      });
      expect(pageOf(empty.structuredContent)).toMatchObject({
        coverage: { total: 0, exhausted: true },
        items: [],
      });
      const invalid = await call("inspect_analysis_view", {
        source,
        view: { ...view, member_index: 9 },
      });
      expect(invalid.isError).toBe(true);
    } finally {
      await callOk(call, "close_binary");
    }
    await writeFile(apk, "changed");
    const changed = await readPage(view);
    expect(changed.exitCode).not.toBe(0);
    expect(changed.stdout + changed.stderr).toMatch(/changed/u);
  },
);

async function sceneWithLevels() {
  const root = await createTestTempDirectory("rea-unity-comparison-");
  const path = join(root, "scene.bundle");
  const scene_path = join(root, "Scene.unity");
  const script = join(root, "Counter.cs.meta");
  const prefab = join(root, "Level.prefab");
  const second = join(root, "Level2.prefab");
  const guid = "12345678901234567890123456789012";
  const asset = "a".repeat(32);
  const other = "b".repeat(32);
  const header = "%YAML 1.1\n%TAG !u! tag:unity3d.com,2011:\n";
  await writeFile(
    scene_path,
    header +
      [
        "--- !u!1 &1000",
        "GameObject:",
        "  m_Name: Factory",
        "  m_Component:",
        "  - component: {fileID: 1001}",
        "--- !u!114 &1001",
        "MonoBehaviour:",
        "  m_GameObject: {fileID: 1000}",
        "  m_Enabled: 1",
        "  m_Script: {fileID: 11500000, guid: " + guid + ", type: 3}",
        "  rate: 0.40",
        "  levels:",
        "  - {fileID: 9007199254740995, guid: " + asset + ", type: 3}",
        "  - {fileID: 9007199254740995, guid: " + other + ", type: 3}",
        "  - {fileID: 0}",
        "  - {fileID: 9007199254740995, guid: " + asset + ", type: 3}",
        "  self: {fileID: 1001}",
        "  missing: {fileID: 1000, guid: " + "c".repeat(32) + ", type: 3}",
        "",
      ].join("\n"),
  );
  await writeFile(script, "fileFormatVersion: 2\nguid: " + guid + "\n");
  await writeFile(prefab + ".meta", "guid: " + asset + "\n");
  await writeFile(second + ".meta", "guid: " + other + "\n");
  await writeFile(
    second,
    header + "--- !u!114 &9007199254740995\nMonoBehaviour:\n  count: 60\n",
  );
  await writeFile(
    prefab,
    header + "--- !u!114 &9007199254740995\nMonoBehaviour:\n  count: 50\n",
  );
  const data = buildUnitySerializedFile({
    types: [1, 114],
    objects: [0, 1],
    pathIds: [-9007199254740993n, 44n],
    payloads: [
      unityGameObject("Factory", [unityPointer(44n)]),
      unityBehaviour(unityPointer(5n, 1)),
    ],
    externals: [{ path: "scripts.assets" }],
  });
  const scripts = buildUnitySerializedFile({
    types: [115],
    objects: [0],
    pathIds: [5n],
    payloads: [unityString("Counter")],
  });
  await writeFile(
    path,
    buildUnityFs([
      { path: "level0", flags: 4, data },
      { path: "scripts.assets", flags: 4, data: scripts },
    ]),
  );
  return {
    root,
    path,
    scene_path,
    script,
    prefab,
    second,
    guid,
    asset,
    header,
  };
}
const sceneGraph = {
  nodes: [
    { kind: "build", path_id: "44", index: 1 },
    { kind: "build", path_id: "-9007199254740993", index: 0 },
    { kind: "external", name: "Counter" },
    { kind: "scene", file_index: 0, file_id: "1001" },
    { kind: "scene", file_index: 0, file_id: "1000" },
    { kind: "script", file_index: 1, file_id: "11500000" },
    { kind: "prefab", file_index: 2, file_id: "9007199254740995" },
    { kind: "prefab", file_index: 4, file_id: "9007199254740995" },
  ],
  edges: [
    {
      kind: "build",
      from: 0,
      to: 1,
      field: "m_GameObject",
      status: "local",
    },
    {
      kind: "build",
      from: 0,
      to: 2,
      field: "m_Script",
      status: "matched",
    },
    { kind: "candidate", from: 0, to: 3, row_index: 1 },
    { kind: "scene", from: 3, to: 4, field: "m_GameObject" },
    { kind: "scene", from: 3, to: 5, field: "m_Script" },
    {
      kind: "reference",
      from: 3,
      to: 6,
      field: "levels",
      field_index: 1,
      reference_index: 0,
    },
    { from: 3, to: 7, reference_index: 1 },
    { from: 3, to: null, reference_index: 2, status: "null" },
    { from: 3, to: 6, reference_index: 3 },
    { from: 3, to: 3, field: "self", status: "local" },
    { from: 3, to: null, field: "missing", status: "unselected" },
  ],
};
function sceneComparison(guid: string, asset: string) {
  return [
    {
      path_id: "44",
      script_fields: { status: "no_type_tree" },
      project_comparison: {
        status: "candidate",
        game_object: "Factory",
        component_file_id: "1001",
        game_object_file_id: "1000",
        script_guid: guid,
        source_enabled: true,
        build_enabled: false,
        fields: [
          { name: "rate", text: "0.40" },
          {
            name: "levels",
            references: [
              {
                file_id: "9007199254740995",
                guid: asset,
                status: "resolved",
                target: {
                  file_index: 2,
                  class_id: 114,
                  scalars: [{ name: "count", text: "50" }],
                },
              },
              {
                target: {
                  file_index: 4,
                  scalars: [{ name: "count", text: "60" }],
                },
              },
              { status: "null" },
              { status: "resolved", target: { file_index: 2 } },
            ],
          },
          { name: "self" },
          { name: "missing" },
        ],
      },
    },
  ];
}
cliTest(
  "compares an explicit Unity scene and prefab to stripped Android objects in CLI and retained MCP",
  async ({ cli }) => {
    const {
      root,
      path,
      scene_path,
      script,
      prefab,
      second,
      guid,
      asset,
      header,
    } = await sceneWithLevels();
    const inspected = await cli.run({
      arguments: ["inspect-artifact", path, "--detail", "complete", "--json"],
    });
    const occurrence_id = inventoryOf(inspected.json).occurrences.find(
      (row) => row.logical_path === "level0",
    )!.occurrence_id;
    const parent = join(root, "inspection.json");
    await writeFile(parent, JSON.stringify(inspected.json));
    const view = {
      kind: "inventory",
      collection: "unity_objects",
      artifact_path: path,
      occurrence_id,
      class_ids: [114],
      path_ids: ["44"],
      dependency_graph: true,
      resolve_external: true,
      decode_fields: true,
      project_sources: {
        scene_path,
        script_meta_paths: [script],
        asset_paths: [prefab, second],
      },
    };
    const page = await inspectEvidenceView(
      cli,
      parent,
      join(root, "page.json"),
    )(view);
    if (page.kind !== "inventory") throw new Error("Expected inventory page");
    expect(page).toMatchObject({
      coverage: { exhausted: true, total: 1 },
      project_files: [
        { path: scene_path },
        { path: script },
        { path: prefab },
        { path: prefab + ".meta" },
        { path: second },
        { path: second + ".meta" },
      ],
      dependency_graph: sceneGraph,
      items: sceneComparison(guid, asset),
    });
    const call = await cli.sharedMcpCall!();
    await callOk(call, "open_binary", { path });
    try {
      const retained = await callOk(call, "inspect_artifact", {
        detail: "complete",
      });
      const source = {
        kind: "retained-evidence",
        evidence_id: parseEvidence(retained.structuredContent).evidence_id,
      };
      const mcp = await callOk(call, "inspect_analysis_view", { source, view });
      expect(pageOf(mcp.structuredContent)).toMatchObject({
        items: page.items,
        project_files: page.project_files,
        dependency_graph: page.dependency_graph,
      });
      const invalid = await call("inspect_analysis_view", {
        source,
        view: { ...view, resolve_external: false },
      });
      expect(invalid.isError).toBe(true);
      await writeFile(
        prefab,
        header + "--- !u!114 &11\nMonoBehaviour:\n  count: 9\n",
      );
      const fresh = pageOf(
        (await callOk(call, "inspect_analysis_view", { source, view }))
          .structuredContent,
      );
      expect(fresh).toMatchObject({
        items: [
          {
            project_comparison: {
              fields: [
                { name: "rate" },
                {
                  references: [
                    { status: "missing_object" },
                    { status: "resolved" },
                    { status: "null" },
                    { status: "missing_object" },
                  ],
                },
                { name: "self" },
                { name: "missing" },
              ],
            },
          },
        ],
      });
      expect(fresh.project_files?.[2]?.sha256).not.toEqual(
        page.project_files?.[2]?.sha256,
      );
      expect(fresh.dependency_graph?.nodes).not.toContainEqual(
        expect.objectContaining({ file_index: 2 }),
      );
      expect(fresh.dependency_graph?.edges[5]).toMatchObject({
        to: null,
        status: "missing_object",
      });
    } finally {
      await callOk(call, "close_binary");
    }
  },
);

cliTest(
  "reports retained Unity object pages after source removal and keeps report paging separate from inventory coverage",
  async ({ cli }) => {
    const { root, path, scene_path, script, prefab, second, guid, asset } =
      await sceneWithLevels();
    const call = await cli.sharedMcpCall!();
    await callOk(call, "open_binary", { path });
    try {
      const inspected = await callOk(call, "inspect_artifact", {
        detail: "complete",
      });
      const inspection = parseEvidence(inspected.structuredContent);
      const occurrence_id = inventoryOf(inspection).occurrences.find(
        (row) => row.logical_path === "level0",
      )!.occurrence_id;
      const source = {
        kind: "retained-evidence",
        evidence_id: inspection.evidence_id,
      };
      const invalid = await call("inspect_analysis_view", {
        source,
        view: { kind: "unity-report" },
      });
      expect(invalid.isError).toBe(true);
      expect(JSON.stringify(invalid.content)).toContain("unity_objects");
      const result = await callOk(call, "inspect_analysis_view", {
        source,
        view: {
          kind: "inventory",
          collection: "unity_objects",
          artifact_path: path,
          occurrence_id,
          offset: 1,
          limit: 1,
          resolve_external: true,
          decode_fields: true,
          project_sources: {
            scene_path,
            script_meta_paths: [script],
            asset_paths: [prefab, second],
          },
        },
      });
      const stored = parseEvidence(result.structuredContent);
      const saved = join(root, "page-evidence.json");
      await writeFile(saved, JSON.stringify(stored));
      await rm(prefab);
      await rm(scene_path);
      const retained = {
        kind: "retained-evidence",
        evidence_id: stored.evidence_id,
      };
      const view = { kind: "unity-report", limit: 1, asset_fields: ["count"] };
      const first = parseEvidence(
        (
          await callOk(call, "inspect_analysis_view", {
            source: retained,
            view,
          })
        ).structuredContent,
      );
      const report = analysisViewResultSchema.parse(first.normalized_result);
      expect(report).toMatchObject({
        kind: "unity-report",
        parent_evidence_id: stored.evidence_id,
        source_page: {
          inventory_parent_id: inspection.evidence_id,
          occurrence_id,
          resolve_external: true,
          decode_fields: true,
          offset: 1,
          coverage: { total: 2, examined: 1, exhausted: true },
        },
        coverage: { total: 2, examined: 1, next_offset: 1, exhausted: false },
        totals: {
          objects: 1,
          mono_behaviours: 1,
          named_scripts: 1,
          missing_type_trees: 1,
          project_candidates: 1,
          project_references: { local: 1, resolved: 3, unresolved: 1, null: 1 },
        },
        items: [
          {
            kind: "class",
            class_id: 114,
            objects: 1,
            largest_object: { index: 1, path_id: "44" },
          },
        ],
      });
      if (report.kind !== "unity-report")
        throw new Error("Expected Unity report");
      const next = { ...view, offset: report.coverage.next_offset };
      const mcp = await callOk(call, "inspect_analysis_view", {
        source: retained,
        view: next,
      });
      const complete = analysisViewResultSchema.parse(
        parseEvidence(mcp.structuredContent).normalized_result,
      );
      expect(complete).toMatchObject({
        coverage: { examined: 1, next_offset: null, exhausted: true },
        items: [
          {
            kind: "component",
            script_name: "Counter",
            game_object_name: "Factory",
            ...sceneComparison(guid, asset)[0],
          },
        ],
      });
      const read = inspectEvidenceView(cli, saved, join(root, "report.json"));
      expect(await read(next)).toEqual(complete);
      const narrow = await read({ ...next, asset_fields: [] });
      if (
        narrow.kind !== "unity-report" ||
        narrow.items[0]?.kind !== "component"
      )
        throw new Error("Expected one component");
      const candidate = narrow.items[0].project_comparison;
      if (candidate?.status !== "candidate")
        throw new Error("Expected scene candidate");
      expect(candidate.fields[1]).toMatchObject({
        name: "levels",
        references: [
          { target: { file_index: 2, scalars: [] } },
          { target: { file_index: 4, scalars: [] } },
          { status: "null" },
          { target: { file_index: 2, scalars: [] } },
        ],
      });
      expect(narrow.project_files).toEqual(pageOf(stored).project_files);
    } finally {
      await callOk(call, "close_binary");
    }
  },
);

cliTest(
  "pages standalone UnityFS objects by exact signed PathID without a nested index",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-unity-page-standalone-");
    const path = join(root, "example.bundle");
    await writeFile(
      path,
      buildUnityFs([
        { path: "level0", data: unitySceneFixture(), flags: 4 },
        {
          path: "level2",
          flags: 4,
          data: buildUnitySerializedFile({
            types: [114],
            objects: [0],
            payloads: [unityBehaviour(unityPointer(3n, 1))],
            externals: [{ path: "level0" }],
          }),
        },
      ]),
    );
    const inspected = await cli.run({
      arguments: ["inspect-artifact", path, "--detail", "complete", "--json"],
    });
    const { occurrences } = inventoryOf(inspected.json);
    const occurrence_id = occurrences.find(
      (o) => o.logical_path === "level0",
    )!.occurrence_id;
    const view = {
      kind: "inventory",
      collection: "unity_objects",
      artifact_path: path,
      occurrence_id,
      path_ids: ["99"],
    };
    const input = join(root, "page.json");
    await writeFile(
      input,
      JSON.stringify({
        source: { kind: "inline", evidence: inspected.json },
        view,
      }),
    );
    const result = await cli.run({
      arguments: ["inspect-analysis-view", input, "--json"],
    });
    expect(result.exitCode, result.stdout + result.stderr).toBe(0);
    expect(pageOf(result.json)).toMatchObject({
      coverage: { total: 1, exhausted: true },
      items: [
        {
          class_name: "Transform",
          path_id: "99",
          links: [
            {
              field: "m_GameObject",
              path_id: "-9007199254740993",
              resolution: "local",
            },
          ],
        },
      ],
    });
    const parent = parseEvidence(inspected.json);
    const bundle = join(root, "evidence-bundle.json");
    await writeFile(bundle, JSON.stringify(createEvidenceBundle([parent])));
    const evidence_id = parent.evidence_id;
    const selected = await cli.run({
      arguments: [
        "inspect-analysis-view",
        JSON.stringify({
          source: { kind: "evidence-file", path: bundle, evidence_id },
          view,
        }),
        "--json",
      ],
    });
    expect(selected.exitCode, selected.stdout + selected.stderr).toBe(0);
    expect(pageOf(selected.json)).toEqual(pageOf(result.json));
    const external = await inspectEvidenceView(
      cli,
      bundle,
      input,
    )({
      ...view,
      occurrence_id: occurrences.find((o) => o.logical_path === "level2")!
        .occurrence_id,
      path_ids: ["1"],
      resolve_external: true,
    });
    expect(external).toMatchObject({
      items: [
        {
          links: [
            { resolution: "missing" },
            {
              external: {
                status: "matched",
                file: { occurrence_id },
                object: { class_id: 28, name: "杏" },
              },
            },
          ],
        },
      ],
    });
    expect(external).not.toHaveProperty(
      "items.0.links.1.external.file.member_index",
    );
    const offline = await cli.run({
      arguments: inspectViewBundleArgs(
        { source: { kind: "retained-evidence", evidence_id }, view },
        bundle,
      ),
    });
    expect(offline.json).toMatchObject({
      code: "invalid_request",
      details: {
        issues: [
          { path: ["view"], message: expect.stringContaining("evidence-file") },
        ],
      },
    });
  },
);
