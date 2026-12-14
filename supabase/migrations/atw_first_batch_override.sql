-- 14 Dec 2026 (Steve): lift every AtW check for this batch only; all checks apply again from the next run.
-- Uses the existing per-invoice finance override (check_override) on the 47 drafts in the CRM today,
-- and removes the earlier manager-email exemption so later batches get every check.
update app_settings set value = value - 'atw_manager_email_exempt_before' || '{"atw_require_manager_email": true}'::jsonb, updated_at = now() where key = 'finance';
insert into settings_history(key, old_value, new_value)
  select 'atw_check_override:' || id, jsonb_build_object('issues', private.atw_invoice_issues(id)),
         jsonb_build_object('reason', 'Steve 14 Dec 2026: first batch only, all checks lifted', 'payer', payer_name)
  from invoices where payer_kind = 'atw' and status = 'draft';
update invoices set check_override = 'Steve 14 Dec 2026: first batch only, all checks lifted', check_issues = private.atw_invoice_issues(id), checked_at = now()
  where payer_kind = 'atw' and status = 'draft';
