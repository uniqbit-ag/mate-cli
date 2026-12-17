const CLI_ENTRY = /(?:^|[\\/])(?:cli\.ts|cli\.mjs|cli-bootstrap\.cjs)$/;

/** The script this process runs Mate from, to start Mate again; null outside the Mate CLI. */
export function mateEntrypoint(): string | null {
  const entry = process.argv[1];
  return entry && CLI_ENTRY.test(entry) ? entry : null;
}
