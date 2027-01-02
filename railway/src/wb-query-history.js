import express from 'express';
import {requireConfiguredSession} from './auth.js';
import {createHash} from 'node:crypto';
import {asyncRoute,requireTrustedOrigin,noStore} from './http.js';
import {queryDay,shiftDay,queryRule,queryVerdict,canAutoExclude,queryWindows,normalizeQueryStats,normalizeDailyQueryStats} from './wb-query-history-model.js';
const API='https://advert-api.wildberries.ru',SLOT=12*60*1000+5000;
const QUERY_PAGE_SIZE=40;
// Legacy records only persisted error.message; recover only known transport
// failures, never an authentication, validation or quota rejection.
const LEGACY_NETWORK_ERRORS=['fetch failed','This operation was aborted','The operation was aborted','The operation was aborted.'];
const RETRY_MESSAGE='Временный сбой связи с WB · повторим';
function transientQueryError(error){
 const status=Number(error?.status||0);
 return status===408||status>=500&&status<600||
  (!status&&(error?.name==='AbortError'||error?.name==='TimeoutError'||LEGACY_NETWORK_ERRORS.includes(String(error?.message||''))));
}
// The cluster endpoint independently reports explicit active/excluded membership
// (only clusters with >=100 views). It is NEVER a complete minus-list for a write.
// Absent, archived, malformed or contradictory membership is unknown.
export function wbClusterMembership(data,id,nm,query){
 const groups=Array.isArray(data?.items)?data.items.filter(x=>x&&Number(x.advertId)===Number(id)&&Number(x.nmId)===Number(nm)):[];
 if(groups.length!==1)return null;
 const q=groups[0].normQueries;
 if(!q||typeof q!=='object')return null;
 const keys=['active','excluded','archived'];
 if(keys.some(k=>q[k]!=null&&(!Array.isArray(q[k])||q[k].some(x=>typeof x!=='string'))))return null;
 const hit=keys.filter(k=>q[k]?.includes(query));
 return hit.length===1&&hit[0]!=='archived'?hit[0]:null;
}
const EXCLUDED_QUERY_STATES=new Set(['confirmed','restore_pending','restore_checking','restore_error']);
const QUERY_SORTS={samplesAsc:['samples',1],samplesDesc:['samples',-1],viewsAsc:['views',1],viewsDesc:['views',-1],clicksAsc:['clicks',1],clicksDesc:['clicks',-1],ordersDesc:['orders',-1]};
const identifier=value=>{const n=Number(value);if(!Number.isSafeInteger(n)||n<1)throw Object.assign(Error('Неверный идентификатор'),{status:400});return n;};
const marketId=value=>{if(!['WB','WB2'].includes(String(value)))throw Object.assign(Error('Неверный магазин'),{status:400});return String(value);};
// Existing source anchors define disjoint seven-day intervals. Extending
// one backwards by whole weeks preserves every saved window and immunity offset.
export function expandedQueryAnchor(anchor, historyStart) {
 const first=String(historyStart||'').slice(0,10);
 if(!/^\d{4}-\d{2}-\d{2}$/.test(first)||!Number.isFinite(Date.parse(first))||first>=anchor)return anchor;
 const weeks=Math.ceil((Date.parse(anchor)-Date.parse(first))/(7*86400000));
 return shiftDay(anchor,-7*weeks);
}
function newQueryAnchor(earliest,historyStart,today){
 const start=String(historyStart||'').slice(0,10);
 return /^\d{4}-\d{2}-\d{2}$/.test(start)&&Number.isFinite(Date.parse(start))&&start<=today?start:earliest;
}
export async function replaceQueryWindow(db,job,rows,now){
 await db.query('DELETE FROM wb_query_stats WHERE market=$1 AND campaign_id=$2 AND nm_id=$3 AND date_from=$4',[job.market,job.campaign_id,job.nm_id,job.date_from]);
 if(rows.length)await db.query(`INSERT INTO wb_query_stats(market,campaign_id,nm_id,date_from,query,views,clicks,cart_adds,orders,spend,currency)
 SELECT $1,$2,$3,$4,r.query,r.views,r.clicks,r."cartAdds",r.orders,r.spend,r.currency
 FROM jsonb_to_recordset($5::jsonb) AS r(query text,views bigint,clicks bigint,"cartAdds" bigint,orders bigint,spend numeric,currency text)`,
 [job.market,job.campaign_id,job.nm_id,job.date_from,JSON.stringify(rows)]);
 await db.query('UPDATE wb_query_windows SET synced_at=$5,last_error=\'\',attempted_at=$5 WHERE market=$1 AND campaign_id=$2 AND nm_id=$3 AND date_from=$4',[job.market,job.campaign_id,job.nm_id,job.date_from,now]);
 // The collector loads newest windows first. Older backfill is not new exposure.
 if(Number(job.synced_at)===0)await db.query(`UPDATE wb_query_immunity b SET
   views=b.views+s.views,clicks=b.clicks+s.clicks,cart_adds=b.cart_adds+s.cart_adds,
   orders=b.orders+s.orders
 FROM wb_query_stats s
 WHERE s.market=$1 AND s.campaign_id=$2 AND s.nm_id=$3 AND s.date_from=$4
 AND s.orders IS NOT NULL AND s.views IS NOT NULL
 AND (b.market,b.campaign_id,b.nm_id,b.query)=(s.market,s.campaign_id,s.nm_id,s.query)
 AND EXISTS(SELECT 1 FROM wb_query_windows w WHERE w.market=$1 AND w.campaign_id=$2
 AND w.nm_id=$3 AND w.date_from>$4 AND w.synced_at>0)`,[job.market,job.campaign_id,job.nm_id,job.date_from]);
 // Record the first complete snapshot showing each new order, in this transaction.
 await db.query(`INSERT INTO wb_query_immunity AS b
 SELECT market,campaign_id,nm_id,query,sum(orders),sum(views),
   CASE WHEN count(clicks)=count(*) THEN sum(clicks) END,
   CASE WHEN count(cart_adds)=count(*) THEN sum(cart_adds) END
 FROM wb_query_stats WHERE market=$1 AND campaign_id=$2 AND nm_id=$3
 GROUP BY market,campaign_id,nm_id,query
 HAVING sum(orders)>0 AND count(orders)=count(*) AND count(views)=count(*)
 ON CONFLICT(market,campaign_id,nm_id,query) DO UPDATE SET
 orders=excluded.orders,views=excluded.views,clicks=excluded.clicks,cart_adds=excluded.cart_adds
 WHERE excluded.orders>b.orders`,[job.market,job.campaign_id,job.nm_id]);
}
export const QUERY_TOTALS_SQL=`SELECT s.nm_id::text AS "nmId",s.query,
 MAX(b.orders)::float8 AS "orderCount",MAX(b.views)::float8 AS "orderViews",
 MAX(b.clicks)::float8 AS "orderClicks",MAX(b.cart_adds)::float8 AS "orderCarts",
 CASE WHEN COUNT(s.views)=COUNT(*) THEN SUM(s.views)::float8 END AS views,
 CASE WHEN COUNT(s.clicks)=COUNT(*) THEN SUM(s.clicks)::float8 END AS clicks,
 CASE WHEN COUNT(s.cart_adds)=COUNT(*) THEN SUM(s.cart_adds)::float8 END AS "cartAdds",
 CASE WHEN COUNT(s.orders)=COUNT(*) THEN SUM(s.orders)::float8 END AS orders,
 CASE WHEN COUNT(s.spend)=COUNT(*) AND COUNT(DISTINCT s.currency)=1 THEN SUM(s.spend)::float8 END AS spend,
 CASE WHEN COUNT(DISTINCT s.currency)=1 THEN MIN(s.currency) ELSE '' END AS currency,
 MIN(s.date_from)::text AS "dateFrom",MAX(w.synced_at)::float8 AS "updatedAt"
 FROM wb_query_stats s JOIN wb_query_windows w USING(market,campaign_id,nm_id,date_from)
 LEFT JOIN wb_query_immunity b USING(market,campaign_id,nm_id,query)
 WHERE s.market=$1 AND s.campaign_id=$2 GROUP BY s.nm_id,s.query`;
export function createWbQueryHistory({db,tokenFor,request,snapshot,markets=['WB','WB2'],clock=Date.now,schedule=fn=>{const timer=setTimeout(fn,0);timer.unref();}}){
 const router=express.Router();router.use(noStore,requireConfiguredSession,requireTrustedOrigin);let busy=false,timer;const planned=new Map(),planGenerations=new Map(),reconcileOffsets=new Map();
 async function transaction(fn){const c=await db.connect();try{await c.query('BEGIN');const r=await fn(c);await c.query('COMMIT');return r;}catch(e){await c.query('ROLLBACK');throw e;}finally{c.release();}}
 async function wbCall(market,path,body){
  const token=await tokenFor(market);if(!token)throw Error('Не настроен токен WB');
  const scope=createHash('sha256').update(token).digest('hex')+':'+path,now=clock();
  const claim=await db.query(`INSERT INTO wb_query_cooldowns(scope,next_at) VALUES($1,$2) ON CONFLICT(scope) DO UPDATE SET next_at=EXCLUDED.next_at WHERE wb_query_cooldowns.next_at<=$3 RETURNING next_at`,[scope,now+(path==='/adv/v1/normquery/stats'?30*60*1000+5000:SLOT),now]);
  if(!claim.rows.length)throw Object.assign(Error('Ожидает следующего разрешённого запроса WB'),{cooldown:true});
  try{return await request(API+path,token,{method:'POST',body});}catch(e){
   if(e.retryAt)await db.query('UPDATE wb_query_cooldowns SET next_at=GREATEST(next_at,$2) WHERE scope=$1',[scope,Number(e.retryAt)]);
   // A WB (or warehouse) throttle is not a rejected minus-phrase command.
   if(Number(e.status)===429)e.cooldown=true;
   throw e;
  }
 }
 async function campaign(market,id){const s=await snapshot(market);const c=s?.campaigns?.find(x=>Number(x.id)===id);if(!c)throw Object.assign(Error('Кампания не найдена в сохранённых данных WB'),{status:404});return c;}
 async function track(market,id){const c=await campaign(market,id);if(!Array.isArray(c.nmIds)||!c.nmIds.length)throw Object.assign(Error('WB ещё не вернул артикулы кампании. Дождитесь обновления рекламы.'),{status:409});const today=queryDay(clock());for(const nm of c.nmIds||[]){const n=identifier(nm);await db.query(`INSERT INTO wb_query_sources(market,campaign_id,nm_id,first_day) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING`,[market,id,n,newQueryAnchor(shiftDay(today,-29),c.historyStart,today)]);}planned.delete(market);planGenerations.set(market,(planGenerations.get(market)||0)+1);return c;}
 async function totals(market,id){return (await db.query(QUERY_TOTALS_SQL,[market,id])).rows;}
 async function getRule(market,id){const r=await db.query('SELECT rule FROM wb_query_rules WHERE market=$1 AND campaign_id=$2',[market,id]);return queryRule(r.rows[0]?.rule);}
 async function list(market,id,{q='',filter='',sort='',page=1}={}){
  const rule=await getRule(market,id),all=await totals(market,id);
  const exclusions=(await db.query('SELECT nm_id::text AS "nmId",query,state,last_error AS "lastError" FROM wb_query_exclusions WHERE market=$1 AND campaign_id=$2',[market,id])).rows;
  const exclusionByQuery=new Map(exclusions.map(e=>[e.nmId+':'+e.query,e]));
  const search=String(q).trim().slice(0,200).toLocaleLowerCase('ru');
  const rows=all.filter(r=>r.query.toLocaleLowerCase('ru').includes(search)||r.nmId.includes(search))
   .map(r=>({...r,...queryVerdict(r,rule),exclusion:exclusionByQuery.get(r.nmId+':'+r.query)||null}));
  const filtered=rows.filter(r=>{
   if(filter==='active')return !EXCLUDED_QUERY_STATES.has(r.exclusion?.state);
   if(filter==='excluded')return EXCLUDED_QUERY_STATES.has(r.exclusion?.state);
   if(filter==='ready')return ['poor','poorClicks','good'].includes(r.state);
   return !['collecting','poor','poorClicks','unknown'].includes(filter)||r.state===filter;
  });
  const [metric,direction]=Object.hasOwn(QUERY_SORTS,sort)?QUERY_SORTS[sort]:QUERY_SORTS.samplesAsc;
  filtered.sort((a,b)=>(Number(a[metric]==null)-Number(b[metric]==null))
   ||direction*(Number(a[metric])-Number(b[metric]))||a.query.localeCompare(b.query,'ru')
   ||a.nmId.localeCompare(b.nmId,'en',{numeric:true}));
  const pages=Math.max(1,Math.ceil(filtered.length/QUERY_PAGE_SIZE));
  page=Number.isSafeInteger(Number(page))?Math.min(pages,Math.max(1,Number(page))):1;
  const offset=(page-1)*QUERY_PAGE_SIZE;
  const windows=(await db.query(`SELECT MIN(date_from)::text AS "dateFrom",MIN(date_from) FILTER(WHERE synced_at>0)::text AS "savedFrom",
   MAX(date_to) FILTER(WHERE synced_at>0)::text AS "savedTo",MAX(synced_at)::float8 AS "syncedAt",COUNT(*) FILTER(WHERE synced_at=0)::int AS pending,
   COUNT(*) FILTER(WHERE synced_at=0 AND date_to<$3)::int AS "historicalPending",
   (ARRAY_AGG(last_error ORDER BY attempted_at DESC) FILTER(WHERE last_error<>''))[1] AS error
   FROM wb_query_windows WHERE market=$1 AND campaign_id=$2`,[market,id,shiftDay(queryDay(clock()),-29)])).rows[0];
  return {ok:true,market,campaignId:id,rule,rows:filtered.slice(offset,offset+QUERY_PAGE_SIZE),total:filtered.length,allTotal:all.length,page,pages,history:windows||{},tracked:(await db.query('SELECT 1 FROM wb_query_sources WHERE market=$1 AND campaign_id=$2 LIMIT 1',[market,id])).rows.length>0};
 }
 router.get('/:market/:id',asyncRoute(async(req,res)=>res.json(await list(marketId(req.params.market),identifier(req.params.id),req.query))));
 router.post('/:market/:id/collect',asyncRoute(async(req,res)=>{const m=marketId(req.params.market),id=identifier(req.params.id);await track(m,id);const data=await list(m,id);schedule(()=>collectNow(m));res.json(data);}));
 router.put('/:market/:id',requireTrustedOrigin,asyncRoute(async(req,res)=>{const m=marketId(req.params.market),id=identifier(req.params.id),rule=queryRule(req.body);await track(m,id);await db.query(`INSERT INTO wb_query_rules(market,campaign_id,rule,updated_at) VALUES($1,$2,$3::jsonb,$4) ON CONFLICT(market,campaign_id) DO UPDATE SET rule=EXCLUDED.rule,updated_at=EXCLUDED.updated_at`,[m,id,JSON.stringify(rule),clock()]);if(!rule.autoExclude)await db.query("UPDATE wb_query_exclusions SET state='cancelled',updated_at=$3 WHERE market=$1 AND campaign_id=$2 AND source='auto' AND state='pending'",[m,id,clock()]);res.json(await list(m,id,req.query));}));
 router.post('/:market/:id/exclude',requireTrustedOrigin,asyncRoute(async(req,res)=>{const m=marketId(req.params.market),id=identifier(req.params.id),nm=identifier(req.body.nmId),query=String(req.body.query||'');await campaign(m,id);const exists=await db.query('SELECT 1 FROM wb_query_stats WHERE market=$1 AND campaign_id=$2 AND nm_id=$3 AND query=$4 LIMIT 1',[m,id,nm,query]);if(!exists.rows.length)throw Object.assign(Error('Запрос не найден в сохранённой статистике'),{status:400});await queueExclusion(m,id,nm,query);res.json({ok:true,state:'pending'});}));
 router.post('/:market/:id/restore',requireTrustedOrigin,asyncRoute(async(req,res)=>{
  const m=marketId(req.params.market),id=identifier(req.params.id),nm=identifier(req.body.nmId),query=String(req.body.query||'');
  await campaign(m,id);
  const result=await db.query("UPDATE wb_query_exclusions SET state='restore_pending',source='manual',last_error='',updated_at=$5 WHERE market=$1 AND campaign_id=$2 AND nm_id=$3 AND query=$4 AND state IN ('confirmed','restore_error') RETURNING state",[m,id,nm,query,clock()]);
  if(!result.rows.length){
   const current=(await db.query('SELECT state FROM wb_query_exclusions WHERE market=$1 AND campaign_id=$2 AND nm_id=$3 AND query=$4',[m,id,nm,query])).rows[0]?.state;
   if(!['restore_pending','restore_checking','restored'].includes(current))throw Object.assign(Error('Нет подтверждённого исключения для восстановления'),{status:409});
   return res.json({ok:true,state:current});
  }
  res.json({ok:true,state:'restore_pending'});
 }));
 async function queueExclusion(m,id,nm,query,source='manual'){
  const conflict=source==='manual'?"DO UPDATE SET state='pending',source='manual',last_error='',updated_at=EXCLUDED.updated_at WHERE wb_query_exclusions.state IN ('error','cancelled','restored')":"DO UPDATE SET state='pending',last_error='',updated_at=EXCLUDED.updated_at WHERE wb_query_exclusions.source='auto' AND (wb_query_exclusions.state='cancelled' OR (wb_query_exclusions.state='error' AND (wb_query_exclusions.last_error='WB не подтвердил текущий список минус-фраз' OR wb_query_exclusions.last_error=ANY($7::text[]))))";
  await db.query(`INSERT INTO wb_query_exclusions(market,campaign_id,nm_id,query,state,source,updated_at) VALUES($1,$2,$3,$4,'pending',$5,$6) ON CONFLICT(market,campaign_id,nm_id,query) ${conflict}`,source==='manual'?[m,id,nm,query,source,clock()]:[m,id,nm,query,source,clock(),LEGACY_NETWORK_ERRORS]);
 }

 async function syncOne(market){
  const today=queryDay(clock()),earliest=shiftDay(today,-29);
  const campaigns=(await snapshot(market))?.campaigns||[];
  // Rebuild the window plan when membership/day changes, on explicit tracking,
  // or at least every 15 minutes. Cooldowns and pending commands still run each minute.
  const signature=JSON.stringify([today,campaigns.map(c=>[c.id,c.status,c.paymentType,c.nmIds,c.historyStart])]);
  const prior=planned.get(market),generation=planGenerations.get(market)||0;
  if(!prior||prior.signature!==signature||clock()-prior.at>=15*60*1000){
  // Collect all eligible CPM/CPC campaigns, even if the owner never opens their
  // query panel. Tracking does not create or change exclusion rules.
  for(const c of campaigns.filter(x=>[7,9,11].includes(Number(x.status))&&['cpm','cpc'].includes(String(x.paymentType).toLowerCase()))){
   for(const nm of c.nmIds||[]){
    if(!Number.isSafeInteger(Number(nm))||Number(nm)<=0)continue;
    await db.query(`INSERT INTO wb_query_sources(market,campaign_id,nm_id,first_day) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING`,[market,identifier(c.id),Number(nm),newQueryAnchor(earliest,c.historyStart,today)]);
   }
  }
  const sources=(await db.query('SELECT * FROM wb_query_sources WHERE market=$1',[market])).rows;
  const saved=(await db.query('SELECT campaign_id,nm_id,date_from::text AS f,date_to::text AS t FROM wb_query_windows WHERE market=$1',[market])).rows;
  const byCampaign=new Map(campaigns.map(c=>[Number(c.id),c]));
  const known=new Map(saved.map(w=>[[w.campaign_id,w.nm_id,w.f].join(':'),w.t]));
  const windows=[];
  for(const source of sources){
   const original=String(source.first_day instanceof Date?source.first_day.toISOString():source.first_day).slice(0,10);
   const c=byCampaign.get(Number(source.campaign_id));
   const first=expandedQueryAnchor(original,c?.historyStart);
   // An interval ending before confirmed creation has no activity to collect.
   const knownStart=String(c?.historyStart||'');
   if(/^\d{4}-\d{2}-\d{2}$/.test(knownStart))await db.query(`UPDATE wb_query_windows SET synced_at=$4,last_error='' WHERE market=$1 AND campaign_id=$2 AND nm_id=$3 AND synced_at=0 AND date_to<$5`,[market,source.campaign_id,source.nm_id,clock(),knownStart]);
   if(first<original)await db.query('UPDATE wb_query_sources SET first_day=$4 WHERE market=$1 AND campaign_id=$2 AND nm_id=$3',[market,source.campaign_id,source.nm_id,first]);
   for(const w of queryWindows(first,today)){
    if((c?.historyStart&&w.to<c.historyStart)||known.get([source.campaign_id,source.nm_id,w.from].join(':'))===w.to)continue;
    windows.push({campaign_id:source.campaign_id,nm_id:source.nm_id,date_from:w.from,date_to:w.to});
   }
  }
  if(windows.length)await db.query(`INSERT INTO wb_query_windows(market,campaign_id,nm_id,date_from,date_to)
   SELECT $1,campaign_id,nm_id,date_from,date_to FROM jsonb_to_recordset($2::jsonb)
    AS w(campaign_id bigint,nm_id bigint,date_from date,date_to date)
   ON CONFLICT(market,campaign_id,nm_id,date_from) DO UPDATE SET date_to=GREATEST(wb_query_windows.date_to,EXCLUDED.date_to)`,[market,JSON.stringify(windows)]);
  if((planGenerations.get(market)||0)===generation)planned.set(market,{signature,at:clock(),sourceCount:sources.length});
  }
  // Historical segments are collected once if available, then remain frozen.
  // Recent missing segments first, older ones next; failed old requests retry
  // slowly (one day) and keep the gap visible. No daily reset of accumulated totals.
  if(!planned.get(market)?.sourceCount)return;
  const token=await tokenFor(market);if(!token)return;
  const cpcIds=campaigns.filter(c=>String(c.paymentType).toLowerCase()==='cpc').map(c=>Number(c.id));
  const scope=createHash('sha256').update(token).digest('hex');
  const cooldowns=(await db.query('SELECT scope,next_at FROM wb_query_cooldowns WHERE scope=ANY($1::text[])',[[scope+':/adv/v0/normquery/stats',scope+':/adv/v1/normquery/stats']])).rows;
  const open=path=>!cooldowns.some(x=>x.scope===scope+':'+path&&Number(x.next_at)>clock());
  const cpmOpen=open('/adv/v0/normquery/stats'),cpcOpen=open('/adv/v1/normquery/stats');
  if(!cpmOpen&&!cpcOpen)return;
  const job=(await db.query(`SELECT *,date_from::text AS date_from,date_to::text AS date_to FROM wb_query_windows WHERE market=$1 AND ((date_to >= $2 AND (attempted_at=0 OR attempted_at<$3)) OR (date_to < $2 AND synced_at=0 AND (attempted_at=0 OR attempted_at<$4))) AND (($5::boolean AND NOT(campaign_id=ANY($7::bigint[]))) OR ($6::boolean AND campaign_id=ANY($7::bigint[]))) ORDER BY CASE WHEN date_to >= $2 AND (synced_at=0 OR synced_at<$8) THEN 0 WHEN synced_at=0 THEN 1 ELSE 2 END,attempted_at ASC,wb_query_windows.date_from DESC,campaign_id,nm_id LIMIT 1`,[market,earliest,clock()-60*60*1000,clock()-24*60*60*1000,cpmOpen,cpcOpen,cpcIds,clock()-12*60*60*1000])).rows[0];
  if(!job)return;
  let jobs=[job];
  const isCpc=cpcIds.includes(Number(job.campaign_id));
  try{
   jobs=(await db.query(`SELECT *,date_from::text AS date_from,date_to::text AS date_to FROM wb_query_windows WHERE market=$1 AND date_from=$2 AND date_to=$3 AND (attempted_at=0 OR attempted_at<$4) AND ($5::boolean OR synced_at=0) AND ((campaign_id=ANY($6::bigint[]))=$7::boolean) ORDER BY campaign_id,nm_id LIMIT 100`,[market,job.date_from,job.date_to,clock()-(job.date_to>=earliest?60:24*60)*60*1000,job.date_to>=earliest,cpcIds,isCpc])).rows;
   const data=await wbCall(market,isCpc?'/adv/v1/normquery/stats':'/adv/v0/normquery/stats',{from:job.date_from,to:job.date_to,items:jobs.map(j=>isCpc?({advertId:Number(j.campaign_id),nmId:Number(j.nm_id)}):({advert_id:Number(j.campaign_id),nm_id:Number(j.nm_id)}))});
   for(const j of jobs){try{const rows=isCpc?normalizeDailyQueryStats(data,j.campaign_id,j.nm_id,j.date_from,j.date_to):normalizeQueryStats(data,j.campaign_id,j.nm_id);await transaction(c=>replaceQueryWindow(c,j,rows,clock()));}catch(e){await db.query('UPDATE wb_query_windows SET last_error=$5,attempted_at=$6 WHERE market=$1 AND campaign_id=$2 AND nm_id=$3 AND date_from=$4',[market,j.campaign_id,j.nm_id,j.date_from,String(e.message).slice(0,500),clock()]);}}
  }catch(e){if(!e.cooldown)for(const j of jobs)await db.query('UPDATE wb_query_windows SET last_error=$5,attempted_at=$6 WHERE market=$1 AND campaign_id=$2 AND nm_id=$3 AND date_from=$4',[market,j.campaign_id,j.nm_id,j.date_from,String(e.message).slice(0,500),clock()]);}
 }
 async function historicalPending(market,id){
  return (await db.query('SELECT 1 FROM wb_query_windows WHERE market=$1 AND campaign_id=$2 AND synced_at=0 LIMIT 1',[market,id])).rows.length>0;
 }
 async function exclusionsOne(market){
  // Recover former non-confirmation records. These are not WB rejections.
  // The original intent/source is retained; an automatic pending exclusion
  // is still rechecked against current thresholds before any write.
  await db.query(`UPDATE wb_query_exclusions SET state=CASE
    WHEN state='error' AND last_error='WB не подтвердил исключение. Повторите после проверки списка в кабинете.' THEN 'checking'
    WHEN state='restore_error' AND last_error='WB не подтвердил возврат. Можно повторить.' THEN 'restore_checking'
    WHEN state='restore_error' THEN 'restore_pending' ELSE 'pending' END,last_error=''
    WHERE market=$1 AND ((state='error' AND (last_error='WB не подтвердил исключение. Повторите после проверки списка в кабинете.' OR (source='manual' AND last_error='WB не подтвердил текущий список минус-фраз')))
    OR (state='restore_error' AND last_error IN ('WB не подтвердил текущий список минус-фраз','WB не подтвердил возврат. Можно повторить.'))
    OR (state IN ('error','restore_error') AND source='manual' AND last_error=ANY($2::text[])))`,[market,LEGACY_NETWORK_ERRORS]);
  const pending=(await db.query(`SELECT e.* FROM wb_query_exclusions e WHERE e.market=$1 AND e.state IN ('pending','checking','restore_pending','restore_checking') AND (e.last_error='' OR e.updated_at<=$2) AND (e.source<>'auto' OR e.state='checking' OR NOT EXISTS (SELECT 1 FROM wb_query_windows w WHERE w.market=e.market AND w.campaign_id=e.campaign_id AND w.synced_at=0)) ORDER BY e.updated_at LIMIT 1`,[market,clock()-SLOT])).rows[0];if(!pending)return;
  const {campaign_id:id,nm_id:nm,query}=pending;
  const restoring=pending.state==='restore_pending'||pending.state==='restore_checking';
  const defer=reason=>db.query('UPDATE wb_query_exclusions SET updated_at=$5,last_error=$6 WHERE market=$1 AND campaign_id=$2 AND nm_id=$3 AND query=$4',[market,id,nm,query,clock(),reason]);
  if(pending.source==='auto'&&pending.state==='pending'){
   const rule=await getRule(market,Number(id)),row=(await totals(market,Number(id))).find(x=>Number(x.nmId)===Number(nm)&&x.query===query);
   if(await historicalPending(market,id))return;
   if(pending.last_error===RETRY_MESSAGE){
    const health=(await db.query("SELECT MIN(synced_at)::float8 AS last,COUNT(*) FILTER(WHERE synced_at=0 OR last_error<>'')::int AS pending FROM wb_query_windows WHERE market=$1 AND campaign_id=$2 AND date_to >= $3",[market,id,shiftDay(queryDay(clock()),-29)])).rows[0];
    if(!health?.last||Number(health.pending)>0||clock()-Number(health.last)>24*60*60*1000){await defer(RETRY_MESSAGE);return;}
   }
   if(!row||!canAutoExclude(row,rule)){await db.query("UPDATE wb_query_exclusions SET state='cancelled',last_error='',updated_at=$5 WHERE market=$1 AND campaign_id=$2 AND nm_id=$3 AND query=$4",[market,id,nm,query,clock()]);return;}
  }
  let phase='get-minus';
  try{
   const data=await wbCall(market,'/adv/v0/normquery/get-minus',{items:[{advert_id:Number(id),nm_id:Number(nm)}]});
   const items=Array.isArray(data?.items)?data.items:null;
   const group=items?.find(x=>x&&Number(x.advert_id)===Number(id)&&Number(x.nm_id)===Number(nm));
   const reason=!items?'нет массива items':!group?'нет списка для кампании и артикула':!Array.isArray(group.norm_queries)?(group.norm_queries===null?'список norm_queries = null':'нет массива norm_queries'):group.norm_queries.some(x=>typeof x!=='string')?'неверный формат минус-фразы':'';
   if(reason){
    // Never infer an empty minus-list from a missing/invalid response.
    // Record only structural facts, not tokens or the contents of the phrases.
    console.warn('WB minus-list not confirmed',{market,campaignId:Number(id),nmId:Number(nm),reason,itemCount:items?.length??null});
    await defer('WB не подтвердил текущий список минус-фраз: '+reason);return;
   }
   if(restoring){
    if(!group.norm_queries.includes(query)){
     await db.query("UPDATE wb_query_exclusions SET state='restored',source='manual',updated_at=$5,last_error='' WHERE market=$1 AND campaign_id=$2 AND nm_id=$3 AND query=$4",[market,id,nm,query,clock()]);return;
    }
    if(pending.state==='restore_checking'){await defer('WB ещё не подтвердил возврат');return;}
    // WB overwrites the entire minus-list: retain every other exact phrase.
    phase='set-minus';
    await wbCall(market,'/adv/v0/normquery/set-minus',{advert_id:Number(id),nm_id:Number(nm),norm_queries:group.norm_queries.filter(value=>value!==query)});
    await db.query("UPDATE wb_query_exclusions SET state='restore_checking',updated_at=$5,last_error='' WHERE market=$1 AND campaign_id=$2 AND nm_id=$3 AND query=$4",[market,id,nm,query,clock()]);return;
   }
   if(group.norm_queries.includes(query)){await db.query(`UPDATE wb_query_exclusions SET state='confirmed',updated_at=$5,last_error='' WHERE market=$1 AND campaign_id=$2 AND nm_id=$3 AND query=$4`,[market,id,nm,query,clock()]);return;}
   if(pending.state==='checking'){await defer('WB ещё не подтвердил исключение');return;}
   if(group.norm_queries.length>=1000)throw Error('Достигнут лимит 1000 минус-фраз WB');
   phase='set-minus';
   await wbCall(market,'/adv/v0/normquery/set-minus',{advert_id:Number(id),nm_id:Number(nm),norm_queries:[...group.norm_queries,query]});
   await db.query(`UPDATE wb_query_exclusions SET state='checking',updated_at=$5,last_error='' WHERE market=$1 AND campaign_id=$2 AND nm_id=$3 AND query=$4`,[market,id,nm,query,clock()]);
  }catch(e){
   if(e.cooldown)return;
   if(transientQueryError(e)){
    // Keep the original intent and state. Every retry starts by reading the
    // full minus-list; if a timed-out write actually applied, confirm without
    // repeating it. The persistent endpoint slot and updated_at throttle retry.
    console.warn('WB minus-list transport retry',{market,campaignId:Number(id),nmId:Number(nm),phase,status:Number(e.status||0)});
    await defer(RETRY_MESSAGE);return;
   }
   await db.query(`UPDATE wb_query_exclusions SET state=$7,updated_at=$5,last_error=$6 WHERE market=$1 AND campaign_id=$2 AND nm_id=$3 AND query=$4`,[market,id,nm,query,clock(),String(e.message).slice(0,500),restoring?'restore_error':'error']);
  }
 }
 async function reconcileUnconfirmed(market){
  const rows=(await db.query(`SELECT market,campaign_id,nm_id,query,state,source,updated_at,last_error FROM wb_query_exclusions
   WHERE market=$1 AND (
    (state IN ('pending','checking','restore_pending','restore_checking') AND
     (last_error LIKE 'WB не подтвердил текущий список минус-фраз:%' OR last_error IN ($2,'WB ещё не подтвердил исключение','WB ещё не подтвердил возврат')))
    OR (state='error' AND source='auto' AND (last_error=ANY($3::text[]) OR last_error='WB не подтвердил текущий список минус-фраз'))
   ) ORDER BY campaign_id,nm_id,query`,[market,RETRY_MESSAGE,LEGACY_NETWORK_ERRORS])).rows;
  if(!rows.length)return;
  const pairs=[...new Map(rows.map(r=>[r.campaign_id+':'+r.nm_id,{advertId:Number(r.campaign_id),nmId:Number(r.nm_id)}])).values()];
  const offset=(reconcileOffsets.get(market)||0)%pairs.length;
  const selected=pairs.slice(offset,offset+100);
  let data;
  try{data=await wbCall(market,'/adv/v0/normquery/list',{items:selected});}
  catch(e){if(!e.cooldown)console.warn('WB cluster reconciliation unavailable',JSON.stringify({market,status:Number(e.status||0)}));return;}
  reconcileOffsets.set(market,(offset+selected.length)%pairs.length);
  const selectedKeys=new Set(selected.map(r=>r.advertId+':'+r.nmId));
  for(const r of rows){
   if(!selectedKeys.has(r.campaign_id+':'+r.nm_id))continue;
   const membership=wbClusterMembership(data,r.campaign_id,r.nm_id,r.query);
   const restoring=r.state==='restore_pending'||r.state==='restore_checking';
   // Only actual explicit evidence can close an uncertain operation. Legacy auto
   // errors that are still active are cleared and then evaluated by the normal
   // autoQueue gates; never enqueue a new write from this read-only path.
   const state=restoring?(membership==='active'?'restored':null):
     membership==='excluded'?'confirmed':membership==='active'&&r.state==='error'&&r.source==='auto'?'cancelled':null;
   if(!state)continue;
   const changed=await db.query(`UPDATE wb_query_exclusions SET state=$5,last_error='',updated_at=$6
    WHERE market=$1 AND campaign_id=$2 AND nm_id=$3 AND query=$4
    AND state=$7 AND source=$8 AND updated_at=$9 AND last_error=$10 RETURNING state`,
    [market,r.campaign_id,r.nm_id,r.query,state,clock(),r.state,r.source,r.updated_at,r.last_error]);
   if(changed.rows.length)console.info('WB cluster reconciliation',JSON.stringify({market,campaignId:Number(r.campaign_id),nmId:Number(r.nm_id),queryHash:createHash('sha256').update(r.query).digest('hex').slice(0,16),membership,state}));
  }
 }
 async function autoQueue(market){
  const rules=(await db.query("SELECT campaign_id,rule FROM wb_query_rules WHERE market=$1 AND rule->>'autoExclude'='true'",[market])).rows;
  for(const r of rules){const id=Number(r.campaign_id),rule=queryRule(r.rule);const health=(await db.query('SELECT MIN(synced_at)::float8 AS last,COUNT(*) FILTER(WHERE synced_at=0 OR last_error<>\'\')::int AS pending FROM wb_query_windows WHERE market=$1 AND campaign_id=$2 AND date_to >= $3',[market,id,shiftDay(queryDay(clock()),-29)])).rows[0];
   if(!health?.last||Number(health.pending)>0||clock()-Number(health.last)>24*60*60*1000||await historicalPending(market,id))continue;
   for(const row of await totals(market,id))if(canAutoExclude(row,rule))await queueExclusion(market,id,Number(row.nmId),row.query,'auto');
  }
 }
 async function collectNow(market){if(busy)return;busy=true;try{await syncOne(market);}catch(e){console.warn('WB query collection',market,e.message);}finally{busy=false;}}
 async function tick(){if(busy)return;busy=true;try{for(const m of markets){try{await syncOne(m);await autoQueue(m);await exclusionsOne(m);await reconcileUnconfirmed(m);}catch(e){console.warn('WB query history',m,e.message);}}}finally{busy=false;}}
 return {router,tick,start(){if(timer)return;timer=setInterval(()=>void tick(),60*1000);timer.unref();const start=setTimeout(()=>void tick(),120000);start.unref();}};
}
