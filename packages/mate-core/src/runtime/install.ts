import fs from "node:fs";
import path from "node:path";

export function mateInstallPath(): string {
  return path.resolve(import.meta.dirname, "..", "..");
}

export function mateVersion(): string {
  try {
    const parsed: unknown = JSON.parse(
      fs.readFileSync(path.join(mateInstallPath(), "package.json"), "utf8"),
    );
    if (parsed && typeof parsed === "object") {
      const value = (parsed as { version?: unknown }).version;
      if (typeof value === "string" && value) return value;
    }
  } catch {}
  return "unknown";
}
