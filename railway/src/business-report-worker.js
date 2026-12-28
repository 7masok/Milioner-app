import {pool,withDatabaseReadClient} from './db.js';
import {config} from './config.js';
import {readBusinessProgress} from './business-dashboard-progress.js';
import {REPORT_HISTORY_FROM} from './report-history-range.js';
import {ensureCache,sourceRevision,validBusinessDay,reusableBusinessSnapshot,BUSINESS_CACHE_VERSION} from './business-dashboard-cache.js';
import {ensureBusinessReportJobs,queueBusinessReports,wakeBusinessReportRepairs,REPORT_DAY,REPORT_MARKETS,reportSlotAt,nextReportSlot,recentReportRange,reportMidnight as midnight} from './business-report-jobs.js';
import {createBusinessReportRuntime} from './business-report-runtime.js';
import {readBusinessReportApi} from './business-report-reader.js';
import {hydrateWarehouseProducts} from './warehouse-products.js';
import {hydrateWarehousePurchases} from './warehouse-purchases.js';
import {hydrateWarehouseSales} from './warehouse-sales.js';
import {hydrateKaspiAdExpenses} from './warehouse-kaspi-ads.js';
import {readPreparedOzonAdDays} from './ozon-performance.js';
import {wb3ProductReportSeries} from './product-sales-series.js';
import {ensureProductReportCache,PRODUCT_REPORT_VERSION,WB_PRODUCT_REPORT_VERSION,productReportVersion,attachProductReportOrders,saveProductReportDays} from './product-report-cache.js';
const MINUTE=60000;
const ARCHIVE_RECHECK=7*REPORT_DAY;
let forecastCache;

export async function reportOrderForecast(runtime,now){
 const day=midnight(now);
 if(forecastCache?.day===day&&forecastCache.at<=now&&now<forecastCache.nextAt)return forecastCache.value;
 const value=await runtime.forecast();
 forecastCache={day,at:now,value,nextAt:now+(value.incompleteSources?.length?2:15)*MINUTE};
 return value;
}

export function reportRefreshDelay(rangeEnd,at,partial){
 return partial||recentReportRange(rangeEnd,at)?nextReportSlot(at)-at:ARCHIVE_RECHECK;
}
function regularReportNotDue(job,now){
 if(Number(job.priority)>=3||job.last_error||!recentReportRange(Number(job.range_to),now))return false;
 // Respect the current slot when an older deployment left a short timer.
 return Number(job.completed_at)>=reportSlotAt(now);
}

async function deferPreparedArchive(client,job,now){
 const from=Number(job.range_from),to=Number(job.range_to),completed=Number(job.completed_at);
 if(Number(job.priority)>=3||job.last_error||!completed||to>midnight(now)-7*REPORT_DAY||completed+ARCHIVE_RECHECK<=now)return false;
 const keys=[];
 for(let day=from;day<to;day+=REPORT_DAY)keys.push('base:'+day+':'+job.market);
 const {rows}=await client.query('SELECT payload,generated_at FROM business_dashboard_cache WHERE cache_key=ANY($1::text[]) AND version=$2',[keys,BUSINESS_CACHE_VERSION]);
 if(rows.length!==keys.length||rows.some(row=>!row.payload?.serverPrepared||!validBusinessDay(row.payload)
    ||!reusableBusinessSnapshot(row.payload,Number(row.generated_at),now)))return false;
 const updated=await client.query('UPDATE business_report_jobs SET next_at=$2 WHERE job_key=$1 AND range_to=$3 AND priority<3',
  [job.job_key,completed+ARCHIVE_RECHECK,to]);
 return updated.rowCount===1;
}
async function unchangedReportDays(client,job,now){
 const from=Number(job.range_from),to=Number(job.range_to),completed=Number(job.completed_at);
 if(!completed||now-completed>=30*MINUTE||!job.source_revision||job.last_error||Number(job.priority)>=3)return false;
 const revision=await withDatabaseReadClient(client,sourceRevision);
 if(job.source_revision!==revision)return false;
 const keys=[];
 for(let day=from;day<to;day+=REPORT_DAY)keys.push('base:'+day+':'+job.market);
 const result=await client.query(`SELECT count(*)::int AS count FROM business_dashboard_cache
  WHERE cache_key=ANY($1::text[]) AND version=$2 AND payload->>'serverPrepared'='true'`,
  [keys,BUSINESS_CACHE_VERSION]);
 return keys.length>0&&Number(result.rows[0]?.count)===keys.length;
}

export function businessOzonFeed(payload,products){
 const aliases=new Map();for(const p of products||[])for(const key of [p.ozon,...(Array.isArray(p.ozonAliases)?p.ozonAliases:[])].filter(Boolean)){const k=String(key),old=aliases.get(k);aliases.set(k,old===undefined?p.id:old===p.id?old:null)}
 const out=[];for(const a of payload.accounts||[])for(const posting of a.postings?.rows||[])for(const [i,p]of(posting.products||[]).entries()){
  const id=String(posting.posting_number||'');if(!id)continue;const sku=String(p.sku||p.offer_id||''),qty=Math.max(0,Number(p.quantity)||0),price=Number(p.price)||0;
  out.push({market:'Ozon',orderId:String(a.account||'')+':'+id,code:id,entryId:id+'_'+sku+'_'+i,sku,productName:String(p.name||p.offer_id||''),qty,unitPrice:price,totalPrice:qty*price,
   creationDate:Date.parse(posting.created_at||posting.in_process_at||'')||0,deliveredDate:Date.parse(posting.delivered_date||'')||0,status:String(posting.status||'new').toLowerCase(),productId:aliases.get(sku)||aliases.get(String(p.offer_id||''))||null});
 }
 return out;
}
export async function loadBusinessReportState(client){
 const row=(await client.query('SELECT payload FROM warehouse_state WHERE id=1')).rows[0];let state=typeof row?.payload==='string'?JSON.parse(row.payload):structuredClone(row?.payload||{});
 state=await hydrateWarehouseProducts(client,state);state=await hydrateWarehousePurchases(client,state);state=await hydrateWarehouseSales(client,state);state=await hydrateKaspiAdExpenses(client,state);
 state.settings||={};state.kaspiOrderFeed=[];state.wbOrderFeed=[];return state;
}
export async function calculateBusinessReportJob(job,{client,readApi=readBusinessReportApi,now=Date.now(),revision=null,includeProducts=true}={}){
 const state=await loadBusinessReportState(client),from=Number(job.range_from),to=Number(job.range_to),market=job.market;
 const result=market==='Ozon'?{orders:[]}:await readApi('/api/orders?market='+market+'&after='+from+'&before='+to+'&history=1&limit=15000');
 if(!Array.isArray(result.orders)||result.orders.length>=15000)throw Error('Слишком большой диапазон заказов');
 const orders=result.orders.filter(r=>Number(r.creationDate)>=from&&Number(r.creationDate)<to).map(r=>config.storeProfile==='WB3'?{...r,market:'WB',status:['RETURN','RETURNDEFECTIVE'].includes(String(r.status).toUpperCase())?'CANCELLED':r.status}:r);
 state.kaspiOrderFeed=orders.filter(r=>r.market==='Kaspi');state.wbOrderFeed=orders.filter(r=>r.market==='WB'||r.market==='WB2');
 const ozon=market==='Ozon'?await readApi('/api/ozon-fbo?compact=1'):{accounts:[]},feed=businessOzonFeed(ozon,state.products);
 const runtime=createBusinessReportRuntime({state,market,readApi,now,forecastMarkets:config.storeProfile==='WB3'?['WB']:REPORT_MARKETS,...(includeProducts&&market==='Ozon'?{readOzonAds:range=>readPreparedOzonAdDays(range,client)}:{})});
 const unitProfit=revision?await reportOrderForecast(runtime,now):await runtime.forecast(),productSink=includeProducts?[]:null;
 const days=await runtime.calculate({from,to,orders:[...orders,...feed],ozonFeed:feed,unitProfit,productSink});
 const isWb=market==='WB'||market==='WB2';
 const wbCoverage=isWb?(await readBusinessProgress(client,market,now,{from,to})).sources.find(s=>s.kind==='finance')?.coverage||[]:[];
 const liveHistory=config.storeProfile==='WB3'?result.sync?.find(s=>s.source==='statistics'&&Number(s.lastSuccessAt)>0&&!s.more):null;
 const coverage=result.historyCoverage?.find(x=>x.market===market)||(liveHistory?{from:midnight(now)-89*REPORT_DAY,gaps:[{from:Number(liveHistory.lastSuccessAt),to:now}]}:null),opening=state.settings.reportStoreStarts?.[market],opened=opening?Date.parse(opening+'T00:00:00+05:00'):0;
 for(const day of days){const start=day.bounds.start,end=day.bounds.end;
  if(opened&&end<=opened){day.beforeOpening=true;day.ordersPartialMarkets=[];continue}
  const missing=market==='Ozon'?(ozon.accounts||[]).some(a=>!(Date.parse(a.postings?.from||'')<=start&&Date.parse(a.postings?.to||'')>=Math.min(end,midnight(now)))):
   !coverage||!(Number(coverage.from)>0)||Number(coverage.from)>Math.max(start,opened)||[...(coverage.gaps||[]),...(coverage.repairs||[])].some(g=>g.from<end&&g.to>start);
  if(missing)day.ordersPartialMarkets=[market];
  if(isWb&&!wbCoverage.some(range=>range.from<=Math.max(start,opened)&&range.to>=end)&&!day.summary.missingMarkets?.includes(market)){day.summary.missingMarkets=[...(day.summary.missingMarkets||[]),market];day.summary.estimated=true;}
  if(!validBusinessDay(day))throw Error('Серверный расчёт вернул некорректную дневную основу');
 }
 if(productSink){
  let orderSeries=null;
  try{
   orderSeries=market==='Ozon'?await runtime.productOzonOrders({from:new Date(from+18000000).toISOString().slice(0,10),to:new Date(to-1+18000000).toISOString().slice(0,10)}):config.storeProfile==='WB3'?wb3ProductReportSeries(result):await readApi('/api/product-order-series?report=1&market='+market+'&from='+from+'&to='+to);
  }catch(error){console.warn('PRODUCT_REPORT_ORDER_PARTIAL',market,String(error.message||error).slice(0,140))}
  const dayMap=new Map(days.map(d=>[d.bounds.start,d]));
  const productDays=productSink.map(p=>{
   const d=dayMap.get(p.day),beforeOpening=Boolean(d?.beforeOpening);
   let status=p.coverage;
   if(beforeOpening)status='ready';
   else if(isWb){
    const complete=wbCoverage.some(range=>range.from<=Math.max(p.day,opened)&&range.to>=p.day+REPORT_DAY);
    if(!complete)status=p.rows.length?'partial':'missing';
    else if(status==='missing'&&!p.rows.length)status='ready';
   }
   return {...p,coverage:status,opening:opened||0,beforeOpening};
  });
  days.productDays=attachProductReportOrders(productDays,orderSeries,market,now);
 }
 return days;
}
export async function logWbBuyerTransitAudit(){
 if(config.storeProfile==='WB3')return;
 const now=Date.now(),client=await pool.connect(),market='WB2',days=7;
 try{
  await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
  await client.query("SET LOCAL statement_timeout='25s'");
  const audit=await withDatabaseReadClient(client,async()=>{
   const state=await loadBusinessReportState(client);
   const data=await readBusinessReportApi('/api/orders?market='+market+'&after='+(now-45*REPORT_DAY)+'&limit=15000');
   if(data.orders.length>=15000)throw Error('Order sample incomplete');
   const runtime=createBusinessReportRuntime({state,market,readApi:readBusinessReportApi,now});
   return runtime.auditBuyerTransit(data.orders,days);
  });
  await client.query('COMMIT');
  console.info('WB_BUYER_TRANSIT_CHECK',JSON.stringify({market,days,...audit}));
 }catch(error){
  await client.query('ROLLBACK').catch(()=>{});
  console.warn('WB_BUYER_TRANSIT_CHECK_FAILED',String(error?.message||error).slice(0,180));
 }finally{client.release()}
}

let lastLiveSeed=0,lastHistorySeed=0,lastRepairScan=0;
export async function wakeMissingProductReports(client,now){
 await ensureProductReportCache();
 return client.query(`UPDATE business_report_jobs j SET next_at=LEAST(j.next_at,$1),priority=GREATEST(priority,1)
 WHERE j.last_error='' AND j.completed_at>0 AND EXISTS (
 SELECT 1 FROM generate_series(j.range_from,j.range_to-86400000,86400000) d(day)
 WHERE NOT EXISTS (SELECT 1 FROM product_report_days p WHERE p.market=j.market AND p.day=d.day AND p.version=CASE WHEN j.market IN ('WB','WB2','WB3') THEN $3 ELSE $2 END))`,[now,PRODUCT_REPORT_VERSION,WB_PRODUCT_REPORT_VERSION]);
}
export async function productReportJobMissing(client,job){
 const result=await client.query('SELECT count(*)::int AS count FROM product_report_days WHERE market=$1 AND day >= $2 AND day < $3 AND version=$4',[job.market,job.range_from,job.range_to,productReportVersion(job.market)]);
 return Number(result.rows[0]?.count)<(Number(job.range_to)-Number(job.range_from))/REPORT_DAY;
}
export async function runBusinessReportWorker({clientPool=pool,now=Date.now(),calculate=calculateBusinessReportJob,includeProducts=calculate===calculateBusinessReportJob}={}){
 await ensureCache();await ensureBusinessReportJobs();if(includeProducts)await ensureProductReportCache();
 const client=await clientPool.connect();let locked=false,job;
 try{
  locked=Boolean((await client.query('SELECT pg_try_advisory_lock(730150,1) AS locked')).rows[0]?.locked);if(!locked)return;
  job=(await client.query('SELECT * FROM business_report_jobs WHERE next_at<=$1 ORDER BY priority DESC,'+(includeProducts?'range_to DESC,':'')+'(started_at=0) DESC,started_at,range_to DESC LIMIT 1',[now])).rows[0];if(!job)return;
  const productMissing=includeProducts&&await productReportJobMissing(client,job);
  if(!productMissing&&regularReportNotDue(job,now)){
   await client.query("UPDATE business_report_jobs SET next_at=$2 WHERE job_key=$1 AND range_to=$3 AND priority<3 AND last_error=''",
    [job.job_key,nextReportSlot(now),job.range_to]);
   return;
  }
  if(!productMissing&&await deferPreparedArchive(client,job,now))return;
  if(!productMissing&&await unchangedReportDays(client,job,now)){
   const updated=await client.query(`UPDATE business_report_jobs SET next_at=$2
    WHERE job_key=$1 AND range_to=$3 AND priority<3 AND last_error=''`,
    [job.job_key,nextReportSlot(now),job.range_to]);
   if(updated.rowCount)console.info('BUSINESS_REPORT_REUSED', JSON.stringify({market:job.market,from:Number(job.range_from),to:Number(job.range_to)}));
   return {reused:updated.rowCount===1};
  }
  await client.query("UPDATE business_report_jobs SET started_at=$2,next_at=$2::bigint+120000,last_error='' WHERE job_key=$1",[job.job_key,now]);
  let days,revision;
  // Read the inputs under the same database snapshot used for the calculation.
  await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
  try{await client.query("SET LOCAL statement_timeout='25s'");await withDatabaseReadClient(client,async()=>{revision=await sourceRevision();days=await calculate(job,{client,now,revision,includeProducts})});await client.query('COMMIT')}
  catch(error){await client.query('ROLLBACK');throw error}
  if(!Array.isArray(days)||days.length!==(Number(job.range_to)-Number(job.range_from))/REPORT_DAY||!days.every(validBusinessDay))throw Error('Неполный результат серверного расчёта');
  for(const day of days)day.serverPrepared=true;
  const at=Date.now(),rows=days.map(day=>({key:'base:'+day.bounds.start+':'+job.market,payload:day}));
  await client.query('BEGIN');
  try{
   // Save the revision read by the calculation. Other marketplaces can advance
   // that global revision independently, so it must not reset the report timer.
   await client.query(`INSERT INTO business_dashboard_cache(cache_key,version,source_revision,payload,generated_at)
    SELECT x->>'key',$2,$3,x->'payload',$4 FROM jsonb_array_elements($1::jsonb) x
    ON CONFLICT(cache_key) DO UPDATE SET version=excluded.version,source_revision=excluded.source_revision,payload=excluded.payload,generated_at=excluded.generated_at WHERE business_dashboard_cache.generated_at<=excluded.generated_at
    AND (business_dashboard_cache.payload IS DISTINCT FROM excluded.payload
      OR business_dashboard_cache.version<>excluded.version
      OR $5::boolean
      OR (business_dashboard_cache.generated_at < (excluded.payload->'bounds'->>'end')::bigint+172800000
        AND excluded.generated_at >= (excluded.payload->'bounds'->>'end')::bigint+172800000))`,[JSON.stringify(rows),BUSINESS_CACHE_VERSION,revision,at,Number(job.priority)>=3]);
   if(includeProducts&&(!Array.isArray(days.productDays)||days.productDays.length!==days.length||!await saveProductReportDays(client,job.market,days.productDays,at)))throw Error('Некорректная дневная основа товаров');
   const rangeEnd=Number(job.range_to);
   const partial=days.some(d=>d.ordersPartialMarkets?.length||d.summary?.missingMarkets?.length||d.summary?.partialOzonHistory||d.pending);
   await client.query(`UPDATE business_report_jobs SET completed_at=$2,
    next_at=CASE WHEN range_to>$6 THEN $2::bigint ELSE $3::bigint END,source_revision=$4,last_error='',
    priority=CASE WHEN range_to-range_from<=172800000 AND range_to>$5 THEN 2 ELSE 0 END WHERE job_key=$1`,
    [job.job_key,at,at+reportRefreshDelay(rangeEnd,at,partial),revision,midnight(at)-REPORT_DAY,rangeEnd]);
   await client.query('COMMIT');
  }catch(error){await client.query('ROLLBACK');throw error}
  const financeReady=days.filter(d=>!d.pending&&!d.summary?.missingMarkets?.length&&!d.summary?.partialOzonHistory).length;
  console.info('BUSINESS_REPORT_PREPARED',JSON.stringify({market:job.market,from:Number(job.range_from),to:Number(job.range_to),days:days.length,financeReady,at}));return{market:job.market,days:days.length,at};
 }catch(error){if(job)await client.query('UPDATE business_report_jobs SET last_error=$2,next_at=$3 WHERE job_key=$1',[job.job_key,String(error.message||'Расчёт временно недоступен').slice(0,200),Date.now()+5*MINUTE]);console.warn('BUSINESS_REPORT_RETRY',JSON.stringify({market:job?.market,error:String(error.message).slice(0,200)}));return{error:String(error.message)}}
 finally{if(locked)await client.query('SELECT pg_advisory_unlock(730150,1)').catch(()=>{});client.release()}
}
let timer,running=false,warmed=false,coverageRefreshQueued=false,productBackfillQueued=false;
export function startBusinessReportLoop(){
 if(timer)return;
 const run=async()=>{if(running)return;running=true;try{
  await ensureCache();await ensureBusinessReportJobs();
  // Initialize the existing public cache table before entering READ ONLY.
  if(!warmed){if(config.storeProfile!=='WB3')await readBusinessReportApi('/api/ozon-fbo?compact=1');warmed=true;}
  const now=Date.now();
  if(!coverageRefreshQueued){
   const local=new Date(now+18000000),from=Date.UTC(local.getUTCFullYear(),local.getUTCMonth()-1,1)-18000000;
   for(const market of config.storeProfile==='WB3'?['WB']:REPORT_MARKETS)
    await queueBusinessReports(market,Math.max(REPORT_HISTORY_FROM,from),midnight(now)+REPORT_DAY,{priority:1,now});
   coverageRefreshQueued=true;
  }
  const today=midnight(now),markets=config.storeProfile==='WB3'?['WB']:REPORT_MARKETS;
  if(lastLiveSeed!==today){
   for(const market of markets)await queueBusinessReports(market,today-REPORT_DAY,today+REPORT_DAY,{priority:2,now});
   lastLiveSeed=today;
  }
  if(lastHistorySeed!==today){
   for(const market of markets)await queueBusinessReports(market,REPORT_HISTORY_FROM,today+REPORT_DAY,{priority:0,now});
   lastHistorySeed=today;
  }
  if(!productBackfillQueued){await wakeMissingProductReports(pool,now);productBackfillQueued=true;}
  if(config.storeProfile!=='WB3'&&now-lastRepairScan>=5*MINUTE){
   lastRepairScan=now;
   await wakeBusinessReportRepairs(pool,now).catch(error=>console.warn('BUSINESS_REPORT_REPAIR_SCAN',String(error.message).slice(0,200)));
  }
  await runBusinessReportWorker();
 }catch(error){console.warn('BUSINESS_REPORT_LOOP',String(error.message).slice(0,200))}finally{running=false}};
 setTimeout(run,15000).unref();timer=setInterval(run,5000);timer.unref();
}
