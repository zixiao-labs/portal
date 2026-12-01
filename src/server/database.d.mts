import type { Pool, PoolClient } from 'pg'

export function createPool(url?: string): Pool
export function writeTransaction<T>(
  pool: Pool,
  operation: (client: PoolClient) => Promise<T>,
): Promise<T>
export function initializeDatabase(
  pool: Pool,
  backupSha?: string | null,
  importRows?: (client: PoolClient) => Promise<void>,
): Promise<void>
export function migrateDatabase(pool: Pool): Promise<boolean>
export function checkDatabase(
  db: Pick<Pool, 'query'>,
): Promise<{ schema_version: number; sqlite_backup_sha256: string | null }>
