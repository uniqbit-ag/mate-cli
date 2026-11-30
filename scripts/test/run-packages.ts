/**
 * Runs a package test script across workspace packages:
 * `bun scripts/test/run-packages.ts <script> <package>...`.
 *
 * Packages run at once by default. With TEST_WORKERS set, each package already
 * caps its own workers, so they run one after another to keep the total at that cap.
 */
import { workerOverride } from "../../test/worker-limit";

const [script, ...packages] = process.argv.slice(2);
if (!script || packages.length === 0) {
  console.error("usage: bun scripts/test/run-packages.ts <script> <package>...");
  process.exit(2);
}

const run = (names: string[]) =>
  Bun.spawn(["bun", "run", ...names.flatMap((name) => ["--filter", name]), script], {
    stdio: ["inherit", "inherit", "inherit"],
  }).exited;

let exitCode = 0;
if (workerOverride() !== undefined) {
  // Keep going after a failure so one run reports every package.
  for (const name of packages) exitCode = (await run([name])) || exitCode;
} else {
  exitCode = await run(packages);
}
process.exit(exitCode ? 1 : 0);
