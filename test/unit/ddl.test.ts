import { describe, expect, it } from 'vitest'
import {
  formatPostgresDdl,
  formatRedisKeyDdl,
  quotePgIdent,
  redisQuote,
  sqlLiteral,
} from '../../src/host/drivers/ddl.ts'

describe('PostgreSQL DDL formatting', () => {
  it('quotes identifiers and escapes SQL string literals', () => {
    expect(quotePgIdent('a"b')).toBe('"a""b"')
    expect(sqlLiteral("it's ok")).toBe("'it''s ok'")
  })

  it('reconstructs CREATE TABLE, constraints, foreign keys, indexes and comments', () => {
    const out = formatPostgresDdl({
      schema: 'public', table: 'users', relkind: 'r', comment: "user's table",
      columns: [
        { name: 'id', dataType: 'integer', notNull: true, identity: 'a', generated: '' },
        { name: 'email', dataType: 'character varying(128)', notNull: true, generated: '', defaultExpr: "'unknown'::character varying", comment: '登录邮箱' },
        { name: 'full', dataType: 'text', notNull: false, generated: 's', defaultExpr: "(email || '!')" },
      ],
      constraints: [
        { name: 'users_pkey', contype: 'p', def: 'PRIMARY KEY (id)' },
        { name: 'users_org_fkey', contype: 'f', def: 'FOREIGN KEY (org_id) REFERENCES orgs(id)' },
      ],
      indexes: [
        { name: 'users_pkey', def: 'CREATE UNIQUE INDEX users_pkey ON public.users USING btree (id)' },
        { name: 'idx_users_email', def: 'CREATE INDEX idx_users_email ON public.users USING btree (email)' },
      ],
    })
    expect(out).toContain('CREATE TABLE "public"."users" (')
    expect(out).toContain('"id" integer GENERATED ALWAYS AS IDENTITY NOT NULL')
    expect(out).toContain('"email" character varying(128) DEFAULT \'unknown\'::character varying NOT NULL')
    expect(out).toContain('"full" text GENERATED ALWAYS AS ((email || \'!\')) STORED')
    expect(out).toContain('CONSTRAINT "users_pkey" PRIMARY KEY (id)')
    expect(out).toContain('ALTER TABLE "public"."users" ADD CONSTRAINT "users_org_fkey" FOREIGN KEY (org_id) REFERENCES orgs(id);')
    expect(out).toContain('CREATE INDEX idx_users_email ON public.users USING btree (email);')
    expect(out).not.toContain('CREATE UNIQUE INDEX users_pkey')
    expect(out).toContain("COMMENT ON TABLE \"public\".\"users\" IS 'user''s table';")
    expect(out).toContain("COMMENT ON COLUMN \"public\".\"users\".\"email\" IS '登录邮箱';")
  })

  it('emits CREATE OR REPLACE VIEW for views', () => {
    const out = formatPostgresDdl({
      schema: 'cw_iam', table: 'v_active_users', relkind: 'v', viewDef: 'SELECT id, email FROM users;',
      columns: [], constraints: [], indexes: [],
    })
    expect(out).toContain('CREATE OR REPLACE VIEW "cw_iam"."v_active_users" AS')
    expect(out).toContain('SELECT id, email FROM users;')
    expect(out).not.toContain('CREATE TABLE')
  })

  it('uses the driver dialect label in headers instead of hard-coded PostgreSQL', () => {
    const table = formatPostgresDdl({
      schema: 'public', table: 'users', relkind: 'r', dialectLabel: 'Kingbase',
      columns: [{ name: 'id', dataType: 'integer', notNull: true }],
      constraints: [], indexes: [],
    })
    expect(table).toContain('-- Kingbase · public.users')
    expect(table).not.toContain('-- PostgreSQL')
    const view = formatPostgresDdl({
      schema: 'public', table: 'v_users', relkind: 'v', viewDef: 'SELECT 1;',
      columns: [], constraints: [], indexes: [], dialectLabel: 'openGauss',
    })
    expect(view).toContain('-- openGauss · public.v_users')
    expect(view).not.toContain('-- PostgreSQL')
  })
})

describe('Redis key structure formatting', () => {
  it('escapes quotes, backslashes and newlines', () => {
    expect(redisQuote('a"b\\c\nd')).toBe('"a\\"b\\\\c\\nd"')
  })

  it('generates SET/EXPIRE for string keys', () => {
    const out = formatRedisKeyDdl({
      key: 'sess:1', db: 'db0', type: 'string', ttl: 3600, encoding: 'embstr', size: 5,
      sample: [{ value: 'hello' }],
    })
    expect(out).toContain('-- Redis · db0 · sess:1')
    expect(out).toContain('TTL: 3600s')
    expect(out).toContain('SET "sess:1" "hello";')
    expect(out).toContain('EXPIRE "sess:1" 3600;')
  })

  it('generates HSET / ZADD with sampled members', () => {
    const hash = formatRedisKeyDdl({
      key: 'user:1', db: 'db0', type: 'hash', ttl: -1, sample: [{ label: 'name', value: 'Ada' }],
    })
    expect(hash).toContain('HSET "user:1" "name" "Ada";')
    expect(hash).toContain('TTL: 永久')
    expect(hash).not.toContain('EXPIRE')

    const zset = formatRedisKeyDdl({
      key: 'rank', db: 'db0', type: 'zset', ttl: 60, sample: [{ score: '99.5', value: 'u1' }],
    })
    expect(zset).toContain('ZADD "rank" 99.5 "u1";')
  })
})
