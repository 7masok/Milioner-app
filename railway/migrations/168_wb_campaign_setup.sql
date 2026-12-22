CREATE TABLE IF NOT EXISTS wb_campaign_setup (
 market text NOT NULL, campaign_id bigint NOT NULL, configured_at bigint NOT NULL,
 PRIMARY KEY(market,campaign_id)
);
-- Only campaigns in the pre-release snapshot are grandfathered.
INSERT INTO wb_campaign_setup(market,campaign_id,configured_at)
SELECT s.market,(c->>'id')::bigint,0 FROM wb_ads_snapshots s
CROSS JOIN LATERAL jsonb_array_elements(s.payload->'campaigns') c
WHERE c->>'status' IN ('4','9','11') AND c->>'id' ~ '^[1-9][0-9]*$'
ON CONFLICT DO NOTHING;
