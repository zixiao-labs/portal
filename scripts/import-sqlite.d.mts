import type { Pool } from 'pg'

export function importSqlite(
  pool: Pool,
  path: string,
  options?: { allowAlreadyImported?: boolean },
): Promise<{ sha256: string; counts?: Record<string, number>; reused?: boolean }>
