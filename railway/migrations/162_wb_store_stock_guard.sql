CREATE TABLE IF NOT EXISTS wb_store_stock_guard (
  store_id TEXT PRIMARY KEY CHECK (store_id IN ('WB1','WB2','WB3')),
  source TEXT NOT NULL CHECK (source IN ('fbs','fbo','both')),
  updated_at BIGINT NOT NULL
);
