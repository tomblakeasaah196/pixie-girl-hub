-- ============================================================
-- MIGRATION 000399 — Temporary discount v2: a REAL sale (₦ + $)
-- Pixie Girl Hub · Catalogue → Styled tab → Temporary discount
--
-- Applies template 000103 to the EXISTING brand schemas (same DO-block shape
-- as 000398 — the template is skipped by repair-business-schema.js once its
-- sentinel table exists, so this file is what lands it on a live box). See the
-- template header for the full why; in one line: the sale now lowers the
-- website + POS prices in ₦ AND $, starts on its start date, restores itself
-- edit-safely, prices bundles by the bundle block, and records what every
-- order saved.
--
-- ONE-OFF (owner decision): if a legacy USD-only sale is LIVE when this
-- deploys, its bundle prices are put back to their pre-sale USD now — bundles
-- are no longer discounted unless the owner says so in the bundle block — and
-- the bundles section is dropped from that run's snapshot so its eventual
-- restore cannot touch them a second time. Everything else about that run is
-- left to end normally.
--
-- Idempotent: IF NOT EXISTS everywhere, constraints dropped before re-adding,
-- and the legacy bundle restore only matches a run that still carries a
-- bundles section (it removes it).
-- ============================================================

DO $$
DECLARE
  v_schema TEXT;
  v_restored INTEGER;
BEGIN
  FOREACH v_schema IN ARRAY ARRAY['pixiegirl','faitlynhair'] LOOP
    -- 000398 creates the run table; a brand without it isn't bootstrapped yet
    -- (bootstrap renders templates 000102 + 000103 for it directly).
    IF NOT EXISTS (
      SELECT 1 FROM information_schema.tables
       WHERE table_schema = v_schema
         AND table_name = 'catalogue_temporary_discounts'
    ) THEN
      RAISE NOTICE 'Skipping % — temporary discounts not installed yet', v_schema;
      CONTINUE;
    END IF;

    -- ── 1. Items table ─────────────────────────────────────
    EXECUTE format($sql$
      CREATE TABLE IF NOT EXISTS %1$I.catalogue_temporary_discount_items (
        discount_id   UUID     NOT NULL
                        REFERENCES %1$I.catalogue_temporary_discounts (discount_id)
                        ON DELETE CASCADE,
        section       TEXT     NOT NULL
                        CHECK (section IN ('variants','styled','styled_variants','bundles','services')),
        pk            UUID     NOT NULL,
        col           TEXT     NOT NULL,
        before_value  NUMERIC,
        after_value   NUMERIC,
        PRIMARY KEY (discount_id, section, pk, col)
      )
    $sql$, v_schema);
    EXECUTE format($sql$
      CREATE INDEX IF NOT EXISTS idx_%1$s_temp_discount_items_lookup
        ON %1$I.catalogue_temporary_discount_items (section, pk, col)
    $sql$, v_schema);

    -- ── 2. Run columns + constraints ───────────────────────
    EXECUTE format($sql$
      ALTER TABLE %1$I.catalogue_temporary_discounts
        ADD COLUMN IF NOT EXISTS snapshot_version  SMALLINT NOT NULL DEFAULT 1,
        ADD COLUMN IF NOT EXISTS started_at        TIMESTAMPTZ,
        ADD COLUMN IF NOT EXISTS bundle_mode       TEXT NOT NULL DEFAULT 'none',
        ADD COLUMN IF NOT EXISTS bundle_discount_type TEXT,
        ADD COLUMN IF NOT EXISTS bundle_value      NUMERIC(14,2),
        ADD COLUMN IF NOT EXISTS kept_edits        INTEGER NOT NULL DEFAULT 0,
        ADD COLUMN IF NOT EXISTS below_floor_count INTEGER NOT NULL DEFAULT 0
    $sql$, v_schema);
    EXECUTE format(
      'ALTER TABLE %1$I.catalogue_temporary_discounts ALTER COLUMN fx_rate DROP NOT NULL',
      v_schema
    );

    EXECUTE format(
      'ALTER TABLE %1$I.catalogue_temporary_discounts DROP CONSTRAINT IF EXISTS catalogue_temporary_discounts_status_check',
      v_schema
    );
    EXECUTE format($sql$
      ALTER TABLE %1$I.catalogue_temporary_discounts
        ADD CONSTRAINT catalogue_temporary_discounts_status_check
        CHECK (status IN ('scheduled','active','ended','undone'))
    $sql$, v_schema);

    EXECUTE format(
      'ALTER TABLE %1$I.catalogue_temporary_discounts DROP CONSTRAINT IF EXISTS catalogue_temporary_discounts_bundle_mode_check',
      v_schema
    );
    EXECUTE format($sql$
      ALTER TABLE %1$I.catalogue_temporary_discounts
        ADD CONSTRAINT catalogue_temporary_discounts_bundle_mode_check
        CHECK (bundle_mode IN ('none','same','own'))
    $sql$, v_schema);

    EXECUTE format(
      'ALTER TABLE %1$I.catalogue_temporary_discounts DROP CONSTRAINT IF EXISTS catalogue_temporary_discounts_bundle_own_check',
      v_schema
    );
    EXECUTE format($sql$
      ALTER TABLE %1$I.catalogue_temporary_discounts
        ADD CONSTRAINT catalogue_temporary_discounts_bundle_own_check
        CHECK (
          bundle_mode <> 'own'
          OR (bundle_discount_type IS NOT NULL
              AND bundle_value IS NOT NULL
              AND bundle_discount_type IN ('percentage','amount')
              AND bundle_value > 0
              AND (bundle_discount_type = 'amount' OR bundle_value < 100))
        )
    $sql$, v_schema);

    EXECUTE format($sql$
      CREATE UNIQUE INDEX IF NOT EXISTS uq_%1$s_temporary_discounts_open
        ON %1$I.catalogue_temporary_discounts ((status IN ('scheduled','active')))
        WHERE status IN ('scheduled','active')
    $sql$, v_schema);
    EXECUTE format($sql$
      CREATE INDEX IF NOT EXISTS idx_%1$s_temporary_discounts_starts
        ON %1$I.catalogue_temporary_discounts (period_start)
        WHERE status = 'scheduled'
    $sql$, v_schema);

    -- ── 3. Sale record on orders ───────────────────────────
    EXECUTE format($sql$
      ALTER TABLE %1$I.sales_orders
        ADD COLUMN IF NOT EXISTS temporary_discount_id UUID
          REFERENCES %1$I.catalogue_temporary_discounts (discount_id)
          ON DELETE SET NULL,
        ADD COLUMN IF NOT EXISTS sale_savings_ngn NUMERIC(14,2) NOT NULL DEFAULT 0
    $sql$, v_schema);
    EXECUTE format($sql$
      CREATE INDEX IF NOT EXISTS idx_%1$s_sales_orders_temp_discount
        ON %1$I.sales_orders (temporary_discount_id)
        WHERE temporary_discount_id IS NOT NULL
    $sql$, v_schema);
    EXECUTE format($sql$
      ALTER TABLE %1$I.sales_order_lines
        ADD COLUMN IF NOT EXISTS presale_unit_price_ngn NUMERIC(14,2),
        ADD COLUMN IF NOT EXISTS bundle_offer_id UUID
          REFERENCES %1$I.bundle_offers (bundle_id) ON DELETE SET NULL
    $sql$, v_schema);

    -- ── 4. ONE-OFF: a live legacy run gives its bundles back ──
    -- Restore each bundle's pre-sale USD price from the run's JSON snapshot…
    EXECUTE format($sql$
      UPDATE %1$I.bundle_offers b
         SET bundle_price_usd = (r->>'bundle_price_usd')::numeric
        FROM %1$I.catalogue_temporary_discounts d,
             jsonb_array_elements(d.snapshot) s,
             jsonb_array_elements(s->'rows') r
       WHERE d.status = 'active'
         AND d.snapshot_version = 1
         AND s->>'key' = 'bundles'
         AND b.bundle_id::text = r->>'pk'
    $sql$, v_schema);
    GET DIAGNOSTICS v_restored = ROW_COUNT;

    -- …then drop that section from the snapshot (and its counts), so the run's
    -- own end-of-sale restore can never write the bundles a second time.
    EXECUTE format($sql$
      UPDATE %1$I.catalogue_temporary_discounts d
         SET snapshot = x.rest,
             rows_changed = GREATEST(0, d.rows_changed - x.n),
             counts = jsonb_set(
                        jsonb_set(d.counts, '{bundles}', '0'::jsonb),
                        '{total}',
                        to_jsonb(GREATEST(0, COALESCE((d.counts->>'total')::int, 0) - x.n))
                      )
        FROM (
          SELECT d2.discount_id,
                 (SELECT COALESCE(jsonb_array_length(e->'rows'), 0)
                    FROM jsonb_array_elements(d2.snapshot) e
                   WHERE e->>'key' = 'bundles'
                   LIMIT 1) AS n,
                 COALESCE(
                   (SELECT jsonb_agg(e)
                      FROM jsonb_array_elements(d2.snapshot) e
                     WHERE e->>'key' IS DISTINCT FROM 'bundles'),
                   '[]'::jsonb
                 ) AS rest
            FROM %1$I.catalogue_temporary_discounts d2
           WHERE d2.status = 'active' AND d2.snapshot_version = 1
        ) x
       WHERE d.discount_id = x.discount_id
         AND x.n IS NOT NULL
    $sql$, v_schema);

    IF v_restored > 0 THEN
      RAISE NOTICE 'Restored % bundle price(s) from the live legacy sale on %', v_restored, v_schema;
    END IF;
    RAISE NOTICE 'Temporary discount v2 ready on %', v_schema;
  END LOOP;
END $$;

-- ============================================================
-- Verify
--   SELECT to_regclass('pixiegirl.catalogue_temporary_discount_items'),
--          to_regclass('faitlynhair.catalogue_temporary_discount_items');
--   SELECT discount_id, snapshot_version, status FROM pixiegirl.catalogue_temporary_discounts
--    WHERE status IN ('scheduled','active');
-- ============================================================
