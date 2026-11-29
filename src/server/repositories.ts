import { organizationRepository, validNumericId } from '../deployment.mjs'
import { HttpError } from './http'
import type { Database } from './store'

export async function registerRepository(
  db: Database,
  input: { id?: unknown; repository?: unknown },
) {
  const id = typeof input.id === 'string' ? input.id.trim() : undefined
  const repository = organizationRepository(
    typeof input.repository === 'string' ? input.repository.trim() : undefined,
  )
  if (!repository || !validNumericId(id))
    throw new HttpError(400, '请输入 zixiao-labs 组织下的仓库全名和数字 ID。')
  const result = await db.query(
    'INSERT INTO publish_repositories VALUES ($1, $2) ON CONFLICT DO NOTHING',
    [id, repository],
  )
  if (!result.rowCount)
    throw new HttpError(409, '该仓库名称或 ID 已获授权。若要更改，请先撤销原授权。')
  return { id, repository }
}

export async function unregisterRepository(db: Database, id: string) {
  if (!validNumericId(id)) throw new HttpError(400, '请输入有效的仓库数字 ID。')
  const result = await db.query('DELETE FROM publish_repositories WHERE id=$1', [id])
  return { id, removed: Boolean(result.rowCount) }
}
