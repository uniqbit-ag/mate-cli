let held: { companion: string; stop: () => void } | null = null;

export function holdConversation(companion: string, stop: () => void): void {
  held = { companion, stop };
}

export function forgetConversation(): void {
  held?.stop();
  held = null;
}

export function keepOnlyConversationOf(companion: string): void {
  if (held?.companion !== companion) forgetConversation();
}
