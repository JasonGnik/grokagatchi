// How many working bots fit, and how big each tile is.
// 1 is one card. 2 is two columns. 3 is two on top and one full-width tile.
// 4 is a 2×2. 5–9 is a 3×3. 10 or more is the same 3×3, one page at a time.

export type Bucket = "empty" | "one" | "pair" | "stack" | "quad" | "nine";

export interface Grid {
  bucket: Bucket;
  /** Tiles on one page. Zero when nobody is working. */
  pageSize: number;
  columns: number;
}

export function gridFor(count: number): Grid {
  if (count <= 0) return { bucket: "empty", pageSize: 0, columns: 0 };
  if (count === 1) return { bucket: "one", pageSize: 1, columns: 1 };
  if (count === 2) return { bucket: "pair", pageSize: 2, columns: 2 };
  if (count === 3) return { bucket: "stack", pageSize: 3, columns: 2 };
  if (count === 4) return { bucket: "quad", pageSize: 4, columns: 2 };
  return { bucket: "nine", pageSize: 9, columns: 3 };
}

/** Page index for a paged 3×3. Fewer than 10 bots is always page 0. */
export function sheetOf(index: number, count: number): number {
  const grid = gridFor(count);
  if (count < 10 || grid.pageSize === 0) return 0;
  const pages = Math.ceil(count / grid.pageSize);
  const sheet = Math.floor(Math.max(0, index) / grid.pageSize);
  return Math.min(sheet, pages - 1);
}

export function pageCount(count: number): number {
  const grid = gridFor(count);
  if (count < 10 || grid.pageSize === 0) return 1;
  return Math.ceil(count / grid.pageSize);
}
