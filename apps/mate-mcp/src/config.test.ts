import fs from "node:fs/promises";
import path from "node:path";

import { afterEach, beforeEach, expect, test } from "bun:test";

import { createTempDir } from "../../../test/fixtures";
import { makeCompanion, writeConfig } from "../test/mcp-fixtures";
import { defaultMcpConfigPath, keyPath, loadMcpConfig } from "./config";

let root: string;
let companion: string;

beforeEach(async () => {
  root = await createTempDir("acme-mcp-config-");
  companion = await makeCompanion(path.join(root, "acme-companion"));
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

const configFile = () => path.join(root, "acme-mcp.yaml");

async function load(config: unknown) {
  return loadMcpConfig(await writeConfig(configFile(), config));
}

function errorOf(result: Awaited<ReturnType<typeof loadMcpConfig>>): string {
  if (result.ok) throw new Error("expected a refusal");
  return result.error;
}

test("the default config is ~/.mate/mcp.yaml", () => {
  expect(defaultMcpConfigPath()).toBe(path.join(process.env.HOME!, ".mate", "mcp.yaml"));
});

test("key paths put indexes in brackets", () => {
  expect(keyPath(["working", 1, "branch"])).toBe("working[1].branch");
  expect(keyPath(["plugins"])).toBe("plugins");
});

test("a missing file is refused, naming its path", async () => {
  const missing = path.join(root, "acme-missing.yaml");
  const error = errorOf(await loadMcpConfig(missing));
  expect(error).toContain(missing);
  expect(error).toContain("not found");
});

test("invalid YAML is refused, naming the path", async () => {
  const error = errorOf(await load("version: [1\ncompanions: {"));
  expect(error).toContain(configFile());
  expect(error).toContain("not valid YAML");
});

test("version 2 is refused, naming version", async () => {
  const error = errorOf(await load({ version: 2, companions: [{ id: "acme", path: companion }] }));
  expect(error).toContain("version: must be 1");
});

test("an unknown top-level key is refused, naming it", async () => {
  const error = errorOf(
    await load({ version: 1, plugins: [], companions: [{ id: "acme", path: companion }] }),
  );
  expect(error).toContain("plugins: unknown key");
});

test("an unknown entry field is refused with its key path", async () => {
  const error = errorOf(
    await load({
      version: 1,
      companions: [{ id: "acme", path: companion }],
      working: [{ repository: "acme/app" }, { repository: "acme/api", branch: "main" }],
    }),
  );
  expect(error).toContain("working[1].branch: unknown key");
});

test("a transport other than stdio or http is refused", async () => {
  const error = errorOf(
    await load({
      version: 1,
      server: { transport: "sse" },
      companions: [{ id: "acme", path: companion }],
    }),
  );
  expect(error).toContain("server.transport: must be stdio or http");
});

test("server.port under stdio is refused, naming server.port", async () => {
  const error = errorOf(
    await load({
      version: 1,
      server: { transport: "stdio", port: 7420 },
      companions: [{ id: "acme", path: companion }],
    }),
  );
  expect(error).toContain("server.port: unknown key");
});

const ciBot = { name: "ci-bot", tokenEnv: "ACME_MCP_CI", companions: ["acme-companion"] };

test("access under stdio is refused, naming access", async () => {
  const error = errorOf(
    await load({
      version: 1,
      access: { clients: [ciBot] },
      companions: [{ id: "acme-companion", path: companion }],
    }),
  );
  expect(error).toContain("access: only allowed with server.transport: http");
});

test("http without a client is refused, naming access.clients", async () => {
  for (const access of [undefined, { clients: [] }]) {
    const error = errorOf(
      await load({
        version: 1,
        server: { transport: "http" },
        ...(access ? { access } : {}),
        companions: [{ id: "acme-companion", path: companion }],
      }),
    );
    expect(error).toContain("access.clients");
  }
});

test("a scope naming an unknown companion is refused, naming the client", async () => {
  const error = errorOf(
    await load({
      version: 1,
      server: { transport: "http" },
      access: { clients: [{ ...ciBot, companions: ["nope"] }] },
      companions: [{ id: "acme-companion", path: companion }],
    }),
  );
  expect(error).toContain('access.clients[0] (ci-bot).companions[0]: unknown companion "nope"');
});

test("a scope naming an unconfigured repository is refused, naming the client", async () => {
  const error = errorOf(
    await load({
      version: 1,
      server: { transport: "http" },
      access: { clients: [{ ...ciBot, companions: [], repositories: ["acme/billing"] }] },
      companions: [{ id: "acme-companion", path: companion }],
      working: [{ repository: "acme/app" }],
    }),
  );
  expect(error).toContain(
    'access.clients[0] (ci-bot).repositories[0]: unknown repository "acme/billing"',
  );
});

test("a client with an empty scope is refused, naming it", async () => {
  const error = errorOf(
    await load({
      version: 1,
      server: { transport: "http" },
      access: { clients: [{ name: "ci-bot", tokenEnv: "ACME_MCP_CI" }] },
      companions: [{ id: "acme-companion", path: companion }],
    }),
  );
  expect(error).toContain("access.clients[0] (ci-bot): name at least one of");
});

test("a duplicate client name is refused, naming the second client", async () => {
  const error = errorOf(
    await load({
      version: 1,
      server: { transport: "http" },
      access: { clients: [ciBot, { ...ciBot, tokenEnv: "ACME_MCP_OTHER" }] },
      companions: [{ id: "acme-companion", path: companion }],
    }),
  );
  expect(error).toContain('access.clients[1] (ci-bot).name: duplicate name "ci-bot"');
});

test("a client token variable that is also a forge's is refused", async () => {
  const error = errorOf(
    await load({
      version: 1,
      server: { transport: "http" },
      access: { clients: [{ ...ciBot, tokenEnv: "ACME_GITLAB_TOKEN" }] },
      forges: [
        {
          id: "acme-gitlab",
          kind: "gitlab",
          url: "https://acme.example/gitlab",
          tokenEnv: "ACME_GITLAB_TOKEN",
        },
      ],
      companions: [{ id: "acme-companion", path: companion }],
    }),
  );
  expect(error).toContain("access.clients[0] (ci-bot).tokenEnv");
});

test("an allowed host or origin that is not one is refused, naming its key", async () => {
  const base = {
    version: 1,
    access: { clients: [ciBot] },
    companions: [{ id: "acme-companion", path: companion }],
  };
  expect(
    errorOf(await load({ ...base, server: { transport: "http", allowedHosts: ["acme/x"] } })),
  ).toContain("server.allowedHosts[0]");
  expect(
    errorOf(
      await load({
        ...base,
        server: { transport: "http", allowedOrigins: ["https://acme.example/path"] },
      }),
    ),
  ).toContain("server.allowedOrigins[0]");
  expect(errorOf(await load({ ...base, server: { transport: "http", port: "acme" } }))).toContain(
    "server.port: must be a port number",
  );
});

test("a valid http config loads with defaults, normalized hosts and origins, and scopes", async () => {
  const result = await load({
    version: 1,
    server: {
      transport: "http",
      allowedHosts: ["MCP.acme.example:80"],
      allowedOrigins: ["https://app.acme.example"],
    },
    access: {
      clients: [
        { name: "ci-bot", tokenEnv: "ACME_MCP_CI", repositories: ["ACME/App"] },
        { name: "acme-team", tokenEnv: "ACME_MCP_TEAM", companions: ["acme-companion"] },
      ],
    },
    companions: [{ id: "acme-companion", path: companion }],
    working: [{ repository: "acme/app", path: "./acme-app" }],
  });
  expect(result).toEqual({
    ok: true,
    config: {
      version: 1,
      server: {
        transport: "http",
        host: "127.0.0.1",
        port: 7420,
        allowedHosts: ["mcp.acme.example"],
        allowedOrigins: ["https://app.acme.example"],
        behindTlsProxy: false,
      },
      access: {
        clients: [
          { name: "ci-bot", tokenEnv: "ACME_MCP_CI", companions: [], repositories: ["acme/app"] },
          {
            name: "acme-team",
            tokenEnv: "ACME_MCP_TEAM",
            companions: ["acme-companion"],
            repositories: [],
          },
        ],
      },
      forges: [],
      companions: [{ id: "acme-companion", path: companion }],
      working: [{ repository: "acme/app", path: path.join(root, "acme-app") }],
    },
  });
});

test("an empty companion list is refused", async () => {
  const error = errorOf(await load({ version: 1, companions: [] }));
  expect(error).toContain("companions");
});

test("a duplicate id is refused, naming the second entry", async () => {
  const error = errorOf(
    await load({
      version: 1,
      companions: [
        { id: "acme-companion", path: companion },
        { id: "acme-companion", path: companion },
      ],
    }),
  );
  expect(error).toContain('companions[1].id: duplicate id "acme-companion"');
});

test("a path that is not a companion root is refused, naming the entry's path", async () => {
  const plain = path.join(root, "acme");
  await fs.mkdir(plain);
  const error = errorOf(await load({ version: 1, companions: [{ id: "acme", path: plain }] }));
  expect(error).toContain(`companions[0].path: ${plain} is not a Companion Repository root`);
});

test("an area that leaves the repository is refused", async () => {
  const error = errorOf(
    await load({
      version: 1,
      companions: [{ id: "acme", path: companion }],
      working: [{ repository: "acme/app", areas: ["../acme-other"] }],
    }),
  );
  expect(error).toContain("working[0].areas[0]");
});

test("a graph folder name is kept", async () => {
  const result = await load({
    version: 1,
    companions: [{ id: "acme", path: companion }],
    working: [{ repository: "acme/app", graph: "acme-app.v2_x" }],
  });
  expect(result.ok && result.config.working).toEqual([
    { repository: "acme/app", graph: "acme-app.v2_x" },
  ]);
});

test("a graph value holding / or naming .. is refused, naming its key", async () => {
  for (const graph of ["acme/app", "..", "../acme"]) {
    const error = errorOf(
      await load({
        version: 1,
        companions: [{ id: "acme", path: companion }],
        working: [{ repository: "acme/app", graph }],
      }),
    );
    expect(error).toContain("working[0].graph: must match ^[A-Za-z0-9._-]+$");
  }
});

test("a valid config loads with defaults and paths resolved against the config's folder", async () => {
  const result = await load({
    version: 1,
    companions: [{ id: "acme-companion", path: "./acme-companion" }],
    working: [
      { repository: "acme/app" },
      { repository: "acme/platform/api", path: "./acme-api", areas: ["packages/acme/"] },
    ],
  });
  expect(result).toEqual({
    ok: true,
    config: {
      version: 1,
      server: { transport: "stdio" },
      forges: [],
      companions: [{ id: "acme-companion", path: companion }],
      working: [
        { repository: "acme/app" },
        {
          repository: "acme/platform/api",
          path: path.join(root, "acme-api"),
          areas: ["packages/acme"],
        },
      ],
    },
  });
});

const acmeGitlab = {
  id: "acme-gitlab",
  kind: "gitlab",
  url: "https://acme.example/gitlab/",
  tokenEnv: "ACME_GITLAB_TOKEN",
};

test("a self-hosted forge under a sub-path loads, with its CA file resolved", async () => {
  const result = await load({
    version: 1,
    forges: [{ ...acmeGitlab, caFile: "./acme-ca.pem" }],
    companions: [{ id: "acme-companion", forge: "acme-gitlab", repository: "acme/acme-companion" }],
    working: [{ repository: "acme/app", forge: "acme-gitlab", ref: "release/1.2" }],
  });
  expect(result.ok && result.config).toMatchObject({
    forges: [
      {
        id: "acme-gitlab",
        kind: "gitlab",
        url: "https://acme.example/gitlab",
        tokenEnv: "ACME_GITLAB_TOKEN",
        caFile: path.join(root, "acme-ca.pem"),
        refreshMinutes: 15,
      },
    ],
    companions: [{ id: "acme-companion", forge: "acme-gitlab", repository: "acme/acme-companion" }],
    working: [{ repository: "acme/app", forge: "acme-gitlab", ref: "release/1.2" }],
  });
});

test("credentials in a forge url are refused without being echoed", async () => {
  const error = errorOf(
    await load({
      version: 1,
      forges: [{ ...acmeGitlab, url: "https://acme-user:acme-secret@github.com" }], // secretlint-disable-line
      companions: [{ id: "acme", path: companion }],
    }),
  );
  expect(error).toContain("forges[0].url: must not hold credentials");
  expect(error).not.toContain("acme-secret");
  expect(error).not.toContain("acme-user");
});

test("a forge url that is not https is refused", async () => {
  const error = errorOf(
    await load({
      version: 1,
      forges: [{ ...acmeGitlab, url: "http://acme.example" }],
      companions: [{ id: "acme", path: companion }],
    }),
  );
  expect(error).toContain("forges[0].url: must be an https URL");
});

test("a token variable name that is not upper case is refused", async () => {
  const error = errorOf(
    await load({
      version: 1,
      forges: [{ ...acmeGitlab, tokenEnv: "acme-token" }],
      companions: [{ id: "acme", path: companion }],
    }),
  );
  expect(error).toContain("forges[0].tokenEnv");
});

test("an unknown forge reference is refused, naming the entry", async () => {
  const error = errorOf(
    await load({
      version: 1,
      forges: [acmeGitlab],
      companions: [{ id: "acme", path: companion }],
      working: [{ repository: "acme/app", forge: "nope" }],
    }),
  );
  expect(error).toContain('working[0].forge: unknown forge "nope"');
});

test("a duplicate forge id is refused, naming the second entry", async () => {
  const error = errorOf(
    await load({
      version: 1,
      forges: [acmeGitlab, acmeGitlab],
      companions: [{ id: "acme", path: companion }],
    }),
  );
  expect(error).toContain('forges[1].id: duplicate id "acme-gitlab"');
});

test("a companion with both path and forge is refused, naming the entry", async () => {
  const error = errorOf(
    await load({
      version: 1,
      forges: [acmeGitlab],
      companions: [
        { id: "acme", path: companion, forge: "acme-gitlab", repository: "acme/acme-companion" },
      ],
    }),
  );
  expect(error).toContain("companions[0]: set either path or forge with repository, not both");
});

test("a companion with a forge but no repository is refused", async () => {
  const error = errorOf(
    await load({
      version: 1,
      forges: [acmeGitlab],
      companions: [{ id: "acme", forge: "acme-gitlab" }],
    }),
  );
  expect(error).toContain("companions[0]: forge and repository go together");
});

test("a working entry with path beside forge is refused, naming the entry", async () => {
  const error = errorOf(
    await load({
      version: 1,
      forges: [acmeGitlab],
      companions: [{ id: "acme", path: companion }],
      working: [{ repository: "acme/app", forge: "acme-gitlab", path: "./acme-app" }],
    }),
  );
  expect(error).toContain("working[0]: set either path or forge, not both");
});

test("a ref without a forge, or one Git could read as an option, is refused", async () => {
  const base = { version: 1, forges: [acmeGitlab], companions: [{ id: "acme", path: companion }] };
  expect(
    errorOf(await load({ ...base, working: [{ repository: "acme/app", ref: "main" }] })),
  ).toContain("working[0].ref: needs forge");
  expect(
    errorOf(
      await load({
        ...base,
        working: [{ repository: "acme/app", forge: "acme-gitlab", ref: "--upload-pack=acme" }],
      }),
    ),
  ).toContain("working[0].ref: must be a branch or tag name");
});

test("a repository with a .. segment is refused", async () => {
  const error = errorOf(
    await load({
      version: 1,
      forges: [acmeGitlab],
      companions: [{ id: "acme", path: companion }],
      working: [{ repository: "acme/../app", forge: "acme-gitlab" }],
    }),
  );
  expect(error).toContain("working[0].repository");
});

test("a repository with a segment ending in .git is refused", async () => {
  for (const repository of ["acme/web.git/x", "acme/app.git", "acme/App.GIT"]) {
    const error = errorOf(
      await load({
        version: 1,
        forges: [acmeGitlab],
        companions: [{ id: "acme", path: companion }],
        working: [{ repository, forge: "acme-gitlab" }],
      }),
    );
    expect(error).toContain("working[0].repository");
  }
});

test("a repository with a character forges refuse in a path is refused", async () => {
  for (const repository of ["acme/app~~companion", "acme/app#x", "acme/app?x", "acme/a%2Fb"]) {
    const error = errorOf(
      await load({
        version: 1,
        forges: [acmeGitlab],
        companions: [{ id: "acme", path: companion }],
        working: [{ repository, forge: "acme-gitlab" }],
      }),
    );
    expect(error).toContain("working[0].repository");
  }
});

test("a forge companion and a working entry of one repository load at different refs", async () => {
  const result = await load({
    version: 1,
    forges: [acmeGitlab],
    companions: [{ id: "acme", forge: "acme-gitlab", repository: "acme/app" }],
    working: [{ repository: "Acme/App", forge: "acme-gitlab", ref: "release" }],
  });
  expect(result.ok).toBe(true);
});

test("one forge repository cloned twice at the same ref loads", async () => {
  const result = await load({
    version: 1,
    forges: [acmeGitlab],
    companions: [{ id: "acme", forge: "acme-gitlab", repository: "acme/app" }],
    working: [{ repository: "acme/app", forge: "acme-gitlab" }],
  });
  expect(result.ok).toBe(true);
});

test("a forge is fetched again every refreshMinutes, 0 only at start, and a bad value is refused", async () => {
  const base = {
    version: 1,
    companions: [{ id: "acme-companion", forge: "acme-gitlab", repository: "acme/acme-companion" }],
  };
  const off = await load({ ...base, forges: [{ ...acmeGitlab, refreshMinutes: 0 }] });
  expect(off.ok && off.config.forges[0]!.refreshMinutes).toBe(0);
  const error = errorOf(await load({ ...base, forges: [{ ...acmeGitlab, refreshMinutes: -1 }] }));
  expect(error).toContain("forges[0].refreshMinutes");
});

test("a non-loopback bind is refused unless a TLS proxy is declared in front", async () => {
  const http = (server: Record<string, unknown>) =>
    load({
      version: 1,
      server: { transport: "http", ...server },
      access: {
        clients: [{ name: "ci-bot", tokenEnv: "ACME_MCP_CI", companions: ["acme-companion"] }],
      },
      companions: [{ id: "acme-companion", path: companion }],
    });

  const error = errorOf(await http({ host: "0.0.0.0" }));
  expect(error).toContain("server.host: 0.0.0.0 is not a loopback address");
  expect(error).toContain("server.behindTlsProxy: true");
  const proxied = await http({ host: "0.0.0.0", behindTlsProxy: true });
  expect(proxied.ok && proxied.config.server).toMatchObject({
    host: "0.0.0.0",
    behindTlsProxy: true,
  });
  expect((await http({ host: "::1" })).ok).toBe(true);
});
