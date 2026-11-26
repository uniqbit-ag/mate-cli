/**
 * Builtin plugin factories. Exported for distributions to pick from —
 * importing this module never registers anything; each factory returns a
 * fresh plugin instance, and registration happens only through the entries a
 * distribution passes to `createMate`.
 */
export { createClaudePlugin } from "./tools/setup/providers/claude";
export { createOpenCodePlugin } from "./tools/setup/providers/opencode";
export { createPiPlugin } from "./tools/setup/providers/pi";
export { createBunPlugin } from "./tools/setup/package-managers/bun";
export { createUvPlugin } from "./tools/setup/package-managers/uv";
export { createMateSkillsPlugin } from "./tools/setup/capabilities/mate-skills";
export { createOpenspecPlugin } from "./tools/setup/capabilities/openspec";
export { createReactDoctorPlugin } from "./tools/setup/capabilities/react-doctor";
export { createTokensavePlugin } from "./tools/setup/capabilities/tokensave";
export { createRtkPlugin } from "./tools/setup/capabilities/rtk";
export { createGraphifyRetirementPlugin } from "./tools/setup/retire-graphify";
export { createContextModePlugin } from "./tools/setup/capabilities/context-mode";
export { createCompanionMentionsPlugin } from "./tools/setup/capabilities/companion-mentions";
export { createGitignorePlugin } from "./tools/setup/plugins/gitignore";
