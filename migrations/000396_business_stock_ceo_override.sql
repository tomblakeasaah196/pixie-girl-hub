-- ============================================================
-- MIGRATION 000396 — CEO Override stock adjustments
-- Pixie Girl Hub · Stock
--
-- Applies template 000100 to the EXISTING brand schemas: widens
-- stock_adjustments.adjustment_type to accept 'ceo_override' (the CEO / COO
-- quick add / deduct from Stock → Overview) and adds reverses_adjustment_id,
-- which links a one-tap Undo to the override it reverses (at most once).
-- Idempotent.
-- ============================================================

DO $$
DECLARE
  v_schema TEXT;
BEGIN
  FOREACH v_schema IN ARRAY ARRAY['pixiegirl','faitlynhair'] LOOP
    IF EXISTS (
      SELECT 1 FROM information_schema.tables
       WHERE table_schema = v_schema AND table_name = 'stock_adjustments'
    ) THEN
      EXECUTE format(
        'ALTER TABLE %I.stock_adjustments
           DROP CONSTRAINT IF EXISTS stock_adjustments_adjustment_type_check',
        v_schema
      );
      EXECUTE format(
        'ALTER TABLE %I.stock_adjustments
           ADD CONSTRAINT stock_adjustments_adjustment_type_check
           CHECK (adjustment_type IN (''count'',''damage'',''theft'',''found'',''quality_reject'',''sample'',''other'',''ceo_override''))',
        v_schema
      );
      EXECUTE format(
        'ALTER TABLE %I.stock_adjustments
           ADD COLUMN IF NOT EXISTS reverses_adjustment_id UUID
             REFERENCES %I.stock_adjustments (adjustment_id) ON DELETE SET NULL',
        v_schema, v_schema
      );
      EXECUTE format(
        'CREATE UNIQUE INDEX IF NOT EXISTS %I
           ON %I.stock_adjustments (reverses_adjustment_id)
           WHERE reverses_adjustment_id IS NOT NULL',
        'uq_' || v_schema || '_stock_adjustments_reverses', v_schema
      );
    END IF;
  END LOOP;
END $$;

-- ============================================================
-- Verify
--   SELECT table_schema, column_name
--     FROM information_schema.columns
--    WHERE table_name = 'stock_adjustments'
--      AND column_name = 'reverses_adjustment_id';
--   Expected: present in pixiegirl + faitlynhair.
-- ============================================================
