# mate-cli

Run tests with `bun run test`, never plain `bun test`. For one file, run it in the file's package with the path after `--`: in `packages/mate-core`, `bun run test -- src/lib/update-checker.test.ts`. `test/run-isolated.ts` starts Bun with a temporary HOME, and the test preload refuses any other run.
