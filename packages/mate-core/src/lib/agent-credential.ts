import fs from "node:fs";
import path from "node:path";

import { writeAtomic } from "../runtime/write-atomic";
import { CREDENTIAL_KIND_LABELS, CREDENTIAL_KINDS, type CredentialKind } from "./credential-kinds";

export type { CredentialKind } from "./credential-kinds";

export const AGENT_CREDENTIAL_NAMES = ["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY"] as const;
export type AgentCredentialName = (typeof AGENT_CREDENTIAL_NAMES)[number];

export interface AgentCredential {
  name: AgentCredentialName;
  value: string;
}

export class AgentCredentialError extends Error {
  override name = "AgentCredentialError";
}

const KINDS: Record<CredentialKind, { name: AgentCredentialName; prefixes: readonly string[] }> = {
  subscription: { name: "CLAUDE_CODE_OAUTH_TOKEN", prefixes: ["sk-ant-oat"] },
  "api-key": { name: "ANTHROPIC_API_KEY", prefixes: ["sk-ant-api", "sk-ant-usr"] },
};

export function credentialKind(name: AgentCredentialName): CredentialKind {
  return name === "CLAUDE_CODE_OAUTH_TOKEN" ? "subscription" : "api-key";
}

export function credentialLabel(name: AgentCredentialName): string {
  return CREDENTIAL_KIND_LABELS[credentialKind(name)];
}

export interface CredentialStatus {
  kind: CredentialKind | null;
  /** `login`: no credential set or supplied; the local Claude login answers. */
  source: "studio" | "startup" | "login" | null;
  /** When it was set in Studio, as an ISO date; null otherwise. */
  setAt: string | null;
}

export function checkedCredential(kind: unknown, value: unknown): AgentCredential {
  if (typeof kind !== "string" || !CREDENTIAL_KINDS.includes(kind as CredentialKind)) {
    throw new AgentCredentialError(`kind must be one of ${CREDENTIAL_KINDS.join(", ")}`);
  }
  const expected = KINDS[kind as CredentialKind];
  const label = CREDENTIAL_KIND_LABELS[kind as CredentialKind];
  const text = typeof value === "string" ? value.trim() : "";
  if (!text) throw new AgentCredentialError(`no ${label} was given`);
  if (/\s/.test(text) || !expected.prefixes.some((prefix) => text.startsWith(prefix))) {
    throw new AgentCredentialError(
      `${label}s start with ${expected.prefixes.join(" or ")} and have no spaces; nothing was stored`,
    );
  }
  return { name: expected.name, value: text };
}

function parse(text: string): AgentCredential | null {
  for (const line of text.split("\n")) {
    const separator = line.indexOf("=");
    const name = line.slice(0, separator) as AgentCredentialName;
    if (separator > 0 && AGENT_CREDENTIAL_NAMES.includes(name)) {
      const value = line.slice(separator + 1).trim();
      if (value) return { name, value };
    }
  }
  return null;
}

export interface AgentCredentials {
  current(): AgentCredential | null;
}

export class CredentialStore implements AgentCredentials {
  private stored: AgentCredential | null = null;
  private setAt: Date | null = null;

  constructor(
    private readonly file: string | null,
    private readonly startup: AgentCredential | null,
  ) {
    if (file === null) return;
    try {
      this.stored = parse(fs.readFileSync(file, "utf8"));
      this.setAt = this.stored ? fs.statSync(file).mtime : null;
    } catch {
      this.stored = null;
    }
  }

  current(): AgentCredential | null {
    return this.stored ?? this.startup;
  }

  studio(): AgentCredential | null {
    return this.stored;
  }

  status(): CredentialStatus {
    if (this.stored) {
      return {
        kind: credentialKind(this.stored.name),
        source: "studio",
        setAt: this.setAt?.toISOString() ?? null,
      };
    }
    if (this.startup) {
      return { kind: credentialKind(this.startup.name), source: "startup", setAt: null };
    }
    return { kind: null, source: null, setAt: null };
  }

  async set(credential: AgentCredential): Promise<void> {
    const file = this.writable();
    await fs.promises.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    await writeAtomic(file, `${credential.name}=${credential.value}\n`, 0o600);
    this.stored = credential;
    this.setAt = (await fs.promises.stat(file)).mtime;
  }

  clear(): void {
    fs.rmSync(this.writable(), { force: true });
    this.stored = null;
    this.setAt = null;
  }

  private writable(): string {
    if (this.file === null) throw new AgentCredentialError("this store keeps no credential file");
    return this.file;
  }
}
