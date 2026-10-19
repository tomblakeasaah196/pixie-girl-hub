-- ============================================================
-- MIGRATION 000395 — what we asked a gateway to charge, per checkout
-- Pixie Girl Hub · gateway charges never become customer credit
--
-- When the gateway account passes its charge to the customer, the captured
-- amount is OUR amount plus the gateway's fee (Nomba: ₦414,000 order →
-- data.order.amount 415,800, transaction.fee 1,800). The webhook credited that
-- gross, so every such order showed a phantom ₦1,800 "credit" in Customer
-- Deposits. Paystack and OPay echo our amount back in checkout metadata; Nomba's
-- checkout API takes no metadata, so nothing in its webhook says what we asked
-- for. This table remembers it, keyed by the checkout reference the webhook
-- carries, so the order is credited with exactly the amount we charged.
--
-- One row per checkout opened (payment-link initOnGateway). Written
-- best-effort: a missing row falls back to the old behaviour, never blocks a
-- payment. Additive + idempotent.
-- ============================================================

CREATE TABLE IF NOT EXISTS shared.gateway_checkouts (
  reference      TEXT          PRIMARY KEY,           -- e.g. nomba-FLH-SO-0267-mv8b81z5
  provider       TEXT          NOT NULL,              -- nomba | paystack | opay | stripe
  business       TEXT          NOT NULL,              -- pixiegirl | faitlynhair
  order_id       UUID,                                -- set for an order pay link
  quotation_id   UUID,                                -- set for a quotation pay link
  amount_ngn     NUMERIC(14,2) NOT NULL CHECK (amount_ngn > 0),
  currency       TEXT          NOT NULL DEFAULT 'NGN', -- settlement currency charged
  charge_amount  NUMERIC(18,2),                       -- in that currency's major units
  created_at     TIMESTAMPTZ   NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS gateway_checkouts_order_idx
  ON shared.gateway_checkouts (order_id);

COMMENT ON TABLE shared.gateway_checkouts IS
  'The amount each gateway checkout asked for, keyed by reference. The payment webhook credits the order with this, never a gateway charge the customer paid on top.';
