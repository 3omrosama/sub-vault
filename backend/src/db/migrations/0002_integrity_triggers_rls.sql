-- 1. Cross-module composite foreign key connecting renewal_events to payment_records within the same workspace
ALTER TABLE "renewal_events"
  ADD CONSTRAINT "fk_renewal_events_payment_ws"
  FOREIGN KEY ("payment_record_id", "workspace_id")
  REFERENCES "public"."payment_records"("id", "workspace_id")
  ON DELETE RESTRICT ON UPDATE NO ACTION;
--> statement-breakpoint

-- 2. Historical FX non-overlapping effective date range constraint (requires btree_gist)
ALTER TABLE "workspace_exchange_rate_history"
  ADD CONSTRAINT "excl_fx_history_no_overlap"
  EXCLUDE USING gist (
    "workspace_id" WITH =,
    "currency" WITH =,
    daterange("effective_from", COALESCE("effective_to", 'infinity'::date), '[)') WITH &&
  );
--> statement-breakpoint

-- 3. Automatic updated_at maintenance trigger function
CREATE OR REPLACE FUNCTION subvault_touch_updated_at()
RETURNS TRIGGER AS $$
BEGIN
  NEW.updated_at = now();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint

-- 4. Immutable payment_records ledger trigger (original currency, amounts, dates, and FX snapshots cannot be mutated; rows cannot be deleted)
CREATE OR REPLACE FUNCTION subvault_enforce_payment_records_immutability()
RETURNS TRIGGER AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'payment_records are immutable and cannot be deleted; mark status as Refunded or Voided instead.'
      USING ERRCODE = 'restrict_violation';
  END IF;

  IF NEW.workspace_id IS DISTINCT FROM OLD.workspace_id
     OR NEW.currency IS DISTINCT FROM OLD.currency
     OR NEW.amount IS DISTINCT FROM OLD.amount
     OR NEW.tax_and_fees IS DISTINCT FROM OLD.tax_and_fees
     OR NEW.paid_date IS DISTINCT FROM OLD.paid_date
     OR NEW.period_start IS DISTINCT FROM OLD.period_start
     OR NEW.period_end IS DISTINCT FROM OLD.period_end
     OR NEW.subscription_name_snapshot IS DISTINCT FROM OLD.subscription_name_snapshot
     OR NEW.fx_base_currency_snapshot IS DISTINCT FROM OLD.fx_base_currency_snapshot
     OR NEW.fx_rate_to_base_snapshot IS DISTINCT FROM OLD.fx_rate_to_base_snapshot
     OR NEW.fx_rate_effective_date IS DISTINCT FROM OLD.fx_rate_effective_date
     OR NEW.base_amount_snapshot IS DISTINCT FROM OLD.base_amount_snapshot THEN
    RAISE EXCEPTION 'Original currency, amounts, dates, and historical FX snapshots on payment_records are permanently immutable.'
      USING ERRCODE = 'check_violation';
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint

CREATE TRIGGER trg_payment_records_immutable
  BEFORE UPDATE OR DELETE ON "payment_records"
  FOR EACH ROW
  EXECUTE FUNCTION subvault_enforce_payment_records_immutability();
--> statement-breakpoint

-- 5. Immutable currency trigger on financial_obligations
CREATE OR REPLACE FUNCTION subvault_enforce_obligation_currency_immutability()
RETURNS TRIGGER AS $$
BEGIN
  IF NEW.currency IS DISTINCT FROM OLD.currency OR NEW.workspace_id IS DISTINCT FROM OLD.workspace_id THEN
    RAISE EXCEPTION 'Original currency and workspace_id on financial_obligations are permanently immutable.'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint

CREATE TRIGGER trg_financial_obligations_currency_immutable
  BEFORE UPDATE ON "financial_obligations"
  FOR EACH ROW
  EXECUTE FUNCTION subvault_enforce_obligation_currency_immutability();
--> statement-breakpoint

-- 6. Strict append-only immutability trigger for audit_logs and secret_access_logs
CREATE OR REPLACE FUNCTION subvault_enforce_append_only_log()
RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION '% is append-only and cannot be modified or deleted.', TG_TABLE_NAME
    USING ERRCODE = 'restrict_violation';
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint

CREATE TRIGGER trg_audit_logs_append_only
  BEFORE UPDATE OR DELETE ON "audit_logs"
  FOR EACH ROW
  EXECUTE FUNCTION subvault_enforce_append_only_log();
--> statement-breakpoint

CREATE TRIGGER trg_secret_access_logs_append_only
  BEFORE UPDATE OR DELETE ON "secret_access_logs"
  FOR EACH ROW
  EXECUTE FUNCTION subvault_enforce_append_only_log();
--> statement-breakpoint

-- 7. Protect system default categories from deletion
CREATE OR REPLACE FUNCTION subvault_protect_default_categories()
RETURNS TRIGGER AS $$
BEGIN
  IF OLD.is_default = true THEN
    RAISE EXCEPTION 'System default categories cannot be deleted.'
      USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN OLD;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint

CREATE TRIGGER trg_categories_protect_default
  BEFORE DELETE ON "categories"
  FOR EACH ROW
  EXECUTE FUNCTION subvault_protect_default_categories();
--> statement-breakpoint

-- 8. Attach updated_at triggers to mutable tables
DO $$
DECLARE
  tbl TEXT;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'users', 'organizations', 'workspaces', 'categories', 'providers',
    'payment_methods', 'workspace_settings', 'subscriptions', 'assets',
    'asset_ip_addresses', 'expected_expense_schedules', 'financial_obligations',
    'secret_entries', 'workspace_notification_channels', 'notification_deliveries'
  ]
  LOOP
    EXECUTE format(
      'CREATE TRIGGER trg_%I_touch_updated_at BEFORE UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION subvault_touch_updated_at();',
      tbl, tbl
    );
  END LOOP;
END $$;
--> statement-breakpoint

-- 9. Fail-closed PostgreSQL Row-Level Security (RLS) across all workspace-scoped tables
DO $$
DECLARE
  tbl TEXT;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'categories', 'providers', 'payment_methods', 'workspace_settings',
    'subscriptions', 'renewal_events', 'assets', 'asset_domains',
    'asset_servers', 'asset_ssl_certificates', 'asset_other_items',
    'asset_ip_addresses', 'subscription_assets', 'asset_lifecycle_events',
    'workspace_exchange_rate_history', 'expected_expense_schedules',
    'financial_obligations', 'payment_records', 'invoice_attachments',
    'secret_entries', 'secret_versions', 'secret_access_logs',
    'notifications', 'workspace_notification_channels',
    'notification_deliveries', 'migration_imports'
  ]
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY;', tbl);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY;', tbl);
    EXECUTE format(
      'CREATE POLICY workspace_isolation ON %I USING (workspace_id = NULLIF(current_setting(''app.current_workspace_id'', true), '''')::uuid) WITH CHECK (workspace_id = NULLIF(current_setting(''app.current_workspace_id'', true), '''')::uuid);',
      tbl
    );
  END LOOP;
END $$;
--> statement-breakpoint

-- 10. Row-Level Security for audit_logs (supports both workspace-scoped logs and global auth events when explicitly enabled)
ALTER TABLE "audit_logs" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "audit_logs" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY audit_logs_workspace_isolation ON "audit_logs"
  USING (
    workspace_id = NULLIF(current_setting('app.current_workspace_id', true), '')::uuid
    OR (
      workspace_id IS NULL
      AND current_setting('app.allow_global_audit', true) = 'true'
    )
  )
  WITH CHECK (
    workspace_id = NULLIF(current_setting('app.current_workspace_id', true), '')::uuid
    OR (
      workspace_id IS NULL
      AND current_setting('app.allow_global_audit', true) = 'true'
    )
  );