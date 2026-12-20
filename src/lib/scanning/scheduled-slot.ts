// Legacy authenticated callers without a scheduler header still use the request clock.
export function scheduledSlot(request: Request, review: boolean, now = Date.now()): Date | null | undefined {
  const value = request.headers.get("X-TradePulse-Scheduled");
  if (value === null) return undefined;
  const date = new Date(value);
  if (!Number.isFinite(date.getTime()) || date.toISOString() !== value ||
      date.getTime() > now || Math.floor(date.getTime() / 3600000) !== Math.floor(now / 3600000)) return null;
  const minutes = review ? [15, 27] : [5, 10, 22];
  if (!minutes.includes(date.getUTCMinutes()) || (review && date.getUTCHours() !== 16)) return null;
  return date;
}
