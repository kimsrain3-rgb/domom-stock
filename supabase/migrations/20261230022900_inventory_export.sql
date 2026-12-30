-- Export current inventory and its ledger together, without exposing account data.
create or replace function public.export_inventory_backup(p_token uuid)
returns jsonb language plpgsql stable security invoker
set search_path = pg_catalog, public, pg_temp as $$
begin
  if (public.verify_token(p_token) ->> 'role') is distinct from 'admin' then
    raise exception '관리자로 다시 로그인해 주세요.' using errcode = '42501';
  end if;
  return jsonb_build_object(
    'format', 'domom-stock/v1',
    'exported_at', statement_timestamp(),
    'stock', coalesce((
      select jsonb_agg(to_jsonb(s) order by s.no)
      from (select no, name_en, name_ko, stock, safe_stock, total_in, total_out, status
            from public.stock) s
    ), '[]'::jsonb),
    'history', coalesce((
      select jsonb_agg(to_jsonb(h) order by h.id::bigint)
      from (select id::text as id, date, color_no, color_name, type, quantity, memo, user_id, created_at
            from public.history) h
    ), '[]'::jsonb)
  );
end;
$$;
revoke all on function public.export_inventory_backup(uuid) from public;
grant execute on function public.export_inventory_backup(uuid) to anon, authenticated;
notify pgrst, 'reload schema';
