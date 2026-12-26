/**
 * The Node.js version an `engines.node` range may be enforced against, or null
 * under Bun: its `process.versions.node` is a compatibility claim rather than an
 * installed Node release, and Bun ignores `engines` when loading a package.
 */
export function enforceableNodeVersion(
  versions: NodeJS.ProcessVersions = process.versions,
): string | null {
  return versions.bun === undefined ? versions.node : null;
}
