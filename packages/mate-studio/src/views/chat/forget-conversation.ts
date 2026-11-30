// The shell imports this instead of ./conversation, so the AI SDK still loads with the Chat view alone.
let forget: (keep?: string) => void = () => {};

/** Stops and drops the kept conversation unless it belongs to `keep`. */
export function forgetConversation(keep?: string): void {
  forget(keep);
}

export function setForgetConversation(next: (keep?: string) => void): void {
  forget = next;
}
