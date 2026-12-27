import fs from "node:fs";

type LockEntry = [spec: string, ...rest: unknown[]];
type Overrides = { [name: string]: string | Overrides };

/** The registry versions `bun.lock` resolves, as npm `overrides` and as `name@version` integrities. */
export function readLockedVersions(lockPath: string) {
  const { packages } = Bun.JSONC.parse(fs.readFileSync(lockPath, "utf8")) as {
    packages: Record<string, LockEntry>;
  };
  const overrides: Overrides = {};
  const integrities = new Map<string, string>();
  for (const [key, entry] of Object.entries(packages)) {
    const [spec] = entry;
    const integrity = entry.at(-1);
    if (typeof integrity !== "string" || !integrity.startsWith("sha512-")) continue;
    integrities.set(spec, integrity);

    const at = spec.lastIndexOf("@");
    const names = key.match(/@[^/]+\/[^/]+|[^/]+/g)!;
    let node = overrides;
    for (const name of names) {
      const child = node[name];
      node = node[name] = typeof child === "object" ? child : {};
    }
    node["."] = spec.slice(0, at) === names.at(-1) ? spec.slice(at + 1) : `npm:${spec}`;
  }
  return { overrides, integrities };
}
