import { expect, test } from '@lightning-js/lightning'
import { acceptsHost, adminEmails, deploymentOrigin } from '../../src/deployment.mjs'
import { employeeLoginEmail, registerGithubUser, verifiedEmailUser } from '../../src/server/auth'
import { actionsClaims, renderArticle, replaceCollection } from '../../src/server/publish'
import {
  findCollection,
  findDocument,
  listDocuments,
  searchDocuments,
} from '../../src/server/store'
import { readJson } from '../../src/server/http'
import { testDatabase } from '../database'

test('production requires the exact HTTPS deployment host; local development is loopback only', () => {
  expect(deploymentOrigin('https://portal.zixiaolabs.com', true)).toBe(
    'https://portal.zixiaolabs.com',
  )
  expect(deploymentOrigin('https://zixiaolabs.com', true)).toBe('https://zixiaolabs.com')
  for (const url of [
    'http://zixiaolabs.com',
    'https://notzixiaolabs.com',
    'https://zixiaolabs.com.example.org',
    'https://zixiaolabs.com@evil.tld',
    'https://zixiaolabs.com:8443',
    'http://localhost:3000',
  ])
    expect(() => deploymentOrigin(url, true)).toThrow()
  expect(deploymentOrigin('http://localhost:3000', false)).toBe('http://localhost:3000')
  expect(acceptsHost('evil.tld', 'https://portal.zixiaolabs.com')).toBe(false)
  expect(acceptsHost('portal.zixiaolabs.com', 'https://portal.zixiaolabs.com')).toBe(true)
})

test('public GitHub profiles are visitors; only the exact verified work domain creates employees', async () => {
  await using database = await testDatabase()
  const { db } = database
  expect((await registerGithubUser('reader@example.org', '100', db)).employee).toBe(0)
  expect((await registerGithubUser('reader@sub.zixiaolabs.com', '101', db)).employee).toBe(0)
  expect((await registerGithubUser('new@zixiaolabs.com', '102', db)).employee).toBe(1)
  const employee = await verifiedEmailUser(employeeLoginEmail(' Member@ZIXIAOLABS.com '), db)
  expect(employee.employee).toBe(1)
  expect(() => employeeLoginEmail('reader@example.org')).toThrow()
  expect(() => employeeLoginEmail('reader@zixiaolabs.com.example.org')).toThrow()
  await expect(registerGithubUser(employee.email, '103', db)).rejects.toThrow()
  await expect(registerGithubUser('changed@example.org', '100', db)).rejects.toThrow()
  await db.query('UPDATE users SET employee=0 WHERE id=$1', [employee.id])
  expect((await verifiedEmailUser(employee.email, db)).employee).toBe(0)
})

test('admin bootstrap is opt-in and only accepts explicit employee mailboxes', () => {
  expect(adminEmails(undefined).size).toBe(0)
  expect(adminEmails(' ADMIN@zixiaolabs.com , ops@zixiaolabs.com ')).toEqual(
    new Set(['admin@zixiaolabs.com', 'ops@zixiaolabs.com']),
  )
  for (const value of [
    '*@example.org',
    'zixiaolabs.com',
    'x@sub.zixiaolabs.com',
    'staff@zixiaolabs.com,',
  ])
    expect(() => adminEmails(value)).toThrow()
})

test('documentation only renders safe static content from all three formats', async () => {
  const md = await renderArticle('guide/start.md', '# Start\n\nInstall first.\n\n~~Legacy~~')
  expect(md.slug).toBe('guide/start')
  expect(md.title).toBe('Start')
  expect(md.summary).toBe('Install first.')
  expect(md.html).toContain('<del>Legacy</del>')
  const mdx = await renderArticle('guide.mdx', '# Guide\n\n**Static**')
  expect(mdx.html).toContain('<strong>Static</strong>')
  expect((await renderArticle('keys.mdx', '# Keys\n\nPress <kbd>Enter</kbd>.')).html).toContain(
    '<kbd>Enter</kbd>',
  )
  expect(md.html).not.toContain('<h2>Start</h2>')
  await expect(renderArticle('guide.mdx', '# Guide\n\n<Widget />')).rejects.toThrow()
  await expect(renderArticle('guide.mdx', 'export const a = 1')).rejects.toThrow()
  await expect(renderArticle('../escape.html', 'bad path')).rejects.toThrow()
  const html = await renderArticle(
    'clean.html',
    '<h1>Safe</h1><script>bad</script><a href="javascript:bad" onclick="bad">Link</a><img src="https://example.org/track">',
  )
  expect(html.html).toContain('<a>Link</a>')
  expect(html.html).not.toContain('bad')
  expect(html.html).not.toContain('<img')
})

const workflow = {
  repository_owner_id: '11',
  repository_owner: 'zixiao-labs',
  repository_id: '33',
  repository: 'zixiao-labs/project',
  ref: 'refs/heads/main',
  environment: 'docs-publish',
  event_name: 'push',
  workflow_ref: 'zixiao-labs/project/.github/workflows/publish-docs.yml@refs/heads/main',
  sha: 'a'.repeat(40),
  jti: 'run-1',
  exp: Math.floor(Date.now() / 1000) + 300,
}

test('only the configured organization, workflow, repository, branch and environment match', () => {
  expect(actionsClaims(workflow, '11').repositoryId).toBe('33')
  for (const wrong of [
    { repository_owner_id: '12' },
    { repository_owner: 'different' },
    { repository_id: 'not-a-number' },
    { ref: 'refs/heads/feature' },
    { event_name: 'pull_request_target' },
    { environment: 'preview' },
    { workflow_ref: 'zixiao-labs/project/.github/workflows/other.yml@refs/heads/main' },
    { job_workflow_ref: 'zixiao-labs/project/.github/workflows/other.yml@refs/heads/main' },
    { repository: 'zixiao-labs/different' },
  ])
    expect(() => actionsClaims({ ...workflow, ...wrong }, '11')).toThrow()
})

test('publishing replaces one collection atomically and refuses replays, expired identities and repository collisions', async () => {
  await using database = await testDatabase()
  const { db } = database
  const key = actionsClaims(workflow, '11')
  const page = await renderArticle('first.md', '# First\n\nRead me.')
  const next = await renderArticle('next.html', '<h1>Next</h1><p>Read this instead.</p>')
  const grant = (id: string, repository: string) =>
    db.query('INSERT INTO publish_repositories VALUES ($1, $2)', [id, repository])
  const revoke = (id: string) => db.query('DELETE FROM publish_repositories WHERE id=$1', [id])
  await grant(key.repositoryId, key.repository)
  expect(await findCollection('project', db)).toBeUndefined()
  await replaceCollection(key, [page], db)
  expect((await findDocument('project', 'first', db))?.title).toBe('First')
  // Bound data preserves literal punctuation instead of interpreting SQL or wildcard syntax.
  expect(await searchDocuments("'\\%_", 'project', 0, db)).toEqual([])
  await expect(replaceCollection(key, [next], db)).rejects.toThrow()
  const newKey = { ...key, jwtId: 'run-2' }
  await expect(replaceCollection(newKey, [next, next], db)).rejects.toThrow()
  await expect(replaceCollection({ ...newKey, expires: 1 }, [next], db)).rejects.toThrow()
  await revoke(key.repositoryId)
  await expect(replaceCollection(newKey, [next], db)).rejects.toThrow('没有文档发布权限')
  await grant('44', key.repository)
  await expect(replaceCollection({ ...newKey, repositoryId: '44' }, [next], db)).rejects.toThrow(
    '需要管理员迁移',
  )
  await revoke('44')
  await grant(key.repositoryId, 'zixiao-labs/renamed')
  await expect(
    replaceCollection({ ...newKey, repository: 'zixiao-labs/renamed' }, [next], db),
  ).rejects.toThrow('需要管理员迁移')
  expect((await listDocuments(db)).articles[0]?.slug).toBe('first')
  await revoke(key.repositoryId)
  await grant(key.repositoryId, key.repository)
  await replaceCollection(newKey, [next], db)
  expect(await findDocument('project', 'first', db)).toBeUndefined()
  expect((await listDocuments(db)).articles.map((article) => article.slug)).toEqual(['next'])
  expect((await findCollection('project', db))?.articles.map((article) => article.slug)).toEqual([
    'next',
  ])
})

test('request parsing enforces the actual body size without relying on Content-Length', async () => {
  const request = new Request('http://localhost:3000/api/publish', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{"large":"123456789"}',
  })
  await expect(readJson(request, 10)).rejects.toThrow()
})
