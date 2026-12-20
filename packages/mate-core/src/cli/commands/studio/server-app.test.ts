import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { appendEvent, frictionLogDir } from "../../../runtime/friction-log";
import { frictionStateFile, readFrictionStates } from "../../../runtime/friction-state";
import { readFrictionSwitch } from "../../../runtime/friction-switch";
import { createStudioAccess, type StudioAccess } from "./access";
import { STUDIO_RESTART_BUILD_CHANGED, STUDIO_RESTART_HEADER } from "./connection";
import { createStudioFetch } from "./server";
import type { StudioRequestContext } from "./services";
import type { StudioApp } from "./studio-app";
import { companionDigest } from "./selection";

let root: string;
let calls: { path: string; context: StudioRequestContext }[];

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "mate-studio-app-"));
  fs.mkdirSync(path.join(root, "assets"), { recursive: true });
  fs.writeFileSync(path.join(root, "assets", "index-Ab12.js"), "console.log(1)");
  fs.writeFileSync(path.join(root, "secret.txt"), "no");
  calls = [];
});

afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

const app = (): StudioApp => ({
  clientDir: root,
  fetch: async (request, { context }) => {
    calls.push({ path: new URL(request.url).pathname, context });
    return new Response("from the app", { status: 200 });
  },
});

function handlerFor(withApp: StudioApp | null, access?: StudioAccess) {
  return createStudioFetch(
    {
      collectStudioInventory: async () => ({
        companions: [{ path: "/companions/acme", health: "ready", pairings: [] }],
      }),
    },
    { app: withApp, ...(access ? { access } : {}) },
  );
}

const get = (route: string) => new Request(`http://localhost${route}`);

describe("Studio's application behind the server", () => {
  test("usage is lazy, read-only and restricted to a registered digest", async () => {
    let collections = 0;
    const handler = createStudioFetch(
      {
        collectStudioInventory: async () => ({
          companions: [{ path: "/companions/acme", health: "ready", pairings: [] }],
        }),
        usage: {
          read: async () => {
            collections++;
            return {
              snapshot: null,
              error: { code: "COLLECTION_FAILED", message: "Synthetic fixture" },
            };
          },
        },
      },
      { app: app() },
    );
    await handler(get("/"));
    expect(collections).toBe(0);
    expect(handler.services.writable).toBe(false);
    await expect(handler.services.usage("/arbitrary/path", { days: 7 })).rejects.toThrow();
    expect(collections).toBe(0);
    expect(
      (await handler.services.usage(companionDigest("/companions/acme"), { days: 7 })).error?.code,
    ).toBe("COLLECTION_FAILED");
    expect(collections).toBe(1);
    await handler.close();
  });
  test("serves the application's hashed assets for a year", async () => {
    const response = await handlerFor(app())(get("/assets/index-Ab12.js"));
    expect(response?.status).toBe(200);
    expect(await response?.text()).toBe("console.log(1)");
    expect(response?.headers.get("cache-control")).toContain("immutable");
    expect(response?.headers.get("content-type")).toContain("javascript");
  });

  test("answers a missing asset itself with 404", async () => {
    const response = await handlerFor(app())(get("/assets/gone-Cd34.js"));
    expect(response?.status).toBe(404);
    expect(calls).toEqual([]);
  });

  test("asks for a restart, without the application, once the build changed", async () => {
    let current = true;
    const handler = handlerFor({ ...app(), isCurrent: async () => current });
    expect((await handler(get("/factory")))?.status).toBe(200);
    const pingBefore = await handler(get("/api/ping"));
    expect(pingBefore?.status).toBe(204);
    expect(pingBefore?.headers.get(STUDIO_RESTART_HEADER)).toBeNull();
    current = false;
    const page = await handler(
      new Request("http://localhost/factory", { headers: { accept: "text/html" } }),
    );
    expect(page?.status).toBe(503);
    expect(page?.headers.get("content-type")).toContain("text/html");
    expect(page?.headers.get(STUDIO_RESTART_HEADER)).toBe(STUDIO_RESTART_BUILD_CHANGED);
    expect(await page?.text()).toContain("Stop this Studio and start it again.");
    const call = await handler(get("/_serverFn/abc?payload=x"));
    expect(call?.status).toBe(503);
    expect(call?.headers.get("x-tss-raw")).toBe("thrown");
    expect(call?.headers.get(STUDIO_RESTART_HEADER)).toBe(STUDIO_RESTART_BUILD_CHANGED);
    expect(((await call?.json()) as { reason: string }).reason).toContain("Stop this Studio");
    const ping = await handler(get("/api/ping"));
    expect(ping?.status).toBe(204);
    expect(ping?.headers.get(STUDIO_RESTART_HEADER)).toBe(STUDIO_RESTART_BUILD_CHANGED);
    expect(calls.map((entry) => entry.path)).toEqual(["/factory"]);
  });

  test("marks the ping once the build changed, before any application request", async () => {
    const handler = handlerFor({ ...app(), isCurrent: async () => false });
    const ping = await handler(get("/api/ping"));
    expect(ping?.status).toBe(204);
    expect(ping?.headers.get(STUDIO_RESTART_HEADER)).toBe(STUDIO_RESTART_BUILD_CHANGED);
  });

  test("never maps an asset path outside the build's assets", async () => {
    for (const route of ["/assets/../secret.txt", "/assets/%2e%2e/secret.txt", "/assets/a/b.js"]) {
      const response = await handlerFor(app())(get(route));
      expect(await response?.text()).not.toBe("no");
    }
  });

  test("hands paths it does not serve to the application with the services", async () => {
    const response = await handlerFor(app())(get("/factory"));
    expect(await response?.text()).toBe("from the app");
    expect(calls.map((call) => call.path)).toEqual(["/factory"]);
    expect(typeof calls[0]!.context.studio.page).toBe("function");
  });

  test("hands the bare document address to the application", async () => {
    const response = await handlerFor(app())(get("/?companion=0123456789"));
    expect(await response?.text()).toBe("from the app");
    expect(calls.map((call) => call.path)).toEqual(["/"]);
  });

  test("names the missing build without an application, and carries no companion data", async () => {
    for (const address of ["/", "/?view=factory&companion=0123456789"]) {
      const response = await handlerFor(null)(get(address));
      const body = (await response?.text()) ?? "";
      expect(body).toContain("Studio's application build is missing.");
      expect(body).not.toContain("/companions/acme");
    }
  });

  test("answers unknown paths itself without an application", async () => {
    const response = await handlerFor(null)(get("/factory"));
    expect(response?.status).toBe(404);
  });

  test("accepts application calls only from its own page, holding the token", async () => {
    const token = "acme-token-0123456789abcdef";
    const handler = handlerFor(
      app(),
      createStudioAccess({
        invocation: "interactive",
        terminal: false,
        hostname: "localhost",
        port: () => 80,
        token,
      }),
    );
    const call = (origin: string) =>
      handler(
        new Request("http://localhost/_serverFn/abc", {
          method: "POST",
          headers: { origin, cookie: `mate_studio_80=${token}` },
        }),
      );
    expect((await call("http://evil.example"))?.status).toBe(403);
    expect((await call("http://localhost"))?.status).toBe(200);
  });

  test("answers a reading call with GET like any other read", async () => {
    const response = await handlerFor(app())(get("/_serverFn/abc?payload=x"));
    expect(response?.status).toBe(200);
    expect(calls.map((call) => call.path)).toEqual(["/_serverFn/abc"]);
  });

  test("refuses application calls when no application is installed", async () => {
    const response = await handlerFor(null)(
      new Request("http://localhost/_serverFn/abc", {
        method: "POST",
        headers: { origin: "http://localhost" },
      }),
    );
    expect(response?.status).toBe(405);
  });
});

describe("addresses core does not answer itself", () => {
  test("an old view address goes to the application, unredirected", async () => {
    const response = await handlerFor(app())(get("/?view=factory&companion=0123456789"));
    expect(response?.status).toBe(200);
    expect(calls.map((call) => call.path)).toEqual(["/"]);
  });

  test("the old vault reads go to the application", async () => {
    for (const route of [
      "/api/vault/tree?companion=0123456789",
      "/api/vault/file?companion=0123456789&path=note.md",
    ]) {
      expect(await (await handlerFor(app())(get(route)))?.text()).toBe("from the app");
    }
    expect(calls.map((call) => call.path)).toEqual(["/api/vault/tree", "/api/vault/file"]);
  });

  test("the old vault save reaches nothing that writes", async () => {
    const response = await handlerFor(app())(
      new Request("http://localhost/api/vault/save", {
        method: "POST",
        headers: { origin: "http://localhost", "content-type": "application/json" },
        body: JSON.stringify({ path: "note.md", content: "two" }),
      }),
    );
    expect(response?.status).toBe(405);
    expect(calls).toEqual([]);
  });
});

describe("the application under the serve subcommand", () => {
  const guarded = () =>
    createStudioFetch(
      {
        collectStudioInventory: async () => ({ companions: [] }),
      },
      {
        app: app(),
        writable: true,
        access: createStudioAccess({
          invocation: "serve",
          terminal: false,
          hostname: "localhost",
          port: () => 80,
          token: "acme-token-0123456789abcdef",
        }),
      },
    );

  test("refuses a tokenless call and changes nothing", async () => {
    const response = await guarded()(
      new Request("http://localhost/_serverFn/abc", {
        method: "POST",
        headers: { origin: "http://localhost" },
      }),
    );
    expect(response?.status).toBe(401);
    expect(calls).toEqual([]);
  });

  test("refuses a tokenless read of a view", async () => {
    const response = await guarded()(get("/factory"));
    expect(response?.status).toBe(401);
    expect(calls).toEqual([]);
  });
});

describe("the events stream", () => {
  test("refuses a companion that is not registered", async () => {
    const response = await handlerFor(app())(get("/api/events?companion=0123456789"));
    expect(response?.status).toBe(400);
  });
});

describe("friction", () => {
  let home: string;
  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "mate-studio-friction-"));
  });
  afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

  const files = (dir: string): string[] =>
    fs
      .readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => path.relative(home, path.join(entry.parentPath, entry.name)));

  const FINGERPRINT = "refusal:artifact:write";
  const recordEvent = () =>
    appendEvent(
      {
        kind: "refusal",
        fingerprint: FINGERPRINT,
        mateVersion: "1.0.0",
        runtime: "claude",
        sessionId: "s1",
        companion: "/companions/acme",
        repositoryPath: null,
        detail: {},
      },
      { homeDir: home },
    );

  const switching = (): StudioApp => ({
    clientDir: root,
    fetch: async (request, { context }) =>
      Response.json(
        new URL(request.url).pathname.endsWith("/mark")
          ? await context.studio.markFriction(FINGERPRINT, "dismissed", {})
          : await context.studio.setFrictionRecording(true),
      ),
  });

  const studio = (withApp: StudioApp | null, access?: StudioAccess) =>
    createStudioFetch(
      {
        collectStudioInventory: async () => ({
          companions: [{ path: "/companions/acme", health: "ready", pairings: [] }],
        }),
        homeDir: home,
      },
      { app: withApp, ...(access ? { access } : {}) },
    );

  test("refuses an unregistered digest", async () => {
    await expect(studio(null).services.friction("0".repeat(10), { days: 30 })).rejects.toThrow();
  });

  test("reading the switch creates nothing and reports the value last set", async () => {
    const { services } = studio(null);
    expect(await services.frictionRecording()).toEqual({ recording: false });
    expect(fs.readdirSync(home)).toEqual([]);
    await services.setFrictionRecording(true);
    expect(await services.frictionRecording()).toEqual({ recording: true });
    await services.setFrictionRecording(false);
    expect(await services.frictionRecording()).toEqual({ recording: false });
  });

  test("setting the switch without --writable writes only the settings file", async () => {
    const handler = studio(null);
    expect(handler.services.writable).toBe(false);
    expect(await handler.services.setFrictionRecording(true)).toEqual({ recording: true });
    expect(readFrictionSwitch(home)).toBe(true);
    expect(files(home)).toEqual([path.join(".mate", "friction", "settings.json")]);
    expect(
      (await handler.services.friction(companionDigest("/companions/acme"), { days: 30 }))
        .recording,
    ).toBe(true);
  });

  test("marking without --writable writes only the state file, by studio", async () => {
    recordEvent();
    const logDir = frictionLogDir(home);
    const log = () =>
      Object.fromEntries(
        fs
          .readdirSync(logDir)
          .map((name) => [name, fs.readFileSync(path.join(logDir, name), "utf8")]),
      );
    const before = log();
    const handler = studio(null);
    expect(handler.services.writable).toBe(false);
    expect(
      await handler.services.markFriction(FINGERPRINT, "fixed", { note: "acme fix" }),
    ).toMatchObject({ ok: true, state: { state: "fixed", by: "studio", note: "acme fix" } });
    const stateFile = path.relative(home, frictionStateFile(home));
    expect(files(home).toSorted()).toEqual(
      [
        ...Object.keys(before).map((name) => path.relative(home, path.join(logDir, name))),
        stateFile,
      ].toSorted(),
    );
    const { [path.basename(stateFile)]: _written, ...after } = log();
    expect(after).toEqual(before);
  });

  test("a refused mark is an answer and writes nothing", async () => {
    const { services } = studio(null);
    const refused = await services.markFriction("refusal:acme:unknown", "fixed", {});
    expect(refused).toMatchObject({
      ok: false,
      reason: expect.stringContaining("nothing was changed"),
    });
    expect(fs.existsSync(frictionStateFile(home))).toBe(false);
  });

  test("a server-function call sets the switch only from Studio's page with the token", async () => {
    const token = "acme-token-0123456789abcdef";
    const handler = studio(
      switching(),
      createStudioAccess({
        invocation: "interactive",
        terminal: false,
        hostname: "localhost",
        port: () => 80,
        token,
      }),
    );
    recordEvent();
    const call = (origin: string, cookie?: string, fn = "abc") =>
      handler(
        new Request(`http://localhost/_serverFn/${fn}`, {
          method: "POST",
          headers: { origin, ...(cookie ? { cookie } : {}) },
        }),
      );
    const tokened = `mate_studio_80=${token}`;

    const dismissed = () => readFrictionStates(home).fingerprints[FINGERPRINT]?.state;

    for (const fn of ["abc", "mark"]) {
      expect((await call("http://evil.example", tokened, fn))?.status).toBe(403);
      const tokenless = await call("http://localhost", undefined, fn);
      expect(tokenless?.status).toBe(401);
      expect(await tokenless?.text()).toContain("open the address Studio printed");
    }
    expect(readFrictionSwitch(home)).toBe(false);
    expect(dismissed()).toBeUndefined();
    expect((await call("http://localhost", tokened))?.status).toBe(200);
    expect(readFrictionSwitch(home)).toBe(true);
    expect((await call("http://localhost", tokened, "mark"))?.status).toBe(200);
    expect(dismissed()).toBe("dismissed");
  });
});
