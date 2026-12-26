import { workerOverride } from "../../test/worker-limit";

const [script, list, ...passthrough] = process.argv.slice(2);
const packages = list?.split(",").filter(Boolean) ?? [];
if (!script || packages.length === 0) {
  console.error(
    "usage: bun scripts/test/run-packages.ts <script> <package>[,<package>...] [args...]",
  );
  process.exit(2);
}

const run = (names: string[]) =>
  Bun.spawn(
    ["bun", "run", ...names.flatMap((name) => ["--filter", name]), script, ...passthrough],
    { stdio: ["inherit", "inherit", "inherit"] },
  ).exited;

async function runOneAfterAnotherWithinWorkerCap(names: string[]): Promise<number> {
  let exitCode = 0;
  for (const name of names) exitCode = (await run([name])) || exitCode;
  return exitCode;
}

process.exit(
  workerOverride() !== undefined
    ? await runOneAfterAnotherWithinWorkerCap(packages)
    : await run(packages),
);
