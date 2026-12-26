import fs from "node:fs";
import path from "node:path";

import { afterEach, describe, expect, test } from "bun:test";

import {
  canonicalSpec,
  makeStagingFixture,
  proposeLocally,
  REAL_OPENSPEC,
  requirement,
  type StagingFixture,
} from "../../../../test/staging-fixture";
import { installLiveProgress } from "../../live-progress";
import type { RunOpenSpec } from "../../openspec-cli";
import { openspecArtifactType } from "./openspec-type";

const TIMEOUT = 60_000;
const fixtures: StagingFixture[] = [];

afterEach(() => {
  for (const fixture of fixtures.splice(0)) fixture.cleanup();
});

test("a failed check whose JSON names no failing issue reports stderr", async () => {
  const runner: RunOpenSpec = async () => ({
    code: 1,
    stdout: '{"items":[]}\n',
    stderr: "acme: cannot read widget/spec.md",
  });

  expect(await openspecArtifactType(runner).check("/companion", "acme-login")).toBe(
    "acme: cannot read widget/spec.md",
  );
});

describe.skipIf(!REAL_OPENSPEC)("the OpenSpec type's check", () => {
  test(
    "names the warning that failed it and leaves out informational lines",
    async () => {
      const fixture = await makeStagingFixture({
        widget: canonicalSpec("widget", "Widget renders"),
      });
      fixtures.push(fixture);
      const companion = fixture.clone("acme-companion");
      const overlong = `The widget SHALL glow ${"brightly ".repeat(60)}.`;
      proposeLocally(fixture, companion, "acme-login", {
        deltas: {
          widget:
            requirement("ADDED", "Widget glows", overlong) +
            // A MODIFIED target the spec lacks is only an INFO line under validate.
            requirement("MODIFIED", "Widget hums", "The widget SHALL hum."),
        },
      });

      const failure = await openspecArtifactType(fixture.runOpenSpec).check(
        companion,
        "acme-login",
      );

      expect(failure).toContain('[WARNING] widget/spec.md: ADDED "Widget glows"');
      expect(failure).not.toContain("INFO");
      expect(failure).not.toContain("Widget hums");
    },
    TIMEOUT,
  );
});

describe.skipIf(!REAL_OPENSPEC)("the OpenSpec type's apply of a retirement", () => {
  const removeWidget =
    "## REMOVED Requirements\n\n### Requirement: Widget renders\n**Reason**: The acme widget is retired.\n**Migration**: None.\n";

  async function retire(
    specs: Record<string, string>,
    deltas: Record<string, string>,
    prepare: (companion: string) => void = () => {},
  ) {
    const fixture = await makeStagingFixture(specs);
    fixtures.push(fixture);
    const companion = fixture.clone("acme-companion");
    prepare(companion);
    const change = proposeLocally(fixture, companion, "acme-retire", { deltas });
    fs.appendFileSync(path.join(change, ".openspec.yaml"), "retire_capabilities: true\n");
    const applied = await openspecArtifactType(fixture.runOpenSpec).apply(companion, "acme-retire");
    const spec = (capability: string) => {
      const file = path.join(companion, "openspec", "specs", capability, "spec.md");
      return fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
    };
    return { applied, spec };
  }

  test(
    "retires a spec whose only extra content is Mate's frontmatter",
    async () => {
      const warnings: string[] = [];
      const release = installLiveProgress({
        warn: (message) => warnings.push(message),
        releaseTerminal: () => {},
      });
      const { applied, spec } = await retire(
        { widget: canonicalSpec("widget", "Widget renders") },
        { widget: removeWidget },
      ).finally(release);

      expect(applied).toMatchObject({ ok: true });
      expect(spec("widget")).toBeNull();
      expect(warnings).toEqual([]);
    },
    TIMEOUT,
  );

  test(
    "still refuses a frontmatter block with a key Mate does not write",
    async () => {
      const { applied, spec } = await retire(
        {
          widget: canonicalSpec("widget", "Widget renders").replace(
            "tags: [openspec/spec]\n",
            "tags: [openspec/spec]\nowner: acme-team\n",
          ),
        },
        { widget: removeWidget },
      );

      expect(applied).toMatchObject({ ok: false, detail: expect.stringContaining('"type: spec"') });
      expect(spec("widget")).toStartWith("---\ntype: spec\n");
    },
    TIMEOUT,
  );

  test(
    "still refuses authored content below Mate's frontmatter and leaves the spec as it was",
    async () => {
      const widget = canonicalSpec("widget", "Widget renders").replace(
        "## Requirements",
        "## Notes\nThe acme team keeps these notes.\n\n## Requirements",
      );
      const { applied, spec } = await retire({ widget }, { widget: removeWidget });

      expect(applied).toMatchObject({ ok: false, detail: expect.stringContaining('"## Notes"') });
      expect(applied).not.toMatchObject({ detail: expect.stringContaining('"type: spec"') });
      expect(spec("widget")).toBe(widget);
    },
    TIMEOUT,
  );

  test(
    "leaves a symbolic link's target alone and refuses the retirement",
    async () => {
      const widget = canonicalSpec("widget", "Widget renders");
      let target = "";
      const { applied } = await retire({}, { widget: removeWidget }, (companion) => {
        target = path.join(companion, "openspec", "acme-shared.md");
        fs.writeFileSync(target, widget);
        const dir = path.join(companion, "openspec", "specs", "widget");
        fs.mkdirSync(dir, { recursive: true });
        fs.symlinkSync(target, path.join(dir, "spec.md"));
      });

      expect(applied.ok).toBe(false);
      expect(fs.readFileSync(target, "utf8")).toBe(widget);
    },
    TIMEOUT,
  );

  test(
    "leaves the frontmatter of a spec the change only modifies",
    async () => {
      const gadget = canonicalSpec("gadget", "Gadget renders");
      const { applied, spec } = await retire(
        { widget: canonicalSpec("widget", "Widget renders"), gadget },
        {
          widget: removeWidget,
          gadget:
            "## MODIFIED Requirements\n\n### Requirement: Gadget renders\nThe gadget SHALL render brightly.\n**Area:** `packages/web`\n\n#### Scenario: Works\n- **WHEN** used\n- **THEN** it works\n",
        },
      );

      expect(applied).toMatchObject({ ok: true });
      expect(spec("gadget")).toStartWith(gadget.slice(0, gadget.indexOf("# gadget")));
      expect(spec("gadget")).toContain("The gadget SHALL render brightly.");
    },
    TIMEOUT,
  );
});
