export const PAGE_SIZE = 4;

export function sheetOf(index: number, count: number): number {
  return Math.min(Math.floor(Math.max(0, index) / PAGE_SIZE), pageCount(count) - 1);
}

export function pageCount(count: number): number {
  return Math.max(1, Math.ceil(count / PAGE_SIZE));
}
