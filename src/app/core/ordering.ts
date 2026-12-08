import { generateKeyBetween, generateNKeysBetween } from 'fractional-indexing';

export function firstOrder(): string {
  return generateKeyBetween(null, null);
}

export function orderAfter(last: string | null): string {
  return generateKeyBetween(last, null);
}

export function orderBefore(first: string | null): string {
  return generateKeyBetween(null, first);
}

export function orderBetween(before: string | null, after: string | null): string {
  return generateKeyBetween(before, after);
}

export function ordersBetween(
  before: string | null,
  after: string | null,
  count: number,
): string[] {
  return generateNKeysBetween(before, after, count);
}

export function compareOrders(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
