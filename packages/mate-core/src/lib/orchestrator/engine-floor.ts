import { FRAMEWORK_NAME } from "../../framework";
import type { EngineFloor } from "../../runtime/engine-floor";
import { raisedEngineRange } from "../../runtime/engine-range";
import { YamlFileStore } from "./yaml-file-store";
import { frameworkConfigPath } from "../../runtime/framework";
import { isRecord } from "../../runtime/is-record";

class RawFrameworkConfigStore extends YamlFileStore<Record<string, unknown>> {
  protected onMissing(): Promise<Record<string, unknown>> {
    return Promise.resolve({});
  }
}

function rawStore(companionPath: string): RawFrameworkConfigStore {
  return new RawFrameworkConfigStore(frameworkConfigPath(companionPath));
}

/** The declared `engines.mate`, read without validating the rest of `framework.yaml`. */
export async function readEngineRange(companionPath: string): Promise<string | undefined> {
  const raw: unknown = await rawStore(companionPath).load();
  const engines = isRecord(raw) ? raw.engines : undefined;
  const range = isRecord(engines) ? engines[FRAMEWORK_NAME] : undefined;
  return typeof range === "string" ? range : undefined;
}

/** Sets `engines.mate` to `range`. Returns true when the file was rewritten. */
export async function writeEngineFloor(companionPath: string, range: string): Promise<boolean> {
  const store = rawStore(companionPath);
  const raw = (await store.load()) ?? {};
  const engines = (raw.engines ?? {}) as Record<string, string>;
  if (engines[FRAMEWORK_NAME] === range) return false;
  await store.save({ ...raw, engines: { ...engines, [FRAMEWORK_NAME]: range } });
  return true;
}

/**
 * Raises `engines.mate` to `>=version` when it is absent or admits a lower
 * version; a floor already at or above it, or a range that does not parse,
 * is left alone. Returns true when the file was rewritten.
 */
export async function raiseEngineFloor(
  companionPath: string,
  version: EngineFloor,
): Promise<boolean> {
  const raw = (await rawStore(companionPath).load()) ?? {};
  const raised = raisedEngineRange(raw.engines, version);
  return raised === null ? false : writeEngineFloor(companionPath, raised);
}
