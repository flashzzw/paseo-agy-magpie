const MAX_ERROR_LENGTH = 240;

function lastLine(text: string): string | undefined {
  return text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).at(-1);
}

/** Prefers the last meaningful stderr line and strips potential credentials. */
export function sanitizeErrorMessage(error: unknown, fallback = "操作失败"): string {
  let picked: string | undefined;
  if (error instanceof Error) {
    const stderr = (error as Error & { stderr?: unknown }).stderr;
    picked = (typeof stderr === "string" ? lastLine(stderr) : undefined) ?? lastLine(error.message);
  } else if (typeof error === "string") {
    picked = lastLine(error);
  }

  const redacted = (picked ?? fallback)
    .replace(/(bearer\s+)[A-Za-z0-9._~+/=-]+/gi, "$1[REDACTED]")
    .replace(/((?:api[_-]?key|token|authorization|secret)["']?\s*[:=]\s*)(?:bearer\s+)?(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;]+)/gi, "$1[REDACTED]")
    .replace(/\bsk-[A-Za-z0-9_-]{12,}\b/g, "[REDACTED]");
  return redacted.length > MAX_ERROR_LENGTH ? `${redacted.slice(0, MAX_ERROR_LENGTH)}…` : redacted;
}
