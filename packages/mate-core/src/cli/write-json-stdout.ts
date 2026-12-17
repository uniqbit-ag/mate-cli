/**
 * Writes one JSON document to stdout and resolves once it is delivered. Bun cuts off a pending
 * `process.stdout.write` to a pipe at 64 KB when the process exits, so this waits for the write;
 * `print.info` delivers a whole document too.
 */
export function writeJsonStdout(data: unknown, options: { space?: number } = {}): Promise<void> {
  return new Promise((resolve, reject) => {
    process.stdout.write(`${JSON.stringify(data, null, options.space ?? 2)}\n`, (error) =>
      error ? reject(error) : resolve(),
    );
  });
}
