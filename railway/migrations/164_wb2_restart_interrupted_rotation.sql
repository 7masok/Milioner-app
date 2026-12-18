-- One-off restart requested for the interrupted 21-day WB2 rotation.
-- Do not touch a replacement plan, a stopped plan, or any campaign rules.
WITH stamp AS (SELECT floor(extract(epoch FROM now())*1000)::bigint AS ms,
                     now() AT TIME ZONE 'Asia/Almaty' AS local_time)
UPDATE wb_ad_experiments AS x
SET plan=x.plan || jsonb_build_object('startAt',stamp.ms,'startDate',to_char(stamp.local_time,'YYYY-MM-DD'),
                                      'switchTime',to_char(stamp.local_time,'HH24:MI')),
    runtime=jsonb_build_object('rotationDay',1,'slotRequestedAt',stamp.ms,
      'history',coalesce(x.runtime->'history','[]'::jsonb) ||
        jsonb_build_array(jsonb_build_object('day',1,'at',stamp.ms,'state','Новый отсчёт после прерванного теста'))),
    updated_at=stamp.ms, version=x.version+1
FROM stamp
WHERE x.market='WB2' AND x.enabled AND NOT x.stopping
  AND x.plan->>'days'='21' AND x.plan->'campaignIds' @> '[41144567]'::jsonb
  AND x.plan->>'startDate'='2026-12-07'
  AND x.runtime->>'day'='12' AND x.runtime->>'state'='blocked'
  AND x.runtime->>'error' LIKE 'Кампания поставлена на паузу вне теста%';
