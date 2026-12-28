import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";
import { parseEvidence } from "../../../src/domain/evidence.js";
import { createEvidenceBundle } from "../../../src/domain/evidenceBundle.js";
import { artifactInspectionResultSchema } from "../../../src/domain/artifactInspection.js";
import { analysisViewResultSchema } from "../../../src/domain/analysisView/analysisViewResult.js";
import { buildUnityFs } from "../../fixtures/unityfs.js";
import {
  buildUnitySerializedFile,
  unitySceneFixture,
} from "../../fixtures/unitySerializedFile.js";
import { writeApplicationZip } from "../../support/applicationSessionFixture.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { cliTest } from "../../support/cli/cliFixture.js";
import { inspectViewBundleArgs } from "../../support/cli/inspectEvidenceView.js";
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
    const second = await readPage({ ...view, offset: 1 });
    expect(pageOf(second.json)).toMatchObject({
      coverage: { total: 2, exhausted: true },
      items: [{ index: 3, name: "", class_id: 114 }],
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

cliTest(
  "pages standalone UnityFS objects by exact signed PathID without a nested index",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-unity-page-standalone-");
    const path = join(root, "example.bundle");
    await writeFile(
      path,
      buildUnityFs([{ path: "level0", data: unitySceneFixture(), flags: 4 }]),
    );
    const inspected = await cli.run({
      arguments: ["inspect-artifact", path, "--detail", "complete", "--json"],
    });
    const occurrence_id = inventoryOf(inspected.json).occurrences.find(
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
