import { expect, test } from '@lightning-js/lightning'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { importSqlite } from '../../scripts/import-sqlite.mjs'
import { verifiedEmailUser } from '../../src/server/auth'
import { checkDatabase, migrateDatabase } from '../../src/server/database.mjs'
import { findDocument } from '../../src/server/store'
import { testDatabase } from '../database'

test('imports historical accounts, documents and replay records without losing bigint IDs', async () => {
  await using target = await testDatabase({ empty: true })
  const { pool, db } = target
  const dir = await mkdtemp(join(tmpdir(), 'portal-migration-'))
  const path = join(dir, 'portal.sqlite')
  try {
    {
      using db = new DatabaseSync(path)
      // Prior production schema and representative data, including a deprovisioned employee.
      db.exec(`
        CREATE TABLE users (
          id INTEGER PRIMARY KEY, email TEXT NOT NULL UNIQUE, employee INTEGER NOT NULL CHECK(employee IN(0,1)),
          github_id TEXT UNIQUE
        );
        CREATE TABLE sessions (
          hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          expires INTEGER NOT NULL
        );
        CREATE TABLE tokens (
          id TEXT PRIMARY KEY, hash TEXT UNIQUE NOT NULL, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          repository TEXT NOT NULL, created INTEGER NOT NULL, expires INTEGER NOT NULL
        );
        CREATE TABLE collections (
          name TEXT PRIMARY KEY, repository TEXT UNIQUE NOT NULL, repository_id TEXT UNIQUE NOT NULL,
          revision TEXT NOT NULL, published INTEGER NOT NULL
        );
        CREATE TABLE articles (
          collection TEXT NOT NULL REFERENCES collections(name) ON DELETE CASCADE,
          slug TEXT NOT NULL, title TEXT NOT NULL, summary TEXT NOT NULL, html TEXT NOT NULL, format TEXT NOT NULL,
          PRIMARY KEY (collection, slug)
        );
        CREATE TABLE publish_runs (jwt_id TEXT PRIMARY KEY, expires INTEGER NOT NULL);
        INSERT INTO users VALUES (17, 'editor@zixiaolabs.com', 1, '345');
        INSERT INTO users VALUES (18, 'former@zixiaolabs.com', 0, '999');
        INSERT INTO users VALUES (9007199254740993, 'reader@example.org', 0, '876');
        INSERT INTO sessions VALUES ('old-session-hash', 17, 9999999999);
        INSERT INTO tokens VALUES ('old-token-id', 'old-token-hash', 17, 'zixiao-labs/handbook', 1, 9999999999);
        INSERT INTO collections VALUES ('handbook', 'zixiao-labs/handbook', '42', 'prior-commit', 1);
        INSERT INTO articles VALUES ('handbook', 'start', 'Start', 'Summary', '<p>Body</p>', 'md');
        INSERT INTO publish_runs VALUES ('old-jwt-id', 9999999999);
      `)
    }
    const { sha256, counts } = await importSqlite(pool, path)
    expect(counts).toMatchObject({
      users: 3,
      sessions: 1,
      collections: 1,
      articles: 1,
      publish_runs: 1,
    })
    expect(await checkDatabase(pool)).toMatchObject({
      schema_version: 5,
      sqlite_backup_sha256: sha256,
    })
    expect(await db.all('SELECT id, email, employee, github_id FROM users ORDER BY id')).toEqual([
      { id: '17', email: 'editor@zixiaolabs.com', employee: 1, github_id: '345' },
      { id: '18', email: 'former@zixiaolabs.com', employee: 0, github_id: '999' },
      { id: '9007199254740993', email: 'reader@example.org', employee: 0, github_id: '876' },
    ])
    expect((await findDocument('handbook', 'start', db))?.html).toBe('<p>Body</p>')
    expect(await db.one('SELECT repository_id, revision FROM collections')).toEqual({
      repository_id: '42',
      revision: 'prior-commit',
    })
    expect(await db.one('SELECT hash, expires FROM sessions')).toEqual({
      hash: 'old-session-hash',
      expires: '9999999999',
    })
    expect((await db.one('SELECT jwt_id FROM publish_runs'))?.jwt_id).toBe('old-jwt-id')
    expect((await verifiedEmailUser('new@zixiaolabs.com', db)).id).toBe('9007199254740994')
    await expect(importSqlite(pool, path)).rejects.toThrow('not empty')
    await expect(importSqlite(pool, path, { allowAlreadyImported: true })).resolves.toEqual({
      sha256,
      reused: true,
    })
    using source = new DatabaseSync(path, { readOnly: true })
    expect(source.prepare('SELECT hash FROM tokens').get()?.hash).toBe('old-token-hash')
  } finally {
    await rm(dir, { force: true, recursive: true })
  }
})

test('migration preserves existing OAuth registrations but discards grants without bound scopes', async () => {
  await using target = await testDatabase({ empty: true })
  const { pool, db: targetDb } = target
  const dir = await mkdtemp(join(tmpdir(), 'portal-oauth-migration-'))
  const path = join(dir, 'portal.sqlite')
  try {
    {
      using db = new DatabaseSync(path)
      db.exec(`
        CREATE TABLE users (
          id INTEGER PRIMARY KEY, email TEXT NOT NULL UNIQUE,
          employee INTEGER NOT NULL CHECK(employee IN(0,1)), github_id TEXT UNIQUE
        );
        CREATE TABLE sessions (
          hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          expires INTEGER NOT NULL
        );
        CREATE TABLE collections (name TEXT PRIMARY KEY, repository TEXT, repository_id TEXT, revision TEXT, published INTEGER);
        CREATE TABLE articles (collection TEXT, slug TEXT, title TEXT, summary TEXT, html TEXT, format TEXT);
        CREATE TABLE publish_runs (jwt_id TEXT PRIMARY KEY, expires INTEGER);
        CREATE TABLE oauth_apps (
          client_id TEXT PRIMARY KEY, client_hash TEXT NOT NULL UNIQUE,
          owner_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          name TEXT NOT NULL, redirect_uris TEXT NOT NULL,
          scope TEXT NOT NULL CHECK(scope IN ('docs:read', 'oauth:apps', 'docs:repositories'))
        );
        CREATE INDEX oauth_apps_owner ON oauth_apps(owner_id);
        CREATE TABLE oauth_app_registrations (
          client_id TEXT PRIMARY KEY, client_hash TEXT NOT NULL UNIQUE,
          owner_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          name TEXT NOT NULL, redirect_uris TEXT NOT NULL,
          scopes TEXT NOT NULL, scope_revision INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE mcp_grants (
          flow_id TEXT NOT NULL PRIMARY KEY, credential_hash TEXT UNIQUE,
          session_hash TEXT NOT NULL REFERENCES sessions(hash) ON DELETE CASCADE,
          client_hash TEXT NOT NULL, resource TEXT NOT NULL, redirect_uri TEXT NOT NULL,
          code_challenge TEXT, expires INTEGER NOT NULL, scopes TEXT
        );
        INSERT INTO users VALUES (17, 'owner@zixiaolabs.com', 1, NULL);
        INSERT INTO sessions VALUES ('session-hash', 17, 9999999999);
        INSERT INTO oauth_apps VALUES (
          'original-id', 'client-hash', 17, 'My App', '["https://example.org/callback"]', 'oauth:apps'
        );
        INSERT INTO oauth_app_registrations VALUES (
          'current-id', 'current-hash', 17, 'New App', '["https://example.net/callback"]', 'docs:read oauth:apps', 2
        );
        INSERT INTO mcp_grants VALUES (
          'flow-id', 'token-hash', 'session-hash', 'client-hash', 'https://example.com/api/mcp',
          'https://example.org/callback', NULL, 9999999999, NULL
        ), (
          'current-flow-id', 'current-token-hash', 'session-hash', 'current-hash', 'https://example.com/api/mcp',
          'https://example.net/callback', NULL, 9999999999, 'docs:read'
        );
        INSERT INTO articles VALUES ('missing', 'intro', 'Title', 'Summary', 'Body', 'md');
      `)
    }
    // A bad PostgreSQL foreign key late in the transfer must not leave even
    // earlier users, schema DDL, or a migration marker behind.
    await expect(importSqlite(pool, path)).rejects.toMatchObject({ code: '23503' })
    await expect(checkDatabase(pool)).rejects.toMatchObject({ code: '42P01' })
    {
      using source = new DatabaseSync(path)
      source.exec('DELETE FROM articles')
    }
    await importSqlite(pool, path)
    expect(
      await targetDb.one("SELECT * FROM oauth_app_registrations WHERE client_id='original-id'"),
    ).toMatchObject({
      client_id: 'original-id',
      client_hash: 'client-hash',
      owner_id: '17',
      name: 'My App',
      redirect_uris: '["https://example.org/callback"]',
      scopes: 'oauth:apps',
      audience: 'owner',
      scope_revision: 0,
    })
    expect(
      await targetDb.all(
        'SELECT client_id, scope_revision FROM oauth_app_registrations ORDER BY registration_order DESC',
      ),
    ).toEqual([
      { client_id: 'current-id', scope_revision: 2 },
      { client_id: 'original-id', scope_revision: 0 },
    ])
    expect(await targetDb.all('SELECT flow_id, scopes FROM mcp_grants')).toEqual([
      { flow_id: 'current-flow-id', scopes: 'docs:read' },
    ])
    expect((await targetDb.one('SELECT hash FROM sessions'))?.hash).toBe('session-hash')
  } finally {
    await rm(dir, { force: true, recursive: true })
  }
})

test('the PostgreSQL upgrade preserves read-only sharing without opting write apps in', async () => {
  await using target = await testDatabase()
  const { pool, db } = target
  await pool.query(`
    DROP TABLE oauth_refresh_tokens, oauth_device_grants, oauth_device_verification_limits;
    DROP TABLE passkeys, passkey_flows;
    ALTER TABLE users DROP COLUMN passkey_handle;
    ALTER TABLE mcp_grants DROP COLUMN refresh_expires, DROP COLUMN refresh_scopes;
    ALTER TABLE oauth_app_registrations DROP COLUMN audience;
    UPDATE portal_database SET schema_version=1 WHERE singleton;
    INSERT INTO users (id, email, employee) VALUES
      (17, 'owner@zixiaolabs.com', 1), (18, 'reader@example.org', 0);
    INSERT INTO sessions VALUES ('owner-session', 17, 9999999999), ('visitor-session', 18, 9999999999);
    INSERT INTO oauth_app_registrations (client_id, client_hash, owner_id, name, redirect_uris, scopes)
    VALUES ('docs', 'docs-hash', 17, 'Docs', '["https://example.org/callback"]', 'docs:read'),
           ('mixed', 'mixed-hash', 17, 'Mixed', '["https://example.org/callback"]', 'docs:read oauth:apps');
    INSERT INTO mcp_grants VALUES
      ('docs-visitor', 'hash-1', 'visitor-session', 'docs-hash', 'resource', 'uri', NULL, 9999999999, 'docs:read'),
      ('mixed-owner', 'hash-2', 'owner-session', 'mixed-hash', 'resource', 'uri', NULL, 9999999999, 'oauth:apps'),
      ('mixed-visitor', 'hash-3', 'visitor-session', 'mixed-hash', 'resource', 'uri', 'pkce', 9999999999, 'docs:read');
  `)
  await expect(checkDatabase(pool)).rejects.toThrow('requires an offline upgrade')
  expect(await migrateDatabase(pool)).toBe(true)
  expect(await checkDatabase(pool)).toMatchObject({ schema_version: 5 })
  expect(
    await db.all('SELECT client_id, audience FROM oauth_app_registrations ORDER BY client_id'),
  ).toEqual([
    { client_id: 'docs', audience: 'all' },
    { client_id: 'mixed', audience: 'owner' },
  ])
  expect(await db.all('SELECT flow_id FROM mcp_grants ORDER BY flow_id')).toEqual([
    { flow_id: 'docs-visitor' },
    { flow_id: 'mixed-owner' },
  ])
  await db.query("UPDATE oauth_app_registrations SET audience='owner' WHERE client_id='docs'")
  expect(await migrateDatabase(pool)).toBe(false)
  expect(
    await db.one("SELECT audience FROM oauth_app_registrations WHERE client_id='docs'"),
  ).toEqual({
    audience: 'owner',
  })
})

test('the device flow migration preserves schema 2 applications and grants', async () => {
  await using target = await testDatabase()
  const { pool, db } = target
  await pool.query(`
    DROP TABLE oauth_refresh_tokens, oauth_device_grants, oauth_device_verification_limits;
    DROP TABLE passkeys, passkey_flows;
    ALTER TABLE users DROP COLUMN passkey_handle;
    ALTER TABLE mcp_grants DROP COLUMN refresh_expires, DROP COLUMN refresh_scopes;
    UPDATE portal_database SET schema_version=2 WHERE singleton;
    INSERT INTO users (id, email, employee) VALUES (17, 'owner@zixiaolabs.com', 1);
    INSERT INTO sessions VALUES ('owner-session', 17, 9999999999);
    INSERT INTO oauth_app_registrations
      (client_id, client_hash, owner_id, name, redirect_uris, scopes, audience)
    VALUES ('docs', 'docs-hash', 17, 'Docs', '["https://example.org/callback"]', 'docs:read', 'owner');
    INSERT INTO mcp_grants VALUES
      ('docs-owner', 'hash', 'owner-session', 'docs-hash', 'resource', 'uri', NULL, 9999999999, 'docs:read');
  `)
  await expect(checkDatabase(pool)).rejects.toThrow('schema 2 requires an offline upgrade')
  expect(await migrateDatabase(pool)).toBe(true)
  expect(await checkDatabase(pool)).toMatchObject({ schema_version: 5 })
  expect(
    await db.one('SELECT client_id, redirect_uris, audience FROM oauth_app_registrations'),
  ).toEqual({
    client_id: 'docs',
    redirect_uris: '["https://example.org/callback"]',
    audience: 'owner',
  })
  expect(await db.one('SELECT flow_id FROM mcp_grants')).toEqual({ flow_id: 'docs-owner' })
  expect(await db.all('SELECT device_hash FROM oauth_device_grants')).toEqual([])
})

test('the refresh token migration preserves schema 3 access tokens, codes and device grants', async () => {
  await using target = await testDatabase()
  const { pool, db } = target
  await pool.query(`
    DROP TABLE oauth_refresh_tokens;
    DROP TABLE passkeys, passkey_flows;
    ALTER TABLE users DROP COLUMN passkey_handle;
    ALTER TABLE mcp_grants DROP COLUMN refresh_expires, DROP COLUMN refresh_scopes;
    UPDATE portal_database SET schema_version=3 WHERE singleton;
    INSERT INTO users (id, email, employee) VALUES (17, 'owner@zixiaolabs.com', 1);
    INSERT INTO sessions VALUES ('owner-session', 17, 9999999999);
    INSERT INTO oauth_app_registrations
      (client_id, client_hash, owner_id, name, redirect_uris, scopes)
    VALUES ('docs', 'docs-hash', 17, 'Docs', '[]', 'docs:read');
    INSERT INTO mcp_grants VALUES
      ('issued', 'token-hash', 'owner-session', 'docs-hash', 'resource', 'uri', NULL, 9999999999, 'docs:read'),
      ('pending', 'code-hash', 'owner-session', 'docs-hash', 'resource', 'uri', 'pkce', 9999999999, 'docs:read');
    INSERT INTO oauth_device_grants
      (device_hash, user_code_hash, client_hash, resource, scopes, expires, poll_after, poll_interval)
    VALUES ('device-hash', 'user-code-hash', 'docs-hash', 'resource', 'docs:read', 9999999999, 1, 5);
  `)
  await expect(checkDatabase(pool)).rejects.toThrow('schema 3 requires an offline upgrade')
  expect(await migrateDatabase(pool)).toBe(true)
  expect(await checkDatabase(pool)).toMatchObject({ schema_version: 5 })
  expect(
    await db.all(
      'SELECT credential_hash, refresh_expires, refresh_scopes FROM mcp_grants ORDER BY flow_id',
    ),
  ).toEqual([
    { credential_hash: 'token-hash', refresh_expires: null, refresh_scopes: null },
    { credential_hash: 'code-hash', refresh_expires: null, refresh_scopes: null },
  ])
  expect(await db.one('SELECT device_hash FROM oauth_device_grants')).toEqual({
    device_hash: 'device-hash',
  })
  expect(await db.all('SELECT token_hash FROM oauth_refresh_tokens')).toEqual([])
  expect(await migrateDatabase(pool)).toBe(false)
})

test('schema 4 adds passkeys without changing existing users or OAuth credentials', async () => {
  await using target = await testDatabase()
  const { pool, db } = target
  await pool.query(`
    DROP TABLE passkeys, passkey_flows;
    ALTER TABLE users DROP COLUMN passkey_handle;
    UPDATE portal_database SET schema_version=4 WHERE singleton;
    INSERT INTO users (id, email, employee, github_id) VALUES
      (17, 'owner@zixiaolabs.com', 1, NULL), (18, 'reader@example.org', 0, '12345');
    INSERT INTO sessions VALUES ('old-session', 17, 9999999999);
    INSERT INTO oauth_app_registrations (client_id, client_hash, owner_id, name, redirect_uris, scopes)
      VALUES ('docs', 'docs-hash', 17, 'Docs', '[]', 'docs:read');
    INSERT INTO mcp_grants
      (flow_id, credential_hash, session_hash, client_hash, resource, redirect_uri, expires, scopes,
        refresh_expires, refresh_scopes)
      VALUES ('flow', 'token', 'old-session', 'docs-hash', 'resource', 'uri', 9999999999,
        'docs:read', 9999999999, 'docs:read');
    INSERT INTO oauth_refresh_tokens (token_hash, flow_id) VALUES ('refresh', 'flow');
  `)
  await expect(checkDatabase(pool)).rejects.toThrow('schema 4 requires an offline upgrade')
  expect(await migrateDatabase(pool)).toBe(true)
  expect(await checkDatabase(pool)).toMatchObject({ schema_version: 5 })
  const users = await db.all<{ passkey_handle: string }>('SELECT * FROM users ORDER BY id')
  expect(users).toMatchObject([
    {
      id: '17',
      email: 'owner@zixiaolabs.com',
      github_id: null,
      passkey_handle: expect.any(String),
    },
    {
      id: '18',
      email: 'reader@example.org',
      github_id: '12345',
      passkey_handle: expect.any(String),
    },
  ])
  expect(users[0].passkey_handle).not.toBe(users[1].passkey_handle)
  expect(await db.one('SELECT hash FROM sessions')).toEqual({ hash: 'old-session' })
  expect(await db.one('SELECT token_hash FROM oauth_refresh_tokens')).toEqual({
    token_hash: 'refresh',
  })
  expect(await migrateDatabase(pool)).toBe(false)
})
