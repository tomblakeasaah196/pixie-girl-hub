-- ============================================================
-- MIGRATION 000400 — Temporary discount: the customer announcement
-- Pixie Girl Hub · Catalogue → Styled tab → Temporary discount
--
-- 1. Applies template 000104 to the EXISTING brand schemas (announcement
--    columns on catalogue_temporary_discounts).
-- 2. Registers the AI feature that drafts the announcement email
--    (`sale_announcement_ai`) so it can be switched off per brand, capped and
--    metered from AI Control like every other AI feature.
--
-- The owner reviews and edits the draft in a popup and decides whether to
-- send it; nothing is ever sent automatically. Idempotent.
-- ============================================================

DO $$
DECLARE
  v_schema TEXT;
BEGIN
  FOREACH v_schema IN ARRAY ARRAY['pixiegirl','faitlynhair'] LOOP
    IF NOT EXISTS (
      SELECT 1 FROM information_schema.tables
       WHERE table_schema = v_schema
         AND table_name = 'catalogue_temporary_discounts'
    ) THEN
      RAISE NOTICE 'Skipping % — temporary discounts not installed yet', v_schema;
      CONTINUE;
    END IF;

    EXECUTE format($sql$
      ALTER TABLE %1$I.catalogue_temporary_discounts
        ADD COLUMN IF NOT EXISTS announcement_campaign_id UUID,
        ADD COLUMN IF NOT EXISTS announcement_status      TEXT,
        ADD COLUMN IF NOT EXISTS announcement_recipients  INTEGER,
        ADD COLUMN IF NOT EXISTS announced_at             TIMESTAMPTZ,
        ADD COLUMN IF NOT EXISTS announced_by             UUID
          REFERENCES shared.users (user_id) ON DELETE SET NULL,
        ADD COLUMN IF NOT EXISTS ending_soon_notified_for TIMESTAMPTZ
    $sql$, v_schema);
    EXECUTE format(
      'ALTER TABLE %1$I.catalogue_temporary_discounts DROP CONSTRAINT IF EXISTS catalogue_temporary_discounts_announcement_status_check',
      v_schema
    );
    EXECUTE format($sql$
      ALTER TABLE %1$I.catalogue_temporary_discounts
        ADD CONSTRAINT catalogue_temporary_discounts_announcement_status_check
        CHECK (announcement_status IS NULL OR announcement_status IN ('sending','sent','failed'))
    $sql$, v_schema);
    EXECUTE format($sql$
      CREATE INDEX IF NOT EXISTS idx_%1$s_temporary_discounts_announcing
        ON %1$I.catalogue_temporary_discounts (announced_at)
        WHERE announcement_status = 'sending'
    $sql$, v_schema);
  END LOOP;
END $$;

INSERT INTO shared.ai_feature_flags
  (feature_key, display_name, description, is_enabled,
   default_provider, default_model, est_cost_per_call_ngn)
VALUES
  ('sale_announcement_ai', 'Sale Announcement AI',
   'Catalogue → Temporary discount: when a site-wide sale is set up, Praxis drafts a short, warm customer email announcing it (the reduction, the dates, how bundles are treated) in the brand''s voice. The owner reviews and edits it in a popup and decides whether to send it to every customer with an email address; nothing is sent automatically. Gemini first, DeepSeek as fallback, a written template if both are unavailable. One call per draft.',
   true, 'gemini', 'gemini-2.5-flash', 1.00)
ON CONFLICT (feature_key) DO NOTHING;
