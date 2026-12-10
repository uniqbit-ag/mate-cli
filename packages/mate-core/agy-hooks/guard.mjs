#!/usr/bin/env node
// Antigravity CLI `PreToolUse` shim: the guard lives in src/hooks/agy-guard.ts,
// loaded through Claude's ts-loader.mjs because the installed package sits
// inside node_modules, where node's native type stripping is disabled.
// The hook is placed only where mate serves the session, so a guard that cannot
// load denies the call instead of leaving the session unguarded.
try {
  await import("../claude-plugin/hooks/ts-loader.mjs");
  const { run } = await import("../src/hooks/agy-guard.ts");
  process.exitCode = await run();
} catch (error) {
  const detail = error instanceof Error ? error.message : String(error);
  process.stdout.write(
    `${JSON.stringify({ decision: "deny", reason: `mate guard could not load: ${detail}; run \`mate doctor\`` })}\n`,
  );
  process.exitCode = 0;
}
