import { BadRequestException } from '@nestjs/common';

// DEV-12 — keyset (cursor) pagination shared by every history. A page is read with ONE PostgreSQL query
// (`WHERE <after the cursor> ORDER BY date DESC, id DESC LIMIT n+1`): never the whole history, no OFFSET, hence no
// duplicate and no omission when rows are added between two pages. The cursor is opaque to clients.

export const DEFAULT_PAGE_SIZE = 10;
export const MAX_PAGE_SIZE = 50;

export type PageQuery = { limit?: string | number; cursor?: string };
export type ParsedPage = { limit: number; cursor: { at: Date; id: string } | null };
export type PageInfo = { limit: number; hasMore: boolean; nextCursor: string | null };

export function parsePageQuery(query: PageQuery = {}): ParsedPage {
  const raw = query.limit;
  let limit = DEFAULT_PAGE_SIZE;
  if (raw !== undefined && raw !== '') {
    const value = typeof raw === 'number' ? raw : /^\d+$/.test(raw) ? Number(raw) : NaN;
    if (!Number.isInteger(value) || value < 1 || value > MAX_PAGE_SIZE) throw new BadRequestException('Taille de page invalide.');
    limit = value;
  }
  return { limit, cursor: query.cursor ? decodeCursor(query.cursor) : null };
}

export function encodeCursor(at: Date, id: string): string {
  return Buffer.from(JSON.stringify([at.toISOString(), id]), 'utf8').toString('base64url');
}

export function decodeCursor(value: string): { at: Date; id: string } {
  try {
    const [iso, id] = JSON.parse(Buffer.from(value, 'base64url').toString('utf8')) as [unknown, unknown];
    const at = new Date(String(iso));
    if (typeof iso !== 'string' || typeof id !== 'string' || !id || id.length > 200 || !Number.isFinite(at.getTime()) || at.toISOString() !== iso) throw new Error();
    return { at, id };
  } catch {
    throw new BadRequestException('Curseur de pagination invalide.');
  }
}

/**
 * Prisma condition « strictly after the cursor » for rows ordered by (field, id), both DESC (default) or both ASC.
 * Ties on the date are broken by id, so the order is total and stable.
 */
export function afterCursor<F extends string>(field: F, cursor: ParsedPage['cursor'], direction: 'asc' | 'desc' = 'desc') {
  if (!cursor) return {};
  const op = direction === 'desc' ? 'lt' : 'gt';
  return { OR: [{ [field]: { [op]: cursor.at } }, { [field]: cursor.at, id: { [op]: cursor.id } }] } as Record<string, unknown>;
}

export const afterCursorDesc = <F extends string>(field: F, cursor: ParsedPage['cursor']) => afterCursor(field, cursor, 'desc');

/** Turns the `limit + 1` rows read into the page: items, hasMore and the opaque cursor of the last item. */
export function toPage<T>(rows: T[], limit: number, keyOf: (row: T) => { at: Date; id: string }): { items: T[]; pagination: PageInfo } {
  const items = rows.slice(0, limit);
  const hasMore = rows.length > limit;
  const last = items.at(-1);
  return { items, pagination: { limit, hasMore, nextCursor: hasMore && last ? encodeCursor(keyOf(last).at, keyOf(last).id) : null } };
}
