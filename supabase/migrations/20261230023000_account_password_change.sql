-- Only function definitions and an initially empty approval table. No account migration.
create schema if not exists domom_private;
revoke all on schema domom_private from public, anon, authenticated;
grant usage on schema domom_private to anon, authenticated;

create table if not exists domom_private.password_approvals (
  request_id text primary key check (request_id ~ '^[0-9a-f]{64}$'),
  expires_at timestamptz not null
);
alter table domom_private.password_approvals enable row level security;
revoke all on domom_private.password_approvals from public, anon, authenticated;

-- Only the project owner in SQL Editor may approve the displayed public fingerprint.
create or replace function domom_private.approve_password_change(p_request_id text)
returns timestamptz language plpgsql security invoker set search_path = '' as $$
declare
  deadline timestamptz := clock_timestamp() + interval '30 minutes';
begin
  delete from domom_private.password_approvals where expires_at <= clock_timestamp();
  insert into domom_private.password_approvals (request_id, expires_at)
    values (p_request_id, deadline)
    on conflict (request_id) do update set expires_at = excluded.expires_at;
  return deadline;
end;
$$;
revoke all on function domom_private.approve_password_change(text) from public, anon, authenticated;

-- Support existing accounts until the account holder explicitly changes their password.
create or replace function domom_private.password_matches(u public.users, pw text)
returns boolean language plpgsql security invoker set search_path = '' as $$
begin
  if pw is null or pw = '' or u.pw_hash is null then return false; end if;
  if u.pw_hash like '$2%' then
    if octet_length(pw) > 72 then return false; end if;
    return extensions.crypt(pw, u.pw_hash) is not distinct from u.pw_hash;
  end if;
  return encode(extensions.digest(u.salt || pw, 'sha256'), 'hex') is not distinct from u.pw_hash;
end;
$$;
revoke all on function domom_private.password_matches(public.users,text) from public, anon, authenticated;

create or replace function domom_private.check_new_password(pw text)
returns void language plpgsql security invoker set search_path = '' as $$
begin
  if pw is null or char_length(pw) < 12 or pw !~ '[^[:space:]]' or octet_length(pw) > 72 then
    raise exception '새 비밀번호는 공백만 사용하지 말고 12자 이상, 72바이트 이하로 입력해 주세요.';
  end if;
end;
$$;
revoke all on function domom_private.check_new_password(text) from public, anon, authenticated;

-- Lock the user through session creation so an old login cannot race a password change.
create or replace function domom_private.do_login(p_id text, p_pw text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  u public.users%rowtype;
  new_token uuid;
begin
  select * into u from public.users where id = p_id for share;
  if not found or not domom_private.password_matches(u, p_pw) then
    raise exception '아이디 또는 비밀번호가 틀렸습니다.';
  end if;
  insert into public.sessions (user_id,role,name)
    values (u.id,u.role,u.name) returning token into new_token;
  return jsonb_build_object('token',new_token,'role',u.role,'name',u.name);
end;
$$;

-- Pin the account to a fresh credential check. A session or editable browser role alone is insufficient.
create or replace function domom_private.change_my_password(
  p_id text, p_current_pw text, p_new_pw text, p_proof text
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  u public.users%rowtype;
  fingerprint text;
  new_salt text;
begin
  select * into u from public.users where id = p_id for update;
  if not found or not domom_private.password_matches(u, p_current_pw) then
    return jsonb_build_object('error','credentials');
  end if;
  perform domom_private.check_new_password(p_new_pw);
  if p_current_pw = p_new_pw then return jsonb_build_object('error','same'); end if;

  -- Legacy admin secrets may have been disclosed. Only this exact form and account can use the approval.
  if u.role = 'admin' and u.pw_hash not like '$2%' then
    if p_proof is null or p_proof !~ '^[0-9a-f]{64}$' then
      return jsonb_build_object('error','approval');
    end if;
    fingerprint := encode(sha256(convert_to(p_proof || ':' || u.id, 'UTF8')), 'hex');
    delete from domom_private.password_approvals
      where request_id = fingerprint and expires_at > clock_timestamp();
    if not found then return jsonb_build_object('error','approval'); end if;
  end if;

  new_salt := extensions.gen_salt('bf', 11);
  update public.users set salt = new_salt, pw_hash = extensions.crypt(p_new_pw,new_salt)
    where id = u.id;
  delete from public.sessions where user_id = u.id;
  return jsonb_build_object('success',true);
end;
$$;

create or replace function public.change_my_password(
  p_id text, p_current_pw text, p_new_pw text, p_proof text
) returns jsonb language sql security invoker set search_path = '' as $$
  select domom_private.change_my_password(p_id,p_current_pw,p_new_pw,p_proof);
$$;

create or replace function domom_private.approval_expiry(p_request_id text)
returns timestamptz language sql security definer set search_path = '' as $$
  select expires_at from domom_private.password_approvals
    where request_id = p_request_id and expires_at > clock_timestamp();
$$;
create or replace function public.password_approval_expiry(p_request_id text)
returns timestamptz language sql security invoker set search_path = '' as $$
  select domom_private.approval_expiry(p_request_id);
$$;

-- Newly created accounts start with bcrypt and don't need the legacy approval step.
create or replace function domom_private.create_user(p_token uuid, p_user_id text, p_pw text, p_name text, p_role text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  new_salt text;
begin
  if not exists (
    select 1 from public.sessions s join public.users u on u.id = s.user_id
    where s.token = p_token and s.expires_at > clock_timestamp() and s.role = 'admin' and u.role = 'admin'
  ) then raise exception '유효한 관리자 세션이 필요합니다.'; end if;
  if p_role is null or p_role not in ('admin','staff') then raise exception '역할을 확인해 주세요.'; end if;
  perform domom_private.check_new_password(p_pw);
  new_salt := extensions.gen_salt('bf', 11);
  insert into public.users (id,pw_hash,salt,name,role,created)
    values (p_user_id,extensions.crypt(p_pw,new_salt),new_salt,p_name,p_role,current_date);
  return jsonb_build_object('success',true);
end;
$$;

create or replace function public.do_login(p_id text, p_pw text)
returns jsonb language sql security invoker set search_path = '' as $$
  select domom_private.do_login(p_id,p_pw);
$$;
create or replace function public.create_user(p_token uuid, p_user_id text, p_pw text, p_name text, p_role text default 'staff')
returns jsonb language sql security invoker set search_path = '' as $$
  select domom_private.create_user(p_token,p_user_id,p_pw,p_name,p_role);
$$;

revoke all on function domom_private.change_my_password(text,text,text,text),
  domom_private.do_login(text,text), domom_private.create_user(uuid,text,text,text,text),
  domom_private.approval_expiry(text), public.change_my_password(text,text,text,text),
  public.password_approval_expiry(text), public.do_login(text,text),
  public.create_user(uuid,text,text,text,text) from public;
grant execute on function domom_private.change_my_password(text,text,text,text),
  domom_private.do_login(text,text), domom_private.create_user(uuid,text,text,text,text),
  domom_private.approval_expiry(text), public.change_my_password(text,text,text,text),
  public.password_approval_expiry(text), public.do_login(text,text),
  public.create_user(uuid,text,text,text,text) to anon, authenticated;
notify pgrst, 'reload schema';
