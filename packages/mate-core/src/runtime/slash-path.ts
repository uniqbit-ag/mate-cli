import path from "node:path";

export function slashPath(file: string): string {
  return file.split(path.sep).join("/");
}
