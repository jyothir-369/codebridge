export function formatDate(date: Date): string {
  return date.toISOString();
}

export function parseId(idStr: string): number {
  const parsed = parseInt(idStr, 10);
  if (isNaN(parsed)) {
    throw new Error('Invalid ID format');
  }
  return parsed;
}
