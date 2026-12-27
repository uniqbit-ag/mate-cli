import path from "node:path";

export function slashPath(file: string, separator: string = path.sep): string {
  return file.split(separator).join("/");
}
