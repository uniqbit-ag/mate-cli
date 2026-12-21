export function registryConfigHint(packageName: string): string {
  const scope = packageName.startsWith("@") ? packageName.split("/")[0] : undefined;
  return scope
    ? `If "${scope}" lives in a private registry, configure it once with:\n  npm config set "${scope}:registry" "<registry-url>" --global\n  npm config set "//<registry-host>/:_authToken" "<token>" --global`
    : `If this package lives in a private registry, configure it once via \`npm config set\` (see the npm docs for scoped registries).`;
}
