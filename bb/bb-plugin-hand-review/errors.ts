const MAX_MESSAGE_BYTES = 1024;
const MAX_CAUSE_DEPTH = 5;

function nonempty(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.trim();
  return text || undefined;
}

function boundMessage(message: string): string {
  if (Buffer.byteLength(message, "utf8") <= MAX_MESSAGE_BYTES) return message;
  const budget = MAX_MESSAGE_BYTES - Buffer.byteLength("…", "utf8");
  let bytes = 0;
  let end = 0;
  for (const character of message) {
    const size = Buffer.byteLength(character, "utf8");
    if (bytes + size > budget) break;
    bytes += size;
    end += character.length;
  }
  return `${message.slice(0, end)}…`;
}

/** Expose diagnostics, not exception payloads or stacks, within the wire message budget. */
export function formatErrorMessage(context: string, value: unknown): string {
  const details: string[] = [];
  const seen = new Set<object>();
  let current = value;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH; depth++) {
    if (typeof current === "string") {
      const message = nonempty(current);
      if (message) details.push(message);
      break;
    }
    if (typeof current !== "object" || current === null || seen.has(current)) break;
    seen.add(current);
    const diagnostic = current as { message?: unknown; code?: unknown; cause?: unknown };
    const message = nonempty(diagnostic.message);
    const code = nonempty(diagnostic.code);
    if (message || code) details.push(code ? `[${code}]${message ? ` ${message}` : ""}` : message!);
    current = diagnostic.cause;
  }
  return boundMessage(`${context}: ${details.length ? details.join("; caused by: ") : "No error details were provided."}`);
}
