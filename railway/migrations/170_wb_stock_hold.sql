-- Retain the original reserve and pause date across worker restarts.
ALTER TABLE wb_ad_limits ADD COLUMN IF NOT EXISTS stock_hold JSONB;
