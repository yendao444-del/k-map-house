-- A trusted-device session must re-confirm before sensitive writes. Until now
-- only a password confirmation counted there, so a fresh Authenticator/email
-- step-up inside that same session was ignored. Accept either proof, with the
-- same recency window that normal sessions use.
begin;

do $migration$
declare def text; old_branch text; new_branch text;
begin
  def := pg_get_functiondef('management_security.session_access_allowed(boolean)'::regprocedure);
  old_branch := $old$  if management_security.dev_device_at(uid,sid) is not null then
    return not p_sensitive or coalesce(s.password_confirmed_at>clock_timestamp()-interval '5 minutes'
      and s.password_confirmation_ip=s.ip_hash and s.password_confirmation_agent=s.agent_hash,false);
  end if;$old$;
  new_branch := $new$  if management_security.dev_device_at(uid,sid) is not null then
    factor_time:=greatest(coalesce(management_security.mfa_at(uid,sid),'epoch'::timestamptz),coalesce(management_security.email_factor_at(uid,sid),'epoch'::timestamptz));
    return not p_sensitive
      or factor_time>clock_timestamp()-(select make_interval(secs=>recent_seconds) from management_security.settings)
      or coalesce(s.password_confirmed_at>clock_timestamp()-interval '5 minutes'
      and s.password_confirmation_ip=s.ip_hash and s.password_confirmation_agent=s.agent_hash,false);
  end if;$new$;
  if position(new_branch in def) > 0 then return; end if;
  if position(old_branch in def) = 0 then
    raise exception 'Unexpected management_security.session_access_allowed definition';
  end if;
  execute replace(def, old_branch, new_branch);
end $migration$;

revoke all on function management_security.session_access_allowed(boolean) from public, anon, authenticated;

commit;
