-- The price worker only tests demand on days with observed available stock.
CREATE TABLE IF NOT EXISTS kaspi_price_test_stock_days (
  day date PRIMARY KEY,
  product_ids text[] NOT NULL,
  hours integer NOT NULL CHECK (hours BETWEEN 0 AND 16777215)
);
