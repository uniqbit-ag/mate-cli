import { spawnSync } from "node:child_process";

type Step = {
  name: string;
  command: string;
  env?: Record<string, string>;
  when: (files: string[]) => boolean;
};

const under =
  (...prefixes: string[]) =>
  (files: string[]) =>
    files.some((file) => prefixes.some((prefix) => file === prefix || file.startsWith(prefix)));

const repoWide = under(
  "package.json",
  "bun.lock",
  "bunfig.toml",
  "tsconfig.json",
  ".oxlintrc.json",
  ".oxfmtrc.json",
  "test/",
  ".github/workflows/ci.yml",
);
const either =
  (...checks: Array<(files: string[]) => boolean>) =>
  (files: string[]) =>
    checks.some((check) => check(files));
const always = () => true;

// Mirrors the steps and path filters of .github/workflows/ci.yml; keep both in step.
const steps: Step[] = [
  { name: "Lint", command: "bun run lint", when: always },
  { name: "Check formatting", command: "bun run format:check", when: always },
  { name: "Typecheck", command: "bun run typecheck", when: always },
  {
    name: "Check image lock drift",
    command: "bun run image-locks:check",
    when: either(repoWide, under("scripts/image-locks/", "apps/mate-container/")),
  },
  {
    name: "Test image lock tooling",
    command: "bun run test:image-locks",
    when: either(repoWide, under("scripts/image-locks/")),
  },
  {
    name: "Test mate-container",
    command: "bun run --filter @uniqbit/mate-container test",
    env: { MATE_CONTAINER_RUNTIME: "docker" },
    when: under("apps/mate-container/", ".github/workflows/ci.yml"),
  },
  {
    name: "Test mate-vscode",
    command: "bun run --filter @uniqbit/mate-vscode test",
    when: under("apps/mate-vscode/", ".github/workflows/ci.yml"),
  },
  {
    name: "Check docs",
    command: "bun run docs:check",
    when: under("apps/docs/", "packages/mate-core/src/cli/usage.ts", ".github/workflows/ci.yml"),
  },
  {
    name: "Test mate-core",
    command: "bun run --filter @uniqbit/mate-core test",
    when: either(repoWide, under("packages/mate-core/")),
  },
  {
    name: "Test mate-cli (unit)",
    command: "bun run --cwd apps/mate-cli test:unit",
    when: either(repoWide, under("apps/mate-cli/", "packages/mate-core/")),
  },
  {
    name: "Typecheck mate-studio",
    command: "bun run --cwd packages/mate-studio typecheck",
    when: either(repoWide, under("packages/mate-studio/", "packages/mate-core/")),
  },
  {
    name: "Test mate-studio",
    command: "bun run --cwd packages/mate-studio test",
    when: either(repoWide, under("packages/mate-studio/", "packages/mate-core/")),
  },
];

function git(...args: string[]): string {
  const result = spawnSync("git", args, { encoding: "utf8" });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr.trim()}`);
  return result.stdout.trim();
}

// A Git hook exports GIT_DIR; test fixtures that run git in temp folders would inherit it and write into this repository.
for (const name of git("rev-parse", "--local-env-vars").split("\n")) delete process.env[name];

const base = process.argv[2] ?? "origin/main";
const mergeBase = git("merge-base", base, "HEAD");
// The steps run on the working tree, so uncommitted and untracked files count as changed too.
const files = [
  ...git("diff", "--name-only", mergeBase).split("\n"),
  ...git("ls-files", "--others", "--exclude-standard").split("\n"),
].filter(Boolean);

if (files.length === 0) {
  console.log(`check:affected: no changes beyond ${base}, nothing to check`);
  process.exit(0);
}

const selected = steps.filter((step) => step.when(files));
console.log(
  `check:affected: ${files.length} files changed since ${base}; running ${selected.map((s) => s.name).join(", ")}`,
);

for (const step of selected) {
  console.log(`\n▶ ${step.name}: ${step.command}`);
  const result = spawnSync(step.command, {
    shell: true,
    stdio: "inherit",
    env: { ...process.env, ...step.env },
  });
  if (result.status !== 0) {
    console.error(`\ncheck:affected: "${step.name}" failed, as it would in CI.`);
    console.error("Fix it, or push without this check: LEFTHOOK_EXCLUDE=check-affected git push");
    process.exit(result.status ?? 1);
  }
}
console.log("\ncheck:affected: every affected CI step passed");
