-- Independent, small daily totals, never modify stock or inventory records.
CREATE TABLE IF NOT EXISTS available_stock_history (
  day BIGINT PRIMARY KEY,
  captured_at BIGINT NOT NULL,
  totals JSONB NOT NULL,
  source TEXT NOT NULL
);
