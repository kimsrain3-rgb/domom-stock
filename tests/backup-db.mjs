import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
const db = new PGlite();
try {
  await db.exec(`create role anon;create role authenticated;
create table users(id text, role text);create table sessions(token uuid,role text,expires_at timestamptz);
create table stock(no int,name_en text,name_ko text,stock int,safe_stock int,total_in int,total_out int,status text);
create table history(id bigint,date date,color_no integer,color_name text,type text,quantity int,memo text,user_id text,created_at timestamptz);
grant select on stock,history to anon;
insert into stock select i,'test','샘플',0,1,2,2,'정상' from generate_series(1,23) i;
insert into history select 9007199254740992+i,current_date,1,'샘플','입고',1,'','담당자',now() from generate_series(1,1001) i;
create function public.verify_token(p_token uuid) returns jsonb language plpgsql security definer as $$
declare v_session record;
begin
select * into v_session from sessions where token=p_token and expires_at>now();
if not found then return jsonb_build_object('error','expired');end if;
return jsonb_build_object('role',v_session.role);
end;$$;`);
  const who = [randomUUID(), randomUUID(), randomUUID()];
  await db.query(
    "insert into sessions values($1,'admin',now()+interval '1 hour'),($2,'staff',now()+interval '1 hour'),($3,'admin',now()-interval '1 hour')",
    who,
  );
  await db.exec(
    readFileSync(
      new URL('../supabase/migrations/20261230022900_inventory_export.sql', import.meta.url),
      'utf8',
    ),
  );
  await db.exec('set role anon');
  const download = async (token) =>
    (await db.query('select public.export_inventory_backup($1) as data', [token])).rows[0].data;
  for (const id of [null, randomUUID(), ...who.slice(1)])
    await assert.rejects(() => download(id), /관리자/);
  const result = await download(who[0]);
  assert.equal(result.stock.length, 23);
  assert.equal(result.history.length, 1001);
  assert.equal(result.history[0].id, '9007199254740993');
  assert.deepEqual(Object.keys(result).sort(), ['exported_at', 'format', 'history', 'stock']);
  console.log(
    'PASS: read-only inventory export, 1001 records, exact bigint, staff, missing and expired session denied.',
  );
} finally {
  await db.close();
}
