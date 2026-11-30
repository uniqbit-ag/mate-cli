export const CREDENTIAL_KINDS = ["subscription", "api-key"] as const;
export type CredentialKind = (typeof CREDENTIAL_KINDS)[number];

export const CREDENTIAL_KIND_LABELS: Record<CredentialKind, string> = {
  subscription: "Claude subscription token",
  "api-key": "Anthropic API key",
};
