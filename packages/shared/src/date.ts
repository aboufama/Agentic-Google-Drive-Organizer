export function formatYear(date: Date = new Date()): string {
  return String(date.getFullYear());
}

export function formatYearMonth(date: Date = new Date()): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  return `${year}-${month}`;
}
