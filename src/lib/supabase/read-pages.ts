type PageResult<T> = Readonly<{ data: T[] | null; error: unknown; count: number | null }>;

// Callers must order by a stable unique key. Advance by actual returned rows:
// the configured Data API cap may be smaller than the requested range.
export async function readCompleteRange<T>(
  fetchPage: (offset: number, size: number) => PromiseLike<PageResult<T>>,
  start = 0,
  size?: number,
): Promise<{ rows: T[]; total: number }> {
  const rows: T[] = [];
  let total: number | null = null;
  let offset = start;
  for (;;) {
    // An explicitly bounded page can be read in one trip if the API permits it.
    const requested = size === undefined ? 200 : size - rows.length;
    const result = await fetchPage(offset, requested);
    if (result.error) throw result.error;
    if (result.count === null || !Number.isSafeInteger(result.count) || result.count < 0) {
      throw new Error("DATA_COUNT_UNAVAILABLE");
    }
    if (total !== null && total !== result.count) throw new Error("DATA_CHANGED_DURING_READ");
    total = result.count;
    const end = size === undefined ? total : Math.min(total, start + size);
    const pageRows = result.data ?? [];
    if (pageRows.length > Math.max(0, end - offset)) throw new Error("DATA_RANGE_MISMATCH");
    rows.push(...pageRows);
    offset += pageRows.length;
    if (offset >= end) return { rows, total };
    if (pageRows.length === 0) throw new Error("DATA_READ_INCOMPLETE");
  }
}
