export const REDACTED = "***";

export type Redactor = (text: string) => string;

const longestFirst = (a: string, b: string) => b.length - a.length;

/** A redactor over `secrets`; empty values are ignored. */
export function createRedactor(secrets: Iterable<string>): Redactor {
  const values = [...new Set(secrets)].filter(Boolean).toSorted(longestFirst);
  if (values.length === 0) return (text) => text;
  return (text) => values.reduce((out, value) => out.replaceAll(value, REDACTED), text);
}

/** `value` with every string inside it redacted; objects and arrays are copied. */
export function redactDeep<T>(value: T, redact: Redactor): T {
  if (typeof value === "string") return redact(value) as T;
  if (Array.isArray(value)) return value.map((item) => redactDeep(item, redact)) as T;
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, redactDeep(item, redact)]),
    ) as T;
  }
  return value;
}
