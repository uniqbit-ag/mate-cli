import fs from "node:fs/promises";
import path from "node:path";

import { parse, stringify } from "yaml";
import { readFileIfExists } from "../../runtime/read-file-if-exists";
import { writeAtomic } from "../../runtime/write-atomic";

export abstract class YamlFileStore<T> {
  constructor(readonly configPath: string) {
    this.configPath = path.resolve(configPath);
  }

  protected abstract onMissing(): Promise<T>;

  async load(): Promise<T> {
    const raw = await readFileIfExists(this.configPath, "utf8");
    return raw === null ? this.onMissing() : (parse(raw) as T);
  }

  async save(data: T): Promise<void> {
    await fs.mkdir(path.dirname(this.configPath), { recursive: true });
    await writeAtomic(this.configPath, stringify(data));
  }
}
