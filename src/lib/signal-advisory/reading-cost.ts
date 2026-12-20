// Illustrative round trip at the original reference, without fetching a quote.
export function readingCost(entry: number | null, stop: number | null): string {
  if (entry === null || stop === null || !Number.isFinite(entry) || !Number.isFinite(stop)
      || entry <= 0 || stop <= 0 || entry === stop) return "未知";
  const scale = (2 * entry) / (10_000 * Math.abs(entry - stop));
  if (!Number.isFinite(15 * scale)) return "未知";
  const format = (bp: number) => bp * scale < 0.0005 ? "不足 0.001R" : (bp * scale).toFixed(3) + "R";
  return format(10) + " / " + format(15);
}
