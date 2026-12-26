import { locateOpenSpec } from "../src/lib/openspec-cli";

export function findRealOpenSpec(): string | undefined {
  const location = locateOpenSpec();
  return "bin" in location ? location.bin : undefined;
}
