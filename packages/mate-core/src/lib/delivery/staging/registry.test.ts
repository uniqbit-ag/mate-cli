import { describe, expect, test } from "bun:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { OPENSPEC_LAYOUT } from "../../../runtime/submitted-arrivals";
import { declaredSubmitType, defaultArtifactType, loadSubmitWorkflow } from "./registry";

describe("defaultArtifactType", () => {
  // The session-start sync may not import `lib/`, so it reads the layout from OPENSPEC_LAYOUT.
  test("keeps the folders and record names of OPENSPEC_LAYOUT", () => {
    const type = defaultArtifactType();
    expect([type.source, type.archiveRoot]).toEqual([
      OPENSPEC_LAYOUT.source,
      OPENSPEC_LAYOUT.archiveRoot,
    ]);
    for (const id of ["2026-11-02-acme-login", "acme-login", "2026-11-02"]) {
      const name = type.isRecordId(id) ? type.recordName(id) : null;
      expect(OPENSPEC_LAYOUT.recordName(id)).toBe(name);
    }
  });
});

describe("loadSubmitWorkflow", () => {
  test("a companion without a workflow has no workflow and no declared type", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "acme-submit-workflow-"));
    try {
      await fs.mkdir(path.join(dir, ".mate", "config"), { recursive: true });
      await fs.writeFile(
        path.join(dir, ".mate", "config", "framework.yaml"),
        "capabilities:\n  - name: rtk\n",
      );
      expect(await loadSubmitWorkflow(dir)).toEqual({ workflow: null });
      expect(await declaredSubmitType(dir)).toBeUndefined();
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
