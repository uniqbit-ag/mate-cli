import { CREDENTIAL_KIND_LABELS, type CredentialStatus } from "@uniqbit/mate-core/studio";

export function setCredentialText(status: CredentialStatus): string | null {
  if (!status.kind) return null;
  const source =
    status.source === "studio"
      ? `set in Studio${status.setAt ? ` on ${new Date(status.setAt).toLocaleString()}` : ""}`
      : "supplied at startup";
  return `${CREDENTIAL_KIND_LABELS[status.kind]}, ${source}.`;
}
