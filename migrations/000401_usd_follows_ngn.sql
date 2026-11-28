-- ============================================================
-- MIGRATION 000401 — Dollar prices follow the Naira price, automatically
-- Pixie Girl Hub · Catalogue (every ₦ price that has a $ twin)
--
-- WHY (owner, Nov 2026): "once a product is added or a price changes in
-- Naira it automatically computes and gives the accurate dollar price".
-- Owner decisions: $ ALWAYS follows ₦ (the $ box is no longer typed by
-- hand), and every existing $ price is brought into line at today's approved
-- rate as soon as this deploys (the pending ₦1,300/$1 request then changes
-- nothing).
--
-- THE RULE — shared.fn_usd_follows_ngn(), a BEFORE INSERT OR UPDATE trigger
-- on every ₦/$ price pair (template 000105 lists them; services below):
--   · on INSERT, or when either side of a pair is written with a new value:
--       ₦ present      → $ := shared.usd_round(₦, usd_fx_rate, usd_rounding)
--       ₦ cleared      → $ := NULL (it was derived from that ₦)
--       ₦ absent (and not just cleared) → $ left as written — nothing to
--                         follow (e.g. a $-only partner price), exactly as the
--                         rate tool has always left such prices.
--   · the maths is the rate tool's (usd-reprice.repo roundExpr): exact =
--     2 dp half-up, whole = nearest dollar, ninety_nine = floor + .99; ₦0 is
--     $0 under every rounding (the rate tool now agrees — a ₦0 premium used to
--     become +$0.99 under .99 rounding).
--   · NOT applied: a brand with no approved rate (usd_fx_rate NULL); Care &
--     Accessories SKUs (product_variants of a non-'base' product — their $
--     prices are separately authored, and the rate tool skips them too);
--     and a writer that sets $ itself inside its transaction with
--     set_config('pgh.usd_explicit', 'on', true) — the temporary discount
--     (sale $ prices + edit-safe restore) and the rate tool (apply / undo).
--
-- ONE-OFF, per brand with an approved rate:
--   1. catalogue_config.usd_rounding := the last applied run's rounding.
--   2. A LIVE sale (temporary discount v2) has its dollar records rewritten
--      to the new rule — each on-sale ₦ price's $ twin is recorded as
--      before = ₦before ÷ rate, after = ₦after ÷ rate (and a $ record with no
--      ₦ partner is dropped: its ₦ wasn't changed by the sale, so its $ just
--      follows). That keeps the sale's edit-safe restore and every "price
--      before the sale" lookup (website was-price, bundles never discounted
--      twice) exactly in step with the shelf after step 3. A LEGACY (v1,
--      USD-only) live sale skips the brand — its snapshot owns those $.
--   3. Every followed $ price is set to ₦ ÷ rate (only rows that differ).
--
-- Idempotent: functions CREATE OR REPLACE, triggers dropped before re-create,
-- the sync only writes rows that differ, the live-sale rewrite recomputes the
-- same values.
-- ============================================================

-- ── 1. ₦ → $ at a rate, under the rate tool's rounding ─────────
CREATE OR REPLACE FUNCTION shared.usd_round(p_ngn NUMERIC, p_rate NUMERIC, p_rounding TEXT)
RETURNS NUMERIC
LANGUAGE sql IMMUTABLE AS $fn$
  SELECT CASE
    WHEN p_ngn IS NULL OR p_rate IS NULL OR p_rate <= 0 THEN NULL
    -- ₦0 is $0 under every rounding (a ₦0 colour premium must not become +$0.99)
    WHEN p_ngn = 0                  THEN 0
    WHEN p_rounding = 'whole'       THEN ROUND(p_ngn::numeric / p_rate, 0)
    WHEN p_rounding = 'ninety_nine' THEN FLOOR(p_ngn::numeric / p_rate) + 0.99
    ELSE ROUND(p_ngn::numeric / p_rate, 2)
  END
$fn$;

-- ── 2. The trigger (brand tables + shared.service_offerings) ────
CREATE OR REPLACE FUNCTION shared.fn_usd_follows_ngn()
RETURNS trigger
LANGUAGE plpgsql AS $fn$
DECLARE
  v_schema TEXT;
  v_cfg    JSONB;
  v_rate   NUMERIC;
  v_round  TEXT;
  v_base   BOOLEAN;
  v_new    JSONB;
  v_old    JSONB;
  v_set    JSONB := '{}'::jsonb;
  v_ngn    TEXT;
  v_usd    TEXT;
  v_touch  BOOLEAN;
  i        INT;
BEGIN
  -- The sale and the rate tool write $ themselves (see header).
  IF current_setting('pgh.usd_explicit', true) = 'on' THEN
    RETURN NEW;
  END IF;

  v_new := to_jsonb(NEW);
  -- A shared table row (service_offerings) belongs to the brand named in it.
  v_schema := CASE WHEN TG_TABLE_SCHEMA = 'shared'
                   THEN v_new ->> 'business'
                   ELSE TG_TABLE_SCHEMA END;
  IF v_schema IS NULL
     OR to_regclass(format('%I.catalogue_config', v_schema)) IS NULL THEN
    RETURN NEW;
  END IF;

  EXECUTE format(
    'SELECT to_jsonb(c) FROM %I.catalogue_config c WHERE c.singleton = true',
    v_schema) INTO v_cfg;
  v_rate  := NULLIF(v_cfg ->> 'usd_fx_rate', '')::numeric;
  v_round := COALESCE(v_cfg ->> 'usd_rounding', 'exact');
  IF v_rate IS NULL OR v_rate <= 0 THEN
    RETURN NEW; -- no approved rate yet: $ prices stay as typed
  END IF;

  -- Care & Accessories SKUs keep their separately-authored $ prices.
  IF TG_TABLE_NAME = 'product_variants' THEN
    EXECUTE format(
      'SELECT EXISTS (SELECT 1 FROM %I.products p
                       WHERE p.product_id = $1 AND p.catalogue_role = ''base'')',
      v_schema) INTO v_base USING (v_new ->> 'product_id')::uuid;
    IF NOT v_base THEN
      RETURN NEW;
    END IF;
  END IF;

  IF TG_OP = 'UPDATE' THEN
    v_old := to_jsonb(OLD);
  END IF;

  FOR i IN 0 .. (TG_NARGS / 2) - 1 LOOP
    v_ngn := TG_ARGV[i * 2];
    v_usd := TG_ARGV[i * 2 + 1];
    IF TG_OP = 'INSERT' THEN
      v_touch := true;
    ELSE
      v_touch := (v_new -> v_ngn) IS DISTINCT FROM (v_old -> v_ngn)
              OR (v_new -> v_usd) IS DISTINCT FROM (v_old -> v_usd);
    END IF;
    IF v_touch THEN
      IF jsonb_typeof(v_new -> v_ngn) = 'number' THEN
        v_set := v_set || jsonb_build_object(
          v_usd, shared.usd_round((v_new ->> v_ngn)::numeric, v_rate, v_round));
      ELSIF TG_OP = 'UPDATE' AND jsonb_typeof(v_old -> v_ngn) = 'number' THEN
        -- ₦ was cleared: the $ was derived from it, so it goes too.
        v_set := v_set || jsonb_build_object(v_usd, NULL);
      END IF;
      -- ₦ absent and not just cleared: nothing to follow, $ left as written.
    END IF;
  END LOOP;

  IF v_set <> '{}'::jsonb THEN
    NEW := jsonb_populate_record(NEW, v_set);
  END IF;
  RETURN NEW;
END
$fn$;

-- ── 3. Services (shared table, one trigger for every brand) ─────
DROP TRIGGER IF EXISTS trg_service_offerings_usd_follows_ngn ON shared.service_offerings;
CREATE TRIGGER trg_service_offerings_usd_follows_ngn
  BEFORE INSERT OR UPDATE OF
    base_price_ngn, base_price_usd, compare_at_price_ngn, compare_at_price_usd
  ON shared.service_offerings
  FOR EACH ROW EXECUTE FUNCTION shared.fn_usd_follows_ngn(
    'base_price_ngn', 'base_price_usd',
    'compare_at_price_ngn', 'compare_at_price_usd');

-- ── 4. Each existing brand: template 000105 + the one-off sync ──
DO $$
DECLARE
  v_schema  TEXT;
  v_rate    NUMERIC;
  v_round   TEXT;
  v_run     UUID;
  v_legacy  INTEGER;
  v_tbl     TEXT;
  v_pairs   TEXT[];
  v_cond    TEXT;
  v_cols    TEXT;
  v_args    TEXT;
  v_sets    TEXT;
  v_diff    TEXT;
  v_n       INTEGER;
  v_total   INTEGER;
  v_items   INTEGER;
  v_dropped INTEGER;
BEGIN
  -- The sync writes $ itself; the triggers created below must not re-derive
  -- it mid-statement (they would compute the same figures anyway).
  PERFORM set_config('pgh.usd_explicit', 'on', true);

  FOREACH v_schema IN ARRAY ARRAY['pixiegirl','faitlynhair'] LOOP
    IF to_regclass(format('%I.catalogue_config', v_schema)) IS NULL THEN
      RAISE NOTICE 'Skipping % — catalogue not installed yet (bootstrap renders template 000105)', v_schema;
      CONTINUE;
    END IF;

    -- ── template 000105 (kept identical) ──
    EXECUTE format($sql$
      ALTER TABLE %1$I.catalogue_config
        ADD COLUMN IF NOT EXISTS usd_rounding TEXT NOT NULL DEFAULT 'exact'
    $sql$, v_schema);
    EXECUTE format($sql$
      ALTER TABLE %1$I.catalogue_config
        DROP CONSTRAINT IF EXISTS catalogue_config_usd_rounding_check
    $sql$, v_schema);
    EXECUTE format($sql$
      ALTER TABLE %1$I.catalogue_config
        ADD CONSTRAINT catalogue_config_usd_rounding_check
        CHECK (usd_rounding IN ('exact', 'whole', 'ninety_nine'))
    $sql$, v_schema);

    FOR v_tbl, v_pairs, v_cond IN
      SELECT * FROM (VALUES
        ('product_variants',
           ARRAY['price_storefront','price_pos','price_wholesale','price_partner','compare_at_price'],
           format('product_id IN (SELECT product_id FROM %I.products WHERE catalogue_role = ''base'')', v_schema)),
        ('styled_products',         ARRAY['retail_price','compare_at_price'], 'true'),
        ('styled_product_variants', ARRAY['price_override','compare_at_price'], 'true'),
        ('styled_size_tiers',       ARRAY['premium'], 'true'),
        ('styled_lace_sizes',       ARRAY['premium'], 'true'),
        ('styled_product_colours',  ARRAY['premium'], 'true'),
        ('bundle_offers',           ARRAY['bundle_price'], 'true')
      ) AS t(tbl, pairs, cond)
    LOOP
      SELECT string_agg(format('%I, %I', p || '_ngn', p || '_usd'), ', '),
             string_agg(format('%L, %L', p || '_ngn', p || '_usd'), ', ')
        INTO v_cols, v_args
        FROM unnest(v_pairs) AS p;
      EXECUTE format('DROP TRIGGER IF EXISTS trg_usd_follows_ngn ON %I.%I', v_schema, v_tbl);
      EXECUTE format(
        'CREATE TRIGGER trg_usd_follows_ngn BEFORE INSERT OR UPDATE OF %s ON %I.%I
           FOR EACH ROW EXECUTE FUNCTION shared.fn_usd_follows_ngn(%s)',
        v_cols, v_schema, v_tbl, v_args);
    END LOOP;

    -- ── one-off: rounding of the last applied rate ──
    IF to_regclass(format('%I.catalogue_usd_reprice_runs', v_schema)) IS NOT NULL THEN
      EXECUTE format($sql$
        UPDATE %1$I.catalogue_config c
           SET usd_rounding = COALESCE((
                 SELECT CASE WHEN r.rounding IN ('exact','whole','ninety_nine')
                             THEN r.rounding ELSE 'exact' END
                   FROM %1$I.catalogue_usd_reprice_runs r
                  WHERE r.is_undone = false
                  ORDER BY r.applied_at DESC
                  LIMIT 1), c.usd_rounding)
         WHERE c.singleton = true
      $sql$, v_schema);
    END IF;

    EXECUTE format(
      'SELECT usd_fx_rate, usd_rounding FROM %I.catalogue_config WHERE singleton = true',
      v_schema) INTO v_rate, v_round;
    IF v_rate IS NULL OR v_rate <= 0 THEN
      RAISE NOTICE '% — no approved USD rate; $ prices stay as typed until one is applied', v_schema;
      CONTINUE;
    END IF;

    -- ── one-off: a live sale's $ records follow the new rule ──
    v_run := NULL;
    IF to_regclass(format('%I.catalogue_temporary_discounts', v_schema)) IS NOT NULL THEN
      EXECUTE format($sql$
        SELECT count(*)::int FROM %1$I.catalogue_temporary_discounts
         WHERE status = 'active' AND COALESCE(snapshot_version, 1) < 2
      $sql$, v_schema) INTO v_legacy;
      IF v_legacy > 0 THEN
        RAISE NOTICE '% — a legacy USD-only sale is live; $ sync skipped (re-run after it ends)', v_schema;
        CONTINUE;
      END IF;
      EXECUTE format($sql$
        SELECT discount_id FROM %1$I.catalogue_temporary_discounts
         WHERE status = 'active' AND snapshot_version >= 2
         LIMIT 1
      $sql$, v_schema) INTO v_run;
    END IF;

    IF v_run IS NOT NULL THEN
      -- A $ record with no ₦ partner: that ₦ wasn't changed by the sale, so
      -- its $ simply follows it — drop the record (Care SKUs untouched).
      EXECUTE format($sql$
        DELETE FROM %1$I.catalogue_temporary_discount_items u
         WHERE u.discount_id = $1
           AND right(u.col, 4) = '_usd'
           AND NOT (u.section = 'variants' AND NOT EXISTS (
                 SELECT 1 FROM %1$I.product_variants v
                   JOIN %1$I.products p ON p.product_id = v.product_id
                  WHERE v.variant_id = u.pk AND p.catalogue_role = 'base'))
           AND NOT EXISTS (
                 SELECT 1 FROM %1$I.catalogue_temporary_discount_items n
                  WHERE n.discount_id = u.discount_id AND n.section = u.section
                    AND n.pk = u.pk AND n.col = left(u.col, -4) || '_ngn')
      $sql$, v_schema) USING v_run;
      GET DIAGNOSTICS v_dropped = ROW_COUNT;

      -- Every on-sale ₦ price gets its $ twin recorded under the new rule.
      EXECUTE format($sql$
        INSERT INTO %1$I.catalogue_temporary_discount_items
               (discount_id, section, pk, col, before_value, after_value)
        SELECT n.discount_id, n.section, n.pk, left(n.col, -4) || '_usd',
               shared.usd_round(n.before_value, $2, $3),
               shared.usd_round(n.after_value, $2, $3)
          FROM %1$I.catalogue_temporary_discount_items n
         WHERE n.discount_id = $1
           AND right(n.col, 4) = '_ngn'
           AND NOT (n.section = 'variants' AND NOT EXISTS (
                 SELECT 1 FROM %1$I.product_variants v
                   JOIN %1$I.products p ON p.product_id = v.product_id
                  WHERE v.variant_id = n.pk AND p.catalogue_role = 'base'))
        ON CONFLICT (discount_id, section, pk, col) DO UPDATE
           SET before_value = EXCLUDED.before_value,
               after_value  = EXCLUDED.after_value
      $sql$, v_schema) USING v_run, v_rate, v_round;
      GET DIAGNOSTICS v_items = ROW_COUNT;
      RAISE NOTICE '% — live sale %: % $ records set to the new rule, % dropped',
        v_schema, v_run, v_items, v_dropped;
    END IF;

    -- ── one-off: every followed $ price := ₦ ÷ rate (rows that differ) ──
    v_total := 0;
    FOR v_tbl, v_pairs, v_cond IN
      SELECT * FROM (VALUES
        ('product_variants',
           ARRAY['price_storefront','price_pos','price_wholesale','price_partner','compare_at_price'],
           format('product_id IN (SELECT product_id FROM %I.products WHERE catalogue_role = ''base'')', v_schema)),
        ('styled_products',         ARRAY['retail_price','compare_at_price'], 'true'),
        ('styled_product_variants', ARRAY['price_override','compare_at_price'], 'true'),
        ('styled_size_tiers',       ARRAY['premium'], 'true'),
        ('styled_lace_sizes',       ARRAY['premium'], 'true'),
        ('styled_product_colours',  ARRAY['premium'], 'true'),
        ('bundle_offers',           ARRAY['bundle_price'], 'true')
      ) AS t(tbl, pairs, cond)
    LOOP
      SELECT string_agg(format(
               '%1$I = CASE WHEN %2$I IS NULL THEN %1$I ELSE shared.usd_round(%2$I, $1, $2) END',
               p || '_usd', p || '_ngn'), ', '),
             string_agg(format(
               '(%2$I IS NOT NULL AND %1$I IS DISTINCT FROM shared.usd_round(%2$I, $1, $2))',
               p || '_usd', p || '_ngn'), ' OR ')
        INTO v_sets, v_diff
        FROM unnest(v_pairs) AS p;
      EXECUTE format('UPDATE %I.%I SET %s WHERE (%s) AND (%s)',
                     v_schema, v_tbl, v_sets, v_cond, v_diff)
        USING v_rate, v_round;
      GET DIAGNOSTICS v_n = ROW_COUNT;
      v_total := v_total + v_n;
    END LOOP;

    UPDATE shared.service_offerings s
       SET base_price_usd = CASE WHEN s.base_price_ngn IS NULL THEN s.base_price_usd
                                 ELSE shared.usd_round(s.base_price_ngn, v_rate, v_round) END,
           compare_at_price_usd = CASE WHEN s.compare_at_price_ngn IS NULL THEN s.compare_at_price_usd
                                       ELSE shared.usd_round(s.compare_at_price_ngn, v_rate, v_round) END
     WHERE s.business = v_schema
       AND ((s.base_price_ngn IS NOT NULL
             AND s.base_price_usd IS DISTINCT FROM shared.usd_round(s.base_price_ngn, v_rate, v_round))
         OR (s.compare_at_price_ngn IS NOT NULL
             AND s.compare_at_price_usd IS DISTINCT FROM shared.usd_round(s.compare_at_price_ngn, v_rate, v_round)));
    GET DIAGNOSTICS v_n = ROW_COUNT;
    v_total := v_total + v_n;

    RAISE NOTICE '% — $ prices synced to ₦ at ₦%/$1 (%): % row(s) changed',
      v_schema, v_rate, v_round, v_total;
  END LOOP;

  -- Writes after this (later migrations in the same transaction) follow ₦.
  PERFORM set_config('pgh.usd_explicit', 'off', true);
END
$$;
