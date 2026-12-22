-- 14 Dec 2026 (Steve): stop holding AtW invoices that have no manager email, for now.
-- Switch: app_settings 'finance' -> atw_require_manager_email (false = off). Set it to true to turn the check back on,
-- then re-check drafts: update invoices set check_issues = private.atw_invoice_issues(id), checked_at = now() where payer_kind='atw' and status='draft';
update app_settings set value = value || '{"atw_require_manager_email": false}'::jsonb, updated_at = now() where key = 'finance';
do $$
declare src text;
begin
  select pg_get_functiondef('private.atw_invoice_issues(uuid)'::regprocedure) into src;
  src := replace(src,
    $r$if coalesce(trim(f.manager_email), '') = '' then$r$,
    $r$if coalesce((select (value->>'atw_require_manager_email')::boolean from app_settings where key = 'finance'), true) and coalesce(trim(f.manager_email), '') = '' then$r$);
  execute src;
end $$;
update invoices i set check_issues = private.atw_invoice_issues(i.id), checked_at = now() where i.payer_kind = 'atw' and i.status = 'draft';
