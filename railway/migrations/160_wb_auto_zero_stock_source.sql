ALTER TABLE wb_price_protection
  ADD COLUMN IF NOT EXISTS auto_zero_stock_source TEXT
  CHECK (auto_zero_stock_source IN ('fbs', 'fbo', 'both'));
