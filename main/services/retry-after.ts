export function parseRetryAfter(value: string | null, now = Date.now()): number | undefined {
  if (!value) return undefined;
  const text = value.trim();
  if (!text) return undefined;
  if (/^\d+$/u.test(text)) {
    const at = now + Number(text) * 1_000;
    return Number.isSafeInteger(at) && at > now ? at : undefined;
  }
  const at = Date.parse(text);
  return Number.isSafeInteger(at) && at > now ? at : undefined;
}
