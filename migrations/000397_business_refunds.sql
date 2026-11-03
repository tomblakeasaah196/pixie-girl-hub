-- ============================================================
-- MIGRATION 000397 — Refunds replace credit notes
-- Pixie Girl Hub · Payments (owner directive, Nov 2026)
--
-- Applies template 000101 to the EXISTING brand schemas and reinstalls the
-- order paid-amount trigger so refunds net off:
--
--   1. credit_notes gains the refund columns (kind, order_id, where the money
--      came from, the account it was paid from, the journal, idempotency key)
--      and the wider reason list (overpayment, order cancelled, …).
--   2. A '<PREFIX>-RF' document sequence, so refunds are never numbered CN.
--   3. fn_sales_order_recompute_paid sums amount_ngn − refunded_amount_ngn.
--      refunded_amount_ngn was always 0 until now (nothing wrote it), so this
--      changes no existing figure; from now on a refund drawn from Customer
--      Deposits (an overpayment, an unearned deposit) lowers amount_paid_ngn
--      and the order's balance/credit updates by itself.
--
-- Idempotent.
-- ============================================================

DO $$
DECLARE
  v_schema TEXT;
BEGIN
  FOREACH v_schema IN ARRAY ARRAY['pixiegirl','faitlynhair'] LOOP
    IF EXISTS (
      SELECT 1 FROM information_schema.tables
       WHERE table_schema = v_schema AND table_name = 'credit_notes'
    ) THEN
      EXECUTE format($sql$
        ALTER TABLE %1$I.credit_notes
          ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'credit_note';
        ALTER TABLE %1$I.credit_notes
          DROP CONSTRAINT IF EXISTS credit_notes_kind_check;
        ALTER TABLE %1$I.credit_notes
          ADD CONSTRAINT credit_notes_kind_check CHECK (kind IN ('credit_note','refund'));
        ALTER TABLE %1$I.credit_notes
          ADD COLUMN IF NOT EXISTS order_id UUID
            REFERENCES %1$I.sales_orders (order_id) ON DELETE SET NULL;
        ALTER TABLE %1$I.credit_notes
          ADD COLUMN IF NOT EXISTS from_deposits_ngn NUMERIC(14,2) NOT NULL DEFAULT 0;
        ALTER TABLE %1$I.credit_notes
          ADD COLUMN IF NOT EXISTS from_other_income_ngn NUMERIC(14,2) NOT NULL DEFAULT 0;
        ALTER TABLE %1$I.credit_notes
          ADD COLUMN IF NOT EXISTS from_credit_ngn NUMERIC(14,2) NOT NULL DEFAULT 0;
        ALTER TABLE %1$I.credit_notes
          ADD COLUMN IF NOT EXISTS from_sale_ngn NUMERIC(14,2) NOT NULL DEFAULT 0;
        ALTER TABLE %1$I.credit_notes
          ADD COLUMN IF NOT EXISTS paid_from_account_code TEXT;
        ALTER TABLE %1$I.credit_notes
          ADD COLUMN IF NOT EXISTS cancelled_order BOOLEAN NOT NULL DEFAULT false;
        ALTER TABLE %1$I.credit_notes
          ADD COLUMN IF NOT EXISTS journal_entry_id UUID;
        ALTER TABLE %1$I.credit_notes
          ADD COLUMN IF NOT EXISTS payment_allocations JSONB NOT NULL DEFAULT '[]'::jsonb;
        ALTER TABLE %1$I.credit_notes
          ADD COLUMN IF NOT EXISTS refunded_by UUID
            REFERENCES shared.users (user_id) ON DELETE SET NULL;
        ALTER TABLE %1$I.credit_notes
          ADD COLUMN IF NOT EXISTS client_idempotency_key TEXT;
        CREATE UNIQUE INDEX IF NOT EXISTS %2$I
          ON %1$I.credit_notes (client_idempotency_key)
          WHERE client_idempotency_key IS NOT NULL;
        CREATE INDEX IF NOT EXISTS %3$I
          ON %1$I.credit_notes (order_id) WHERE order_id IS NOT NULL;
        ALTER TABLE %1$I.credit_notes
          DROP CONSTRAINT IF EXISTS credit_notes_reason_category_check;
        ALTER TABLE %1$I.credit_notes
          ADD CONSTRAINT credit_notes_reason_category_check
          CHECK (reason_category IN ('return','damage','price_correction','customer_dispute',
                                     'duplicate_invoice','goodwill','other',
                                     'overpayment','order_cancelled','duplicate_payment',
                                     'wrong_amount'));
      $sql$,
        v_schema,
        'uq_' || v_schema || '_credit_notes_idempotency',
        'idx_' || v_schema || '_credit_notes_order'
      );
    END IF;

    IF EXISTS (
      SELECT 1 FROM information_schema.tables
       WHERE table_schema = v_schema AND table_name = 'sales_orders'
    ) THEN
      -- Same body as 000393, with refunds netted off the paid amount.
      EXECUTE format(
        $fn$
        CREATE OR REPLACE FUNCTION %1$I.fn_sales_order_recompute_paid()
        RETURNS TRIGGER
        LANGUAGE plpgsql AS $body$
        DECLARE
          v_order_id UUID;
          v_paid     NUMERIC(14,2);
          v_total    NUMERIC(14,2);
          v_last_pay TIMESTAMPTZ;
          v_now      TIMESTAMPTZ := now();
        BEGIN
          v_order_id := COALESCE(NEW.order_id, OLD.order_id);

          -- Net of refunds (000397): a refund drawn from Customer Deposits is
          -- written back onto the payment it came from.
          SELECT COALESCE(SUM(amount_ngn - refunded_amount_ngn),0), MAX(recorded_at)
            INTO v_paid, v_last_pay
            FROM %1$I.sales_order_payments
           WHERE order_id = v_order_id
             AND status IN ('captured','authorised');

          SELECT total_ngn
            INTO v_total
            FROM %1$I.sales_orders
           WHERE order_id = v_order_id;

          UPDATE %1$I.sales_orders
             SET amount_paid_ngn = v_paid,
                 last_payment_at = COALESCE(v_last_pay, last_payment_at),
                 deposit_met_at  = COALESCE(
                   deposit_met_at,
                   CASE WHEN v_paid > 0 THEN v_now ELSE NULL END
                 ),
                 fully_paid_at   = COALESCE(
                   fully_paid_at,
                   CASE WHEN v_paid >= v_total THEN v_now ELSE NULL END
                 ),
                 paid_at         = COALESCE(
                   paid_at,
                   CASE WHEN v_paid >= v_total THEN v_now ELSE NULL END
                 ),
                 updated_at      = v_now
           WHERE order_id = v_order_id;

          RETURN COALESCE(NEW, OLD);
        END;
        $body$;
        $fn$,
        v_schema
      );
    END IF;
  END LOOP;

  -- Refund numbering for every brand with a configured prefix.
  INSERT INTO shared.document_numbering (business, document_type, prefix, padding, next_number)
  SELECT bc.business_key, 'refund', bc.document_prefix || '-RF', 4, 1
    FROM shared.business_config bc
   WHERE bc.document_prefix IS NOT NULL
  ON CONFLICT (business, document_type) DO NOTHING;
END $$;

-- ============================================================
-- Verify
--   SELECT column_name FROM information_schema.columns
--    WHERE table_schema = 'faitlynhair' AND table_name = 'credit_notes'
--      AND column_name IN ('kind','from_deposits_ngn','client_idempotency_key');
--   SELECT business, prefix FROM shared.document_numbering WHERE document_type = 'refund';
-- ============================================================
