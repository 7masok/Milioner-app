CREATE TABLE IF NOT EXISTS wb_query_immunity (
 market text NOT NULL,campaign_id bigint NOT NULL,nm_id bigint NOT NULL,query text NOT NULL,
 orders bigint NOT NULL,views bigint NOT NULL,clicks bigint,cart_adds bigint,
 PRIMARY KEY(market,campaign_id,nm_id,query)
);
-- WB returns aggregate counters. Give previously converting queries a full first interval.
INSERT INTO wb_query_immunity
SELECT market,campaign_id,nm_id,query,sum(orders),sum(views),
 CASE WHEN count(clicks)=count(*) THEN sum(clicks) END,
 CASE WHEN count(cart_adds)=count(*) THEN sum(cart_adds) END
FROM wb_query_stats GROUP BY market,campaign_id,nm_id,query
HAVING sum(orders)>0 AND count(orders)=count(*) AND count(views)=count(*)
ON CONFLICT DO NOTHING;
