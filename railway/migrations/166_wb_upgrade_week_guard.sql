-- A legacy zero-only rule is an opt-in. Keep all unrelated settings intact.
WITH upgraded AS (
  UPDATE wb_price_protection
  SET week_guard=true, auto_zero_enabled=false, auto_zero_lock=false,
      updated_at=(extract(epoch FROM now())*1000)::bigint
  WHERE auto_zero_enabled
  RETURNING market,nm_id,manual_price_lock,promo_block
)
DELETE FROM wb_price_update_queue q USING upgraded u
WHERE q.market=u.market AND q.nm_id=u.nm_id
  AND NOT u.manual_price_lock AND NOT u.promo_block
  AND q.source='protection' AND q.status IN ('pending','held')
  AND q.upload_id=0 AND q.desired_discount=0;
