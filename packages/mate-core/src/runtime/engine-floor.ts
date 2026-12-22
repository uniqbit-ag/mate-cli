declare const brand: unique symbol;

/** The first Mate release that has a feature, as `engines.mate` requires it. */
export type EngineFloor = string & { readonly [brand]: true };

/**
 * Declares `version` as an {@link EngineFloor}. Pass a string literal:
 * `apps/mate-cli/scripts/check-engine-floors.ts` compares it with the release tags.
 */
export const engineFloor = (version: string): EngineFloor => version as EngineFloor;
