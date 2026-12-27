/**
 * Core runtime `@uniqbit/mate-mcp` builds its server on: secret checks, Git and
 * registry reads, the path lock, and Studio's bearer-token helpers.
 *
 * Not a stable API. mate-mcp pins mate-core exactly and is released with it.
 */
export { readCompanionRegistry } from "./lib/orchestrator/companion-registry-read";
export { linkedCheckoutsOf } from "./lib/orchestrator/umbrella-checkouts";
export {
  LITERAL_PATHSPECS,
  describeGitFailure,
  gitEnvironment,
  isAuthenticationFailure,
  isTransientRemoteFailure,
  withGitConfig,
  withoutAskPass,
} from "./runtime/companion-git";
export type { GitResult } from "./runtime/companion-git";
export { withPathLock } from "./runtime/companion-lock";
export { repositoryPath } from "./runtime/forge-remote";
export { isDirectory, readGitLayout, realPath } from "./runtime/git-layout";
export { companionFrameworkConfigPath, resolveSecretPolicy } from "./runtime/policy";
export { mateHome } from "./runtime/runtime-directory";
export { isSecretFile } from "./runtime/secret-patterns";
export type { SecretPolicy } from "./runtime/secret-patterns";
export { describeSecretFindings, scanContent } from "./runtime/secret-scan";
export { ignoreProgramsInCurrentFolder } from "./runtime/windows-programs";
export {
  MIN_TOKEN_LENGTH,
  isLoopbackHostname,
  normalizeAuthority,
  normalizeOrigin,
  readBearer,
  tokensEqual,
} from "./cli/commands/studio/access";
