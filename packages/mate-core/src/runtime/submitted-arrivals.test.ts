import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { describe, expect, test } from "bun:test";

import { contentDigest, folderHasDigest } from "./submitted-arrivals";

describe("contentDigest", () => {
  test("counts a text file the same with CRLF and LF line endings", () => {
    const lf = contentDigest([["tasks.md", Buffer.from("- [ ] 1.1 Größe\n")]]);
    expect(contentDigest([["tasks.md", Buffer.from("- [ ] 1.1 Größe\r\n")]])).toBe(lf);
    expect(contentDigest([["tasks.md", "- [ ] 1.1 Größe\r\n"]])).toBe(lf);
  });

  test("tells binary files apart by every byte, as Git does", () => {
    const binary = (text: string) => contentDigest([["acme.png", Buffer.from(text)]]);
    expect(binary("\0a\r\n")).not.toBe(binary("\0a\n"));
  });
});

describe("folderHasDigest", () => {
  async function folder(content: string): Promise<string> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "acme-digest-"));
    await fs.writeFile(path.join(dir, "proposal.md"), content);
    return dir;
  }

  function recordedBeforeLineEndingsCounted(file: string, content: string): string {
    return createHash("sha256")
      .update(file)
      .update("\0")
      .update(content)
      .update("\0")
      .digest("hex");
  }

  test("a folder recorded before CRLF and LF counted the same still matches its record", async () => {
    const dir = await folder("# Acme\r\n");
    try {
      const recorded = recordedBeforeLineEndingsCounted("proposal.md", "# Acme\r\n");
      expect(recorded).not.toBe(contentDigest([["proposal.md", "# Acme\r\n"]]));
      expect(await folderHasDigest(dir, ["proposal.md"], recorded)).toBe(true);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  test("a folder an earlier Mate recorded checked out with CRLF matches its record with LF", async () => {
    const dir = await folder("# Acme\n");
    try {
      const recorded = recordedBeforeLineEndingsCounted("proposal.md", "# Acme\r\n");
      expect(await folderHasDigest(dir, ["proposal.md"], recorded)).toBe(true);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  test("an edited folder matches neither form of its record", async () => {
    const dir = await folder("# Acme, edited\r\n");
    try {
      const recorded = recordedBeforeLineEndingsCounted("proposal.md", "# Acme\r\n");
      expect(await folderHasDigest(dir, ["proposal.md"], recorded)).toBe(false);
      expect(
        await folderHasDigest(dir, ["proposal.md"], contentDigest([["proposal.md", "# Acme\n"]])),
      ).toBe(false);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
