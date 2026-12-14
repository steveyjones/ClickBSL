-- 14 Dec 2026 (Steve): the manager-email check is off for the first AtW batch only ("just for this send").
-- Check back on; invoices created before finance.atw_manager_email_exempt_before (2026-12-12) skip it.
update app_settings set value = value || '{"atw_require_manager_email": true, "atw_manager_email_exempt_before": "2026-12-12T00:00:00Z"}'::jsonb, updated_at = now() where key = 'finance';
do $$
declare src text;
begin
  select pg_get_functiondef('private.atw_invoice_issues(uuid)'::regprocedure) into src;
  src := replace(src,
    $r$if coalesce((select (value->>'atw_require_manager_email')::boolean from app_settings where key = 'finance'), true) and$r$,
    $r$if coalesce((select (value->>'atw_require_manager_email')::boolean from app_settings where key = 'finance'), true)
     and i.created_at >= coalesce((select (value->>'atw_manager_email_exempt_before')::timestamptz from app_settings where key = 'finance'), '-infinity') and$r$);
  execute src;
end $$;
update invoices i set check_issues = private.atw_invoice_issues(i.id), checked_at = now() where i.payer_kind = 'atw' and i.status = 'draft';
