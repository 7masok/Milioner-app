-- Campaign-specific stock rule: keep existing 5-day settings and migrate any
-- previously active 7-day advertising guard by verified campaign/article ID.
ALTER TABLE wb_ad_limits ADD COLUMN IF NOT EXISTS low_stock_days INTEGER NOT NULL DEFAULT 5 CHECK(low_stock_days BETWEEN 1 AND 365);

UPDATE wb_ad_limits SET low_stock_mode='pause',low_stock_days=7 WHERE week_paused;

INSERT INTO wb_ad_limits(market,campaign_id,low_stock_mode,low_stock_days,updated_at)
SELECT DISTINCT s.market,(c->>'id')::bigint,'pause',7,(extract(epoch FROM now())*1000)::bigint
FROM wb_ads_snapshots s
CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(s.payload->'campaigns')='array' THEN s.payload->'campaigns' ELSE '[]'::jsonb END) AS item(c)
JOIN wb_price_protection p ON p.market=s.market AND p.nm_id::text=c->'nmIds'->>0 AND p.week_guard
WHERE (c->>'id') ~ '^[1-9][0-9]*$'
 AND jsonb_array_length(CASE WHEN jsonb_typeof(c->'nmIds')='array' THEN c->'nmIds' ELSE '[]'::jsonb END)=1
ON CONFLICT(market,campaign_id) DO UPDATE SET low_stock_mode='pause',low_stock_days=GREATEST(wb_ad_limits.low_stock_days,7);

-- Existing price-bound campaigns can be absent temporarily from a list snapshot.
DO $migration$
BEGIN
 IF to_regclass('wb_price_ads') IS NOT NULL THEN
  INSERT INTO wb_ad_limits(market,campaign_id,low_stock_mode,low_stock_days,updated_at)
  SELECT DISTINCT a.market,a.cid,'pause',7,(extract(epoch FROM now())*1000)::bigint
  FROM wb_price_ads a JOIN wb_price_protection p ON p.market=a.market AND p.nm_id=a.nm AND p.week_guard
  WHERE a.cid IS NOT NULL AND a.cid>0
  ON CONFLICT(market,campaign_id) DO UPDATE SET low_stock_mode='pause',low_stock_days=GREATEST(wb_ad_limits.low_stock_days,7);
 END IF;
END
$migration$;
