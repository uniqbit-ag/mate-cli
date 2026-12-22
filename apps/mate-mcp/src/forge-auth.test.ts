import { expect, test } from "bun:test";

import type { McpConfig, McpForgeConfig } from "./config";
import { forgeGitEnv, referencedForges } from "./forge-auth";

const TOKEN = "acme-fake-token-0001";

const github: McpForgeConfig = {
  id: "acme-github",
  kind: "github",
  url: "https://github.com",
  tokenEnv: "ACME_GITHUB_TOKEN",
  refreshMinutes: 15,
};
const gitlab: McpForgeConfig = {
  id: "acme-gitlab",
  kind: "gitlab",
  url: "https://acme.example/gitlab",
  tokenEnv: "ACME_GITLAB_TOKEN",
  caFile: "/etc/ssl/acme-ca.pem",
  refreshMinutes: 15,
};

function config(overrides: Partial<McpConfig> = {}): McpConfig {
  return {
    version: 1,
    server: { transport: "stdio" },
    forges: [github, gitlab],
    companions: [{ id: "acme-companion", path: "/acme/companion" }],
    working: [{ repository: "acme/app", forge: "acme-gitlab" }],
    ...overrides,
  };
}

function gitConfigOf(env: Record<string, string | undefined>): Record<string, string> {
  const entries: Record<string, string> = {};
  for (let index = 0; index < Number(env.GIT_CONFIG_COUNT); index++) {
    entries[env[`GIT_CONFIG_KEY_${index}`]!] = env[`GIT_CONFIG_VALUE_${index}`]!;
  }
  return entries;
}

function basicUser(header: string): string {
  const encoded = header.replace(/^Authorization: Basic /, "");
  return Buffer.from(encoded, "base64").toString("utf8");
}

test("a GitHub token is sent as x-access-token, scoped to the forge url", () => {
  const entries = gitConfigOf(forgeGitEnv(github, TOKEN, {}));
  expect(basicUser(entries["http.https://github.com/.extraHeader"]!)).toBe(
    `x-access-token:${TOKEN}`,
  );
  expect(entries["credential.helper"]).toBe("");
  expect(entries["http.followRedirects"]).toBe("false");
  expect(Object.keys(entries).filter((key) => key.includes("extraHeader"))).toEqual([
    "http.https://github.com/.extraHeader",
  ]);
});

test("a GitLab token is sent as oauth2, scoped to the sub-path, with its CA file", () => {
  const entries = gitConfigOf(forgeGitEnv(gitlab, TOKEN, {}));
  expect(basicUser(entries["http.https://acme.example/gitlab/.extraHeader"]!)).toBe(
    `oauth2:${TOKEN}`,
  );
  expect(entries["http.https://acme.example/gitlab/.sslCAInfo"]).toBe("/etc/ssl/acme-ca.pem");
});

test("Git never prompts, traces nothing and keeps no inherited override", () => {
  const env = forgeGitEnv(github, TOKEN, {
    GIT_ASKPASS: "/acme/askpass",
    SSH_ASKPASS: "/acme/ssh-askpass",
    GIT_TRACE_CURL: "1",
    GIT_CURL_VERBOSE: "1",
    GIT_DIR: "/acme/.git",
    PATH: "/usr/bin",
  });
  expect(env.GIT_TERMINAL_PROMPT).toBe("0");
  expect(env.GIT_ASKPASS).toBeUndefined();
  expect(env.SSH_ASKPASS).toBeUndefined();
  expect(env.GIT_TRACE_CURL).toBeUndefined();
  expect(env.GIT_CURL_VERBOSE).toBeUndefined();
  expect(env.GIT_DIR).toBeUndefined();
  expect(env.PATH).toBe("/usr/bin");
  expect(gitConfigOf(env)["core.askPass"]).toBe("");
});

test("the user's Git config is left out and a stalled transfer aborts", () => {
  const env = forgeGitEnv(github, TOKEN, { GIT_CONFIG_GLOBAL: "/acme/.gitconfig" });
  expect(env.GIT_CONFIG_GLOBAL).toBe("/dev/null");
  expect(env.GIT_CONFIG_NOSYSTEM).toBe("1");
  const entries = gitConfigOf(env);
  expect(entries["http.lowSpeedLimit"]).toBe("1");
  expect(entries["http.lowSpeedTime"]).toBe("60");
});

test("a clone deeper than Windows' 260-character path limit is allowed", () => {
  expect(gitConfigOf(forgeGitEnv(github, TOKEN, {}))["core.longpaths"]).toBe("true");
});

test("inherited Git config and TLS overrides do not reach the forge's Git calls", () => {
  const env = forgeGitEnv(github, TOKEN, {
    GIT_CONFIG_PARAMETERS: "'url.https://acme.invalid/.insteadOf'='https://github.com/'",
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "url.https://acme.invalid/.insteadOf",
    GIT_CONFIG_VALUE_0: "https://github.com/",
    GIT_SSL_NO_VERIFY: "1",
  });
  expect(env.GIT_CONFIG_PARAMETERS).toBeUndefined();
  expect(env.GIT_SSL_NO_VERIFY).toBeUndefined();
  const entries = gitConfigOf(env);
  expect(entries["url.https://acme.invalid/.insteadOf"]).toBeUndefined();
  expect(Object.values(entries)).not.toContain("https://github.com/");
});

test("the token appears in no variable but the scoped header's value", () => {
  const env = forgeGitEnv(github, TOKEN, {});
  const plain = Object.entries(env).filter(([, value]) => value?.includes(TOKEN));
  expect(plain).toEqual([]);
});

test("only forges a source names are referenced", () => {
  expect(referencedForges(config()).map((forge) => forge.id)).toEqual(["acme-gitlab"]);
  expect(referencedForges(config({ working: [] }))).toEqual([]);
  const fromForge = config({
    companions: [{ id: "acme-companion", forge: "acme-github", repository: "acme/companion" }],
    working: [],
  });
  expect(referencedForges(fromForge).map((forge) => forge.id)).toEqual(["acme-github"]);
});
