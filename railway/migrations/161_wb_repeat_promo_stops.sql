-- Re-arm only historical one-shot stops whose block was created by that exact
-- trigger and whose protection/stop was not subsequently edited by the seller.
WITH released AS (
  UPDATE wb_price_protection AS p SET promo_block=false
    FROM wb_promo_stops AS s
    WHERE p.market=s.market AND p.nm_id=s.nm_id
      AND p.promo_block AND NOT s.enabled AND s.triggered_at>0
      AND p.updated_at=s.triggered_at
      AND EXISTS (SELECT 1 FROM wb_control_history AS h
        WHERE h.market=s.market AND h.nm_id=s.nm_id
          AND h.action='promo-stop-trigger' AND h.actor='system' AND h.created_at=s.triggered_at)
      AND NOT EXISTS (SELECT 1 FROM wb_control_history AS h
        WHERE h.market=s.market AND h.nm_id=s.nm_id AND h.created_at>=s.triggered_at
          AND h.action IN ('promo-stop','price-protection','discount-block'))
    RETURNING p.market,p.nm_id
)
UPDATE wb_promo_stops AS s SET enabled=true
  FROM released AS r WHERE s.market=r.market AND s.nm_id=r.nm_id;
