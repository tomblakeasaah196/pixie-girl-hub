-- ============================================================
-- MIGRATION 000402 — Temporary discount: the SERVICES block
-- Pixie Girl Hub · Catalogue → Styled tab → Temporary discount
--
-- Applies template 000106 to the EXISTING brand schemas (same DO-block shape
-- as 000399). In one line: a sale no longer cuts services unless the owner
-- says so in the new Services block — services are the Service Catalogue
-- (shared.service_offerings) AND product variants of a product typed
-- 'service' (installation, maintenance).
--
-- ONE-OFF (owner decision, Dec 2026 — "I need this change in place right
-- away"): a v2 sale that is LIVE when this deploys gives its services back
-- NOW. Every service price that sale wrote goes back to its pre-sale ₦ / $
-- value — edit-safe, exactly like the end-of-sale restore: only while the
-- shelf still holds the sale's price (a price staff changed during the sale is
-- theirs and is kept). Those item rows are then removed from the run, so its
-- own end-of-sale restore can never write them a second time and no pre-sale
-- lookup treats a service as "on sale" any more. Products stay on sale until
-- the run's end date. Orders already placed are never repriced (house rule).
--
-- Idempotent: IF NOT EXISTS everywhere, constraints dropped before re-adding,
-- and the one-off only matches service items still on a live run (it removes
-- them).
-- ============================================================

DO $$
DECLARE
  v_schema   TEXT;
  v_col      TEXT;
  v_n        INTEGER;
  v_restored INTEGER;
  v_removed  INTEGER;
BEGIN
  -- The sale writes its own $ values (the exact pre-sale value on restore),
  -- so the "$ follows ₦" trigger (000401) stands aside for this transaction.
  PERFORM set_config('pgh.usd_explicit', 'on', true);

  FOREACH v_schema IN ARRAY ARRAY['pixiegirl','faitlynhair'] LOOP
    IF NOT EXISTS (
      SELECT 1 FROM information_schema.tables
       WHERE table_schema = v_schema
         AND table_name = 'catalogue_temporary_discounts'
    ) THEN
      RAISE NOTICE 'Skipping % — temporary discounts not installed yet', v_schema;
      CONTINUE;
    END IF;

    -- ── 1. Run columns + constraints (template 000106) ─────
    EXECUTE format($sql$
      ALTER TABLE %1$I.catalogue_temporary_discounts
        ADD COLUMN IF NOT EXISTS service_mode          TEXT NOT NULL DEFAULT 'none',
        ADD COLUMN IF NOT EXISTS service_discount_type TEXT,
        ADD COLUMN IF NOT EXISTS service_value         NUMERIC(14,2)
    $sql$, v_schema);

    EXECUTE format(
      'ALTER TABLE %1$I.catalogue_temporary_discounts DROP CONSTRAINT IF EXISTS catalogue_temporary_discounts_service_mode_check',
      v_schema
    );
    EXECUTE format($sql$
      ALTER TABLE %1$I.catalogue_temporary_discounts
        ADD CONSTRAINT catalogue_temporary_discounts_service_mode_check
        CHECK (service_mode IN ('none','same','own'))
    $sql$, v_schema);

    EXECUTE format(
      'ALTER TABLE %1$I.catalogue_temporary_discounts DROP CONSTRAINT IF EXISTS catalogue_temporary_discounts_service_own_check',
      v_schema
    );
    EXECUTE format($sql$
      ALTER TABLE %1$I.catalogue_temporary_discounts
        ADD CONSTRAINT catalogue_temporary_discounts_service_own_check
        CHECK (
          service_mode <> 'own'
          OR (service_discount_type IS NOT NULL
              AND service_value IS NOT NULL
              AND service_discount_type IN ('percentage','amount')
              AND service_value > 0
              AND (service_discount_type = 'amount' OR service_value < 100))
        )
    $sql$, v_schema);

    -- ── 2. ONE-OFF: a live v2 sale gives its services back ──
    -- (needs the v2 items table — a brand without it has no v2 sale)
    IF to_regclass(format('%I.catalogue_temporary_discount_items', v_schema)) IS NULL THEN
      CONTINUE;
    END IF;

    v_restored := 0;

    -- 2a. Service-typed product variants (section 'variants').
    FOREACH v_col IN ARRAY ARRAY[
      'price_storefront_ngn','price_storefront_usd',
      'price_pos_ngn','price_pos_usd',
      'compare_at_price_ngn','compare_at_price_usd'
    ] LOOP
      EXECUTE format($sql$
        UPDATE %1$I.product_variants t
           SET %2$I = i.before_value
          FROM %1$I.catalogue_temporary_discount_items i
          JOIN %1$I.catalogue_temporary_discounts d
            ON d.discount_id = i.discount_id
           AND d.status = 'active' AND d.snapshot_version >= 2
         WHERE i.section = 'variants' AND i.col = %3$L
           AND t.variant_id = i.pk
           AND t.%2$I IS NOT DISTINCT FROM i.after_value
           AND EXISTS (SELECT 1 FROM %1$I.products p
                        WHERE p.product_id = t.product_id
                          AND p.product_type = 'service')
      $sql$, v_schema, v_col, v_col);
      GET DIAGNOSTICS v_n = ROW_COUNT;
      v_restored := v_restored + v_n;
    END LOOP;

    -- 2b. The Service Catalogue (section 'services', this brand's rows).
    FOREACH v_col IN ARRAY ARRAY[
      'base_price_ngn','base_price_usd',
      'compare_at_price_ngn','compare_at_price_usd'
    ] LOOP
      EXECUTE format($sql$
        UPDATE shared.service_offerings t
           SET %2$I = i.before_value
          FROM %1$I.catalogue_temporary_discount_items i
          JOIN %1$I.catalogue_temporary_discounts d
            ON d.discount_id = i.discount_id
           AND d.status = 'active' AND d.snapshot_version >= 2
         WHERE i.section = 'services' AND i.col = %3$L
           AND t.service_id = i.pk
           AND t.business = %4$L
           AND t.%2$I IS NOT DISTINCT FROM i.after_value
      $sql$, v_schema, v_col, v_col, v_schema);
      GET DIAGNOSTICS v_n = ROW_COUNT;
      v_restored := v_restored + v_n;
    END LOOP;

    -- 2c. Drop those items from the live run: its end-of-sale restore must not
    --     write them again, and no pre-sale lookup may call a service "on sale".
    EXECUTE format($sql$
      DELETE FROM %1$I.catalogue_temporary_discount_items i
       USING %1$I.catalogue_temporary_discounts d
       WHERE d.discount_id = i.discount_id
         AND d.status = 'active' AND d.snapshot_version >= 2
         AND (
           i.section = 'services'
           OR (i.section = 'variants'
               AND EXISTS (SELECT 1
                             FROM %1$I.product_variants v
                             JOIN %1$I.products p ON p.product_id = v.product_id
                            WHERE v.variant_id = i.pk
                              AND p.product_type = 'service'))
         )
    $sql$, v_schema);
    GET DIAGNOSTICS v_removed = ROW_COUNT;

    -- 2d. The run's counts follow what it still holds.
    IF v_removed > 0 THEN
      EXECUTE format($sql$
        UPDATE %1$I.catalogue_temporary_discounts d
           SET rows_changed = x.n,
               counts = COALESCE(d.counts, '{}'::jsonb) || jsonb_build_object(
                 'variants', x.v,
                 'services', 0,
                 'service_products', 0,
                 'total', x.n)
          FROM (
            SELECT d2.discount_id,
                   (SELECT count(DISTINCT (i.section, i.pk))::int
                      FROM %1$I.catalogue_temporary_discount_items i
                     WHERE i.discount_id = d2.discount_id) AS n,
                   (SELECT count(DISTINCT i.pk)::int
                      FROM %1$I.catalogue_temporary_discount_items i
                     WHERE i.discount_id = d2.discount_id
                       AND i.section = 'variants') AS v
              FROM %1$I.catalogue_temporary_discounts d2
             WHERE d2.status = 'active' AND d2.snapshot_version >= 2
          ) x
         WHERE d.discount_id = x.discount_id
      $sql$, v_schema);
      RAISE NOTICE 'Live sale on %: % service price value(s) restored, % sale item(s) released',
        v_schema, v_restored, v_removed;
    END IF;

    RAISE NOTICE 'Temporary discount services block ready on %', v_schema;
  END LOOP;
END $$;

-- ============================================================
-- Verify
--   SELECT service_mode, count(*) FROM faitlynhair.catalogue_temporary_discounts GROUP BY 1;
--   -- no service item left on a live sale (expect 0):
--   SELECT count(*) FROM faitlynhair.catalogue_temporary_discount_items i
--     JOIN faitlynhair.catalogue_temporary_discounts d USING (discount_id)
--    WHERE d.status = 'active' AND i.section = 'services';
-- ============================================================
