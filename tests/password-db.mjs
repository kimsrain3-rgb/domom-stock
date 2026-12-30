import { PGlite } from '@electric-sql/pglite';
import { pgcrypto } from '@electric-sql/pglite/contrib/pgcrypto';
import { readFileSync } from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import assert from 'node:assert/strict';
const db = new PGlite({ extensions: { pgcrypto } });
const migration = readFileSync(
  new URL('../supabase/migrations/20261230023000_account_password_change.sql', import.meta.url),
  'utf8',
);
const one = async (query, params = []) => Object.values((await db.query(query, params)).rows[0])[0];
const rand = () => randomBytes(32).toString('hex');
const old = rand(),
  newer = rand().slice(0, 8),
  proof = rand(),
  other = rand();
const fingerprint = createHash('sha256')
  .update(proof + ':owner')
  .digest('hex');
try {
  await db.exec(`create role anon; create role authenticated; create schema extensions;
 create extension pgcrypto schema extensions;
 create table public.users(id text primary key,pw_hash text not null,salt text not null,name text,role text not null,created date);
 create table public.sessions(token uuid primary key default gen_random_uuid(),user_id text references public.users(id),role text,name text,expires_at timestamptz default now()+interval '1 hour');
 alter table public.users enable row level security;
 alter table public.sessions enable row level security;`);
  await db.exec(migration);
  await db.exec(migration);
  await db.query(
    "insert into users(id,name,role,pw_hash,salt) select v,v,r,encode(extensions.digest('test'||$1,'sha256'),'hex'),'test' from (values ('owner','admin'),('other','admin'),('employee','staff')) x(v,r)",
    [old],
  );
  const login = (id, pw) => one('select public.do_login($1,$2)', [id, pw]);
  const change = (id, pw, newpw, proof) =>
    one('select public.change_my_password($1,$2,$3,$4)', [id, pw, newpw, proof]);
  const approve = () => one('select domom_private.approve_password_change($1)', [fingerprint]);
  const expiry = () => one('select public.password_approval_expiry($1)', [fingerprint]);
  await db.exec('set role anon');
  await assert.rejects(approve, /permission denied/);
  await assert.rejects(() => one('select * from domom_private.password_approvals'), /permission denied/);
  await assert.rejects(() => login('owner', null), /틀렸/);
  await assert.rejects(() => login('owner', other), /틀렸/);
  const original = await login('owner', old);
  await login('owner', old);
  await login('other', old);
  assert.equal((await change('owner', null, newer, proof)).error, 'credentials');
  assert.equal((await change('owner', old, newer, null)).error, 'approval');
  await db.exec('reset role');
  await approve();
  await db.exec(
    "update domom_private.password_approvals set expires_at=now()-interval '1 minute';set role anon",
  );
  assert.equal(await expiry(), null);
  assert.equal((await change('owner', old, newer, proof)).error, 'approval');
  await db.exec('reset role');
  await approve();
  await db.exec('set role anon');
  assert.ok(await expiry());
  assert.equal((await change('other', old, newer, proof)).error, 'approval');
  assert.equal((await change('owner', old, newer, other)).error, 'approval');
  assert.equal((await change('owner', other, newer, proof)).error, 'credentials');
  assert.equal((await change('owner', old, old, proof)).error, 'same');
  for (const invalid of ['', null, 'A'.repeat(7), '한'.repeat(25), ' '.repeat(15)])
    await assert.rejects(() => change('owner', old, invalid, proof), /8자/);
  assert.equal(newer.length, 8);
  assert.ok((await change('owner', old, newer, proof)).success);
  assert.equal(await expiry(), null);
  await assert.rejects(() => login('owner', old), /틀렸/);
  await assert.rejects(() => login('owner', null), /틀렸/);
  await db.exec('reset role');
  assert.equal(await one("select count(*)::int from sessions where user_id='owner'"), 0);
  assert.equal(await one("select count(*)::int from sessions where user_id='other'"), 1);
  await db.exec('set role anon');
  const fresh = await login('owner', newer);
  assert.equal(fresh.role, 'admin');
  await assert.rejects(
    () => one("select public.create_user($1,'new',$2,'Staff','staff')", [original.token, other]),
    /관리자/,
  );
  const create = pw => one("select public.create_user($1,'new',$2,'Staff','staff')", [fresh.token, pw]);
  await assert.rejects(() => create(other.slice(0, 7)), /8자/);
  assert.ok((await create(other.slice(0, 8))).success);
  assert.equal((await login('new', other.slice(0, 8))).role, 'staff');
  assert.ok((await change('owner', newer, other, null)).success);
  assert.equal((await login('owner', other)).role, 'admin');
  assert.ok((await change('employee', old, newer, null)).success);
  assert.equal((await login('employee', newer)).role, 'staff');
  console.log(
    'PASS: 7 rejected, 8 accepted, permissions, sign-in, null/invalid inputs, expired and wrong proof, identity binding, single use, session revocation, bcrypt, subsequent password change, unrelated accounts, new staff.',
  );
} catch (e) {
  console.error(
    e.message.slice(0, 140),
    e.where?.slice(0, 200),
    e.stack
      ?.split('\n')
      .filter((l) => l.includes('test-db'))
      .slice(-2),
  );
  process.exitCode = 1;
} finally {
  await db.close();
}
