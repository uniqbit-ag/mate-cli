import fs from "node:fs/promises";
import path from "node:path";

import { parse } from "yaml";

import { FRAMEWORK_NAME } from "../../framework";
import { fileExists } from "../fs-utils";
import { GlobalConfigStore } from "./global-config-store";
import { CompanionResolver, type CompanionMatch } from "./repository-link";
import { frameworkConfigPath } from "../../runtime/framework";

export type SetupPreflightResult =
  | { kind: "existing-companion" }
  | { kind: "unrecognized" }
  | {
      kind: "linked-working-repo";
      match: CompanionMatch;
      ambiguousMatches: CompanionMatch[];
    };

const STRONG_FILE_MARKERS = [
  "Cargo.toml",
  "go.mod",
  "pyproject.toml",
  "setup.py",
  "Gemfile",
  "pom.xml",
  "build.gradle",
  "build.gradle.kts",
  "CMakeLists.txt",
  "Cargo.lock",
  "go.sum",
  "poetry.lock",
  "uv.lock",
  "turbo.json",
  "nx.json",
  "lerna.json",
  "pnpm-workspace.yaml",
  "rush.json",
];

const WEAK_FILE_MARKERS = [
  ".git",
  "package.json",
  "Makefile",
  "package-lock.json",
  "yarn.lock",
  "bun.lock",
  "pnpm-lock.yaml",
];

const FRAMEWORK_PACKAGES = new Set([
  "react",
  "vue",
  "@angular/core",
  "svelte",
  "solid-js",
  "preact",
  "next",
  "nuxt",
  "gatsby",
  "@remix-run/react",
  "@remix-run/node",
  "astro",
  "@builder.io/qwik",
  "express",
  "fastify",
  "koa",
  "@hapi/hapi",
  "@nestjs/core",
  "hono",
  "elysia",
  "react-native",
  "expo",
  "electron",
]);

async function hasFrameworkDeps(cwd: string): Promise<boolean> {
  const pkgPath = path.join(cwd, "package.json");
  try {
    const raw = await fs.readFile(pkgPath, "utf8");
    const pkg = JSON.parse(raw) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    const allDeps = Object.keys({ ...pkg.dependencies, ...pkg.devDependencies });
    return allDeps.some((dep) => FRAMEWORK_PACKAGES.has(dep));
  } catch {
    return false;
  }
}

export async function looksLikeWorkingRepo(cwd: string): Promise<boolean> {
  const resolvedCwd = path.resolve(cwd);

  for (const marker of STRONG_FILE_MARKERS) {
    if (await fileExists(path.join(resolvedCwd, marker))) {
      return true;
    }
  }

  if (await hasFrameworkDeps(resolvedCwd)) {
    return true;
  }

  let weakCount = 0;
  for (const marker of WEAK_FILE_MARKERS) {
    if (await fileExists(path.join(resolvedCwd, marker))) {
      weakCount++;
      if (weakCount >= 2) return true;
    }
  }

  return false;
}

async function hasLocalCompanionConfig(cwd: string): Promise<boolean> {
  const resolvedCwd = path.resolve(cwd);
  return fileExists(frameworkConfigPath(resolvedCwd));
}

async function hasWorkingRepoConfig(cwd: string): Promise<boolean> {
  try {
    const raw = await fs.readFile(frameworkConfigPath(path.resolve(cwd)), "utf8");
    const config = parse(raw) as { type?: unknown } | null;
    return config?.type === "working";
  } catch {
    return false;
  }
}

async function isRegisteredCompanionNotWorkingRepo(
  resolvedCwd: string,
  globalConfigStore: GlobalConfigStore,
): Promise<boolean> {
  const companions = await globalConfigStore.list();
  const isRegistered = companions.some((c) => path.resolve(c) === resolvedCwd);
  return isRegistered && !(await hasWorkingRepoConfig(resolvedCwd));
}

export async function inspectSetupPreflight(
  cwd: string,
  globalConfigStore = new GlobalConfigStore(),
  options: { write?: boolean } = {},
): Promise<SetupPreflightResult> {
  if (await isRegisteredCompanionNotWorkingRepo(path.resolve(cwd), globalConfigStore)) {
    return { kind: "existing-companion" };
  }

  const resolution = await new CompanionResolver(globalConfigStore).resolveWithDiagnostics(
    cwd,
    options,
  );
  if (resolution.match) {
    return {
      kind: "linked-working-repo",
      match: resolution.match,
      ambiguousMatches: resolution.ambiguousMatches,
    };
  }

  if (await hasLocalCompanionConfig(cwd)) {
    return { kind: "existing-companion" };
  }

  return { kind: "unrecognized" };
}

export function formatSetupGuardrailError(cwd: string, match: CompanionMatch): string {
  return [
    `\`${FRAMEWORK_NAME} setup\` cannot run here: ${path.resolve(cwd)} is inside linked working repo \`${match.repositoryId}\`.`,
    `Run \`${FRAMEWORK_NAME} setup\` from the companion repo instead: ${match.companionPath}`,
  ].join("\n");
}
