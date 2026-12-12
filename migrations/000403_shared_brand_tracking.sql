-- ============================================================
-- MIGRATION 000403 — Brand tracking & ads settings (Meta Pixel + CAPI)
-- Pixie Girl Hub · JBS Praxis · V2.2
--
-- ONE brand-level place for the ad-tracking identity that BOTH public
-- surfaces read:
--   • the Storefront Website  (faitlynhair.com / pixiegirlglobal.com)
--   • the Sales Landing       (sales.<brand>)
-- Edited from Storefront Studio → "Tracking & Ads" (modal). Pasting a new
-- Meta Pixel ID there changes it everywhere — no deploy.
--
--   shared.brand_tracking        one row per brand: pixel id, per-surface
--                                on/off, consent mode, server-side
--                                Conversions API (CAPI) token (AES-256-GCM
--                                ciphertext, same convention as every other
--                                third-party secret) + test-event code.
--   shared.order_ad_attribution  one row per storefront order that carried
--                                ad signals (fbp / fbc / ip / user-agent /
--                                landing URL) captured at checkout, plus the
--                                outcome of the server-side Purchase send.
--                                Only exists when the visitor was allowed to
--                                be tracked (consent) — absence = no CAPI.
--
-- Seed: each brand starts from whatever pixel its published Landing Studio
-- config already used (Faitlyn falls back to its seeded default), with the
-- Sales Landing switch ON where a pixel exists (behaviour preserved) and the
-- Website switch OFF (the owner flips it on after testing in Events Manager).
--
-- Idempotent: IF NOT EXISTS throughout; the seed is ON CONFLICT DO NOTHING.
-- ============================================================

CREATE TABLE IF NOT EXISTS shared.brand_tracking (
  business_key        TEXT        PRIMARY KEY
                        REFERENCES shared.business_config (business_key) ON DELETE CASCADE,
  -- Numeric Meta Pixel / dataset id (digits only). NULL = not configured.
  meta_pixel_id       TEXT
                        CHECK (meta_pixel_id IS NULL OR meta_pixel_id ~ '^[0-9]{8,20}$'),
  -- Per-surface kill switches (the pixel id above is shared by both).
  website_enabled     BOOLEAN     NOT NULL DEFAULT false,
  landing_enabled     BOOLEAN     NOT NULL DEFAULT false,
  -- Who must opt in before the pixel loads:
  --   eu_uk — visitors in the EU/EEA/UK/CH (default)
  --   all   — every visitor
  --   off   — nobody is asked (pixel always loads)
  consent_mode        TEXT        NOT NULL DEFAULT 'eu_uk'
                        CHECK (consent_mode IN ('eu_uk', 'all', 'off')),
  -- Server-side Conversions API.
  capi_enabled        BOOLEAN     NOT NULL DEFAULT false,
  capi_token_enc      TEXT,
  capi_token_first4   TEXT,
  test_event_code     TEXT,
  last_test_at        TIMESTAMPTZ,
  last_test_ok        BOOLEAN,
  last_test_message   TEXT,
  updated_by          UUID        REFERENCES shared.users (user_id) ON DELETE SET NULL,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'trg_brand_tracking_updated_at') THEN
    CREATE TRIGGER trg_brand_tracking_updated_at
      BEFORE UPDATE ON shared.brand_tracking
      FOR EACH ROW EXECUTE FUNCTION shared.fn_set_updated_at();
  END IF;
END $$;

COMMENT ON TABLE shared.brand_tracking IS
  'Per-brand ad tracking (Meta Pixel id shared by the Storefront Website and the Sales Landing, '
  'consent mode, server-side Conversions API token). Edited in Storefront Studio → Tracking & Ads.';
COMMENT ON COLUMN shared.brand_tracking.capi_token_enc IS
  'AES-256-GCM ciphertext (src/services/encryption.service.js). Never serialised over HTTP; '
  'the admin API only reports has_capi_token + capi_token_first4.';

CREATE TABLE IF NOT EXISTS shared.order_ad_attribution (
  business            TEXT        NOT NULL,
  order_id            UUID        NOT NULL,
  fbp                 TEXT,
  fbc                 TEXT,
  client_ip           TEXT,
  client_user_agent   TEXT,
  event_source_url    TEXT,
  -- Outcome of the server-side Purchase (NULL until order.paid is handled).
  capi_status         TEXT        CHECK (capi_status IN ('sent', 'failed', 'skipped')),
  capi_sent_at        TIMESTAMPTZ,
  capi_message        TEXT,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (business, order_id)
);

COMMENT ON TABLE shared.order_ad_attribution IS
  'Ad signals captured at storefront checkout (only when the visitor could be tracked) '
  'and the result of the server-side Conversions API Purchase for that order.';

-- ── Seed from each brand's published Landing Studio pixel ─────────────
INSERT INTO shared.brand_tracking (business_key, meta_pixel_id, landing_enabled)
SELECT bc.business_key,
       px.pixel,
       (px.pixel IS NOT NULL)
  FROM shared.business_config bc
  LEFT JOIN shared.landing_pages lp ON lp.business_key = bc.business_key
  CROSS JOIN LATERAL (
    SELECT NULLIF(
             regexp_replace(
               COALESCE(
                 NULLIF(lp.published_config -> 'seo' ->> 'metaPixelId', ''),
                 -- Faitlyn's pixel is seeded in the landing defaults, so the
                 -- sales landing already fires it before any publish.
                 CASE WHEN bc.business_key = 'faitlynhair' THEN '2190655678008533' END,
                 ''
               ),
               '[^0-9]', '', 'g'
             ),
             ''
           ) AS pixel
  ) px
ON CONFLICT (business_key) DO NOTHING;
