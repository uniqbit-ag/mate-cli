/** @test-requires sockets */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import type { StudioServiceHost } from "../../../tools/setup/service";
import { MERMAID_RUNTIME_URL } from "../report/renderer";
import { createReportStore } from "./reports";
import { companionDigest } from "./selection";
import { startStudioServer } from "./server";

const ACME = "/companions/acme";
const BETA = "/companions/beta";
const TOKEN = "k".repeat(43);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let root: string;
beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "mate-reports-server-"));
});
afterEach(() => rm(root, { recursive: true, force: true }));

function harness() {
  let mounted!: (host: StudioServiceHost) => void;
  const host = new Promise<StudioServiceHost>((resolve) => (mounted = resolve));
  const server = startStudioServer(
    {
      collectStudioInventory: async () => ({
        companions: [
          { path: ACME, health: "ready", pairings: [] },
          { path: BETA, health: "ready", pairings: [] },
        ],
      }),
      reports: createReportStore({ root }),
      services: [
        {
          apiVersion: 1,
          id: "acme",
          label: "Acme",
          studio: (given) => {
            mounted(given);
            return null;
          },
        },
      ],
    },
    { invocation: "serve", token: TOKEN },
  );
  const origin = `http://localhost:${server.port}`;
  const cookie = `mate_studio_${server.port}=${TOKEN}`;
  const publish = async (report = { title: "T", html: "<p>hi</p>" }) =>
    (await host).reports.publish(ACME, report);
  return { server, origin, cookie, publish };
}

const listUrl = (origin: string) => `${origin}/api/reports?companion=${companionDigest(ACME)}`;

describe("hosted report publishing", () => {
  test("a service's report is listed for its companion without a path", async () => {
    const h = harness();
    try {
      const { id } = await h.publish();
      const listed = await fetch(listUrl(h.origin), { headers: { cookie: h.cookie } });
      const list = (await listed.json()) as { reports: { id: string; title: string }[] };
      expect(list.reports.map((r) => r.id)).toEqual([id]);
      expect(JSON.stringify(list)).not.toContain(root);
    } finally {
      await h.server.stop();
    }
  });

  test("a report without title or html, or above 10 MiB, is refused and stored nowhere", async () => {
    const h = harness();
    try {
      const invalid = [{ html: "x" }, { title: "T" }, { title: "T", html: "" }] as unknown as {
        title: string;
        html: string;
      }[];
      for (const report of invalid) {
        await expect(h.publish(report)).rejects.toThrow("needs a string title and html");
      }
      const limit = 10 * 1024 * 1024;
      const tooLarge = "ä".repeat(limit / 2) + "x";
      await expect(h.publish({ title: "T", html: tooLarge })).rejects.toThrow("size limit");
      const { id } = await h.publish({ title: "🚀".repeat(300), html: "x".repeat(limit) });
      const listed = await fetch(listUrl(h.origin), { headers: { cookie: h.cookie } });
      expect(((await listed.json()) as { reports: unknown[] }).reports).toEqual([
        expect.objectContaining({ id, title: "🚀".repeat(200) }),
      ]);
    } finally {
      await h.server.stop();
    }
  });

  test("a posted report is refused and stored nowhere, whatever credential it carries", async () => {
    const h = harness();
    try {
      const body = JSON.stringify({ title: "T", html: "x" });
      const authorization = `Bearer ${TOKEN}`;
      const own = { cookie: h.cookie, origin: h.origin };
      for (const headers of [{ authorization }, own, { ...own, authorization }]) {
        const response = await fetch(`${h.origin}/api/reports`, { method: "POST", headers, body });
        expect(response.status).toBe(405);
      }
      const listed = await fetch(listUrl(h.origin), { headers: { cookie: h.cookie } });
      expect(((await listed.json()) as { reports: unknown[] }).reports).toEqual([]);
    } finally {
      await h.server.stop();
    }
  });
});

describe("hosted report serving", () => {
  test("serves stored HTML unchanged under the sandbox headers", async () => {
    const h = harness();
    try {
      const html = `<p>/Users/acme/repo/src</p><script>1</script>`;
      const { id } = await h.publish({ title: "T", html });

      const response = await fetch(`${h.origin}/studio/reports/${id}`, {
        headers: { cookie: h.cookie },
      });
      expect(response.status).toBe(200);
      expect(await response.text()).toBe(html);
      const csp = response.headers.get("content-security-policy")!;
      for (const part of [
        "sandbox allow-scripts allow-modals",
        "default-src 'none'",
        "img-src data:",
        "font-src data:",
      ]) {
        expect(csp).toContain(part);
      }
      const directives = csp.split("; ");
      expect(directives).toContain(`script-src 'unsafe-inline' ${MERMAID_RUNTIME_URL}`);
      expect(directives).toContain("connect-src 'none'");
      expect(csp).not.toContain("allow-same-origin");
      expect(response.headers.get("x-content-type-options")).toBe("nosniff");
      expect(response.headers.get("referrer-policy")).toBe("no-referrer");
      expect(id).toHaveLength(32);
    } finally {
      await h.server.stop();
    }
  });

  test("answers 404 without detail for unknown ids and refuses tokenless reads", async () => {
    const h = harness();
    try {
      const { id } = await h.publish();
      const missing = await fetch(`${h.origin}/studio/reports/${"0".repeat(32)}`, {
        headers: { cookie: h.cookie },
      });
      expect(missing.status).toBe(404);
      expect(await missing.text()).toBe("not found");
      expect(
        (await fetch(`${h.origin}/studio/reports/..%2Findex`, { headers: { cookie: h.cookie } }))
          .status,
      ).toBe(404);

      const tokenless = await fetch(`${h.origin}/studio/reports/${id}`);
      expect(tokenless.status).toBe(401);
      expect(await tokenless.text()).not.toContain("<p>");
      expect((await fetch(listUrl(h.origin))).status).toBe(401);
    } finally {
      await h.server.stop();
    }
  });
});

describe("report-published events", () => {
  const read = async (reader: ReadableStreamDefaultReader<Uint8Array>, wanted: string) => {
    let text = "";
    const deadline = Date.now() + 1500;
    while (!text.includes(wanted) && Date.now() < deadline) {
      const result = await Promise.race([reader.read(), sleep(200).then(() => null)]);
      if (result === null) continue;
      if (result.done) break;
      text += new TextDecoder().decode(result.value);
    }
    return text;
  };

  test("a service's report reaches the pages of that companion only, typed and without paths", async () => {
    const h = harness();
    try {
      const open = async (companion: string) =>
        (
          await fetch(`${h.origin}/api/events?companion=${companionDigest(companion)}`, {
            headers: { cookie: h.cookie },
          })
        ).body!.getReader();
      const acme = await open(ACME);
      const beta = await open(BETA);
      await sleep(50);
      await h.publish({ title: "Quarterly", html: "x" });

      const received = await read(acme, '"type":"reports"');
      const event = JSON.parse(
        received
          .split("\n")
          .find((l) => l.includes('"type":"reports"'))!
          .slice(5),
      );
      expect(event).toMatchObject({ type: "reports", title: "Quarterly" });
      expect(Object.keys(event).toSorted()).toEqual(["id", "title", "type"]);
      expect(received).not.toContain(ACME);

      expect(await read(beta, '"type":"reports"')).not.toContain('"type":"reports"');
      await acme.cancel();
      await beta.cancel();
    } finally {
      await h.server.stop();
    }
  });
});
