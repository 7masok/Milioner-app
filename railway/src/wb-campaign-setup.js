import {queryRule,queryDay,shiftDay} from './wb-query-history-model.js';

const fail=(message,status=400)=>{throw Object.assign(Error(message),{status})};
export async function campaignReady(db,market,id){
 return (await db.query('SELECT 1 FROM wb_campaign_setup WHERE market=$1 AND campaign_id=$2',[market,id])).rows.length>0;
}
export async function pendingCampaigns(db,market){
 const {rows}=await db.query(`SELECT c->>'id' AS id,c->>'name' AS name,c->'nmIds' AS articles,
   c->'vendorCodes' AS codes,c->>'status' AS status
 FROM wb_ads_snapshots s CROSS JOIN LATERAL jsonb_array_elements(s.payload->'campaigns') c
 WHERE s.market=$1 AND c->>'status' IN ('4','9','11') AND c->>'id' ~ '^[1-9][0-9]*$'
 AND NOT EXISTS (SELECT 1 FROM wb_campaign_setup x WHERE x.market=s.market AND x.campaign_id=(c->>'id')::bigint)
 ORDER BY (c->>'id')::bigint`,[market]);
 return rows;
}
// One prepared pending-setup snapshot per shop. The hourly WB campaign-list
// refresh owns recomputation; browser metadata reads only this prepared value.
const setupCaches=new WeakMap();
function setupCache(db,market){
 let byMarket=setupCaches.get(db);if(!byMarket){byMarket=new Map();setupCaches.set(db,byMarket);}
 if(!byMarket.has(market))byMarket.set(market,{loaded:false,items:null,flight:null,version:0});
 return byMarket.get(market);
}
export async function refreshPendingSetup(db,market){
 const entry=setupCache(db,market);
 if(entry.flight)return entry.flight;
 const version=entry.version;
 entry.flight=(async()=>{
  try{
   const items=await pendingCampaigns(db,market);
   if(items.length){
    const linked=new Set((await db.query('SELECT cid FROM wb_price_ads WHERE market=$1 AND enabled AND cid IS NOT NULL',[market])).rows.map(r=>Number(r.cid)));
    for(const item of items)item.byPrice=linked.has(Number(item.id));
   }
   if(entry.version===version)entry.items=items;
  }catch(error){console.warn('WB setup snapshot',market,error.message);}
  finally{entry.loaded=true;entry.flight=null;}
  return entry.items;
 })();
 return entry.flight;
}
export async function pendingSetupSnapshot(db,markets){
 const prepared=await Promise.all(markets.map(async market=>{
  const entry=setupCache(db,market);
  const items=entry.loaded?entry.items:await refreshPendingSetup(db,market);
  return Array.isArray(items)?{market,items}:null;
 }));
 return prepared.filter(Boolean);
}
function removePreparedSetup(db,market,id){
 const entry=setupCache(db,market);entry.version++;
 if(Array.isArray(entry.items))entry.items=entry.items.filter(x=>Number(x.id)!==Number(id));
}
export async function configureCampaign(db,m,id,body,byPrice){
 if(!Number.isSafeInteger(id)||id<1||!Number.isSafeInteger(body.dailyLimit)||body.dailyLimit<1||body.dailyLimit>100000000)
  fail('Укажите дневной лимит в целых тенге');
 if(typeof body.scheduleEnabled!=='boolean'||typeof body.autoExclude!=='boolean')fail('Проверьте настройки');
 if(byPrice&&body.scheduleEnabled)fail('Кампания управляется по цене. Обновите настройки.',409);
 const time=body.scheduleEnabled?body.startTime:'09:00';
 if(typeof time!=='string'||!/^([01]\d|2[0-3]):[0-5]\d$/.test(time))fail('Проверьте время запуска');
 const rule=queryRule({...body,mode:'counts'});
 if(rule.autoExclude&&!rule.minClicks&&!rule.minCarts)fail('Укажите минимум кликов или корзин');
 const client=await db.connect(),now=Date.now();
 try{
  await client.query('BEGIN');
  const current=(await pendingCampaigns(client,m)).find(c=>Number(c.id)===id);
  if(!current)fail('Кампания уже настроена или больше недоступна',409);
  const claimed=await client.query('INSERT INTO wb_campaign_setup VALUES($1,$2,$3) ON CONFLICT DO NOTHING RETURNING campaign_id',[m,id,now]);
  if(!claimed.rows.length)fail('Кампания уже настроена',409);
  await client.query(`INSERT INTO wb_ad_limits(market,campaign_id,daily_limit,enabled,schedule_enabled,start_time,updated_at)
   VALUES($1,$2,$3,true,$4,$5,$6) ON CONFLICT(market,campaign_id) DO UPDATE SET daily_limit=excluded.daily_limit,
   enabled=true,schedule_enabled=excluded.schedule_enabled,start_time=excluded.start_time,updated_at=excluded.updated_at`,
   [m,id,body.dailyLimit,body.scheduleEnabled,time,now]);
  await client.query(`INSERT INTO wb_query_rules(market,campaign_id,rule,updated_at) VALUES($1,$2,$3::jsonb,$4)
   ON CONFLICT(market,campaign_id) DO UPDATE SET rule=excluded.rule,updated_at=excluded.updated_at`,[m,id,JSON.stringify(rule),now]);
  await trackSetupArticles(client,m,id,current.articles,now);
  await client.query('COMMIT');
  removePreparedSetup(db,m,id);
 }catch(e){await client.query('ROLLBACK');throw e}finally{client.release()}
}
async function trackSetupArticles(db,m,id,articles,now){
 for(const nm of articles||[])if(Number.isSafeInteger(Number(nm))&&Number(nm)>0)
  await db.query('INSERT INTO wb_query_sources(market,campaign_id,nm_id,first_day) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING',[m,id,nm,shiftDay(queryDay(now),-29)]);
}
// WB sometimes reports the campaign before its article list.
export async function syncSetupArticles(db,m,campaigns){
 const completed=await db.query('SELECT campaign_id FROM wb_campaign_setup WHERE market=$1 AND configured_at>0',[m]);
 const ids=new Set(completed.rows.map(r=>Number(r.campaign_id)));
 for(const c of campaigns)if(ids.has(Number(c.id)))await trackSetupArticles(db,m,c.id,c.nmIds,Date.now());
}
