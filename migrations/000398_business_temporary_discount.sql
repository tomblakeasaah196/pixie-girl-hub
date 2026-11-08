-- ============================================================
-- MIGRATION 000398 — Temporary discount on USD selling prices
-- Pixie Girl Hub · Catalogue → Styled tab (owner directive, Nov 2026)
--
-- Applies template 000102 to the EXISTING brand schemas. Run as a DO block
-- over both brands rather than a bare template echo, matching 000397: the
-- template is skipped by repair-business-schema.js once its sentinel table
-- exists, so this file is what actually lands the table on a live box.
--
-- Owner's words that shaped it: "pick a period, then percentage or amount
-- reduction... using the exchange rate in config... revert at the end of the
-- period." No approval step — a discount is a merchandising action, gated by
-- catalogue:edit on the route.
--
-- Idempotent: CREATE TABLE / INDEX IF NOT EXISTS, and the trigger is dropped
-- before it is recreated.
-- ============================================================

DO $$
DECLARE
  v_schema TEXT;
BEGIN
  FOREACH v_schema IN ARRAY ARRAY['pixiegirl','faitlynhair'] LOOP
    -- Skip a brand whose catalogue hasn't been bootstrapped yet; bootstrap
    -- renders template 000102 for it directly.
    IF NOT EXISTS (
      SELECT 1 FROM information_schema.tables
       WHERE table_schema = v_schema AND table_name = 'styled_products'
    ) THEN
      RAISE NOTICE 'Skipping % — catalogue not bootstrapped yet', v_schema;
      CONTINUE;
    END IF;

    EXECUTE format($sql$
      -- ── The discount runs ──────────────────────────────────
      CREATE TABLE IF NOT EXISTS %1$I.catalogue_temporary_discounts (
        discount_id     UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
        discount_type   TEXT          NOT NULL
                          CHECK (discount_type IN ('percentage','amount')),
        value           NUMERIC(14,2) NOT NULL CHECK (value > 0),
        rounding        TEXT          NOT NULL DEFAULT 'exact'
                          CHECK (rounding IN ('exact','whole','ninety_nine')),
        fx_rate         NUMERIC(14,4) NOT NULL CHECK (fx_rate > 0),
        scope           JSONB         NOT NULL DEFAULT '{}'::jsonb,
        styled_ids      UUID[],
        period_start    TIMESTAMPTZ   NOT NULL,
        period_end      TIMESTAMPTZ   NOT NULL,
        CHECK (period_end > period_start),
        rows_changed    INTEGER       NOT NULL DEFAULT 0,
        snapshot        JSONB         NOT NULL DEFAULT '[]'::jsonb,
        counts          JSONB         NOT NULL DEFAULT '{}'::jsonb,
        status          TEXT          NOT NULL DEFAULT 'active'
                          CHECK (status IN ('active','ended','undone')),
        revert_reason   TEXT          CHECK (revert_reason IN ('expired','manual')),
        reverted_at     TIMESTAMPTZ,
        reverted_by     UUID          REFERENCES shared.users (user_id) ON DELETE SET NULL,
        applied_by      UUID          REFERENCES shared.users (user_id) ON DELETE SET NULL,
        applied_at      TIMESTAMPTZ   NOT NULL DEFAULT now(),
        updated_at      TIMESTAMPTZ   NOT NULL DEFAULT now()
      )
    $sql$, v_schema);

    -- Trigger must be dropped first: CREATE TRIGGER has no IF NOT EXISTS and
    -- re-running this file is part of the deploy.
    EXECUTE format(
      'DROP TRIGGER IF EXISTS trg_%1$s_temporary_discounts_updated_at ON %1$I.catalogue_temporary_discounts',
      v_schema
    );
    EXECUTE format($sql$
      CREATE TRIGGER trg_%1$s_temporary_discounts_updated_at
        BEFORE UPDATE ON %1$I.catalogue_temporary_discounts
        FOR EACH ROW EXECUTE FUNCTION shared.fn_set_updated_at()
    $sql$, v_schema);

    -- One live discount per brand; history accumulates freely.
    EXECUTE format($sql$
      CREATE UNIQUE INDEX IF NOT EXISTS uq_%1$s_temporary_discounts_active
        ON %1$I.catalogue_temporary_discounts ((status))
        WHERE status = 'active'
    $sql$, v_schema);

    EXECUTE format($sql$
      CREATE INDEX IF NOT EXISTS idx_%1$s_temporary_discounts_applied
        ON %1$I.catalogue_temporary_discounts (applied_at DESC)
    $sql$, v_schema);

    -- The cron sweep's query: active discounts whose window has closed.
    EXECUTE format($sql$
      CREATE INDEX IF NOT EXISTS idx_%1$s_temporary_discounts_due
        ON %1$I.catalogue_temporary_discounts (period_end)
        WHERE status = 'active'
    $sql$, v_schema);

    RAISE NOTICE 'Temporary discounts ready on %', v_schema;
  END LOOP;
END $$;

-- ============================================================
-- Verify
--   SELECT to_regclass('pixiegirl.catalogue_temporary_discounts'),
--          to_regclass('faitlynhair.catalogue_temporary_discounts');
--   SELECT count(*) FROM pixiegirl.catalogue_temporary_discounts WHERE status = 'active';  -- 0
-- ============================================================
