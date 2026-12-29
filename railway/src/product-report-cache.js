import {pool} from './db.js';
import {asyncRoute} from './http.js';
import {REPORT_DAY,REPORT_MARKETS,reportMidnight} from './business-report-jobs.js';
import {config} from './config.js';
import {sendLargeJson} from './large-json.js';
import {reportStoreStartDate,REPORT_HISTORY_FROM} from './report-history-range.js';

export const PRODUCT_REPORT_VERSION='product-daily-v1';
export const WB_PRODUCT_REPORT_VERSION='product-daily-wb-v3';
export const productReportVersion=market=>['WB','WB2','WB3'].includes(market)?WB_PRODUCT_REPORT_VERSION:PRODUCT_REPORT_VERSION;
const O=18000000,DAY=REPORT_DAY;
const iso=t=>new Date(t+O).toISOString().slice(0,10);
const known=x=>typeof x==='number'&&Number.isFinite(x);
const num=x=>known(x)?x:0;
let ready;
export function ensureProductReportCache(){return ready||=pool.query(`CREATE TABLE IF NOT EXISTS product_report_days (
 market text NOT NULL,day bigint NOT NULL,version text NOT NULL,payload jsonb NOT NULL,generated_at bigint NOT NULL,
 PRIMARY KEY(market,day))`).catch(error=>{ready=null;throw error})}

export function validProductReportRange(from,to,now=Date.now()){
 return Number.isSafeInteger(from)&&Number.isSafeInteger(to)&&from>0&&(from+O)%DAY===0&&(to+O)%DAY===0&&to>from&&to-from<=3660*DAY&&to<=reportMidnight(now)+DAY;
}
export function attachProductReportOrders(days,series,market,now=Date.now()){
 const byDay=new Map(),ambiguity=new Set((series?.uncertain||[]).filter(x=>x.market===market).map(x=>String(x.productId)));
 for(const r of series?.rows||[]){
  if(r.market!==market||!(Number(r.qty)>0)||!r.productId)continue;
  const key=String(r.day),pid=String(r.productId),map=byDay.get(key)||new Map();
  map.set(pid,(map.get(pid)||0)+Number(r.qty));byDay.set(key,map);
 }
 const history=(series?.history||[]).find(x=>x.market===market),ranges=(Array.isArray(history?.ranges)?history.ranges:Number(history?.firstDate)>0&&Number(history?.lastDate)>Number(history.firstDate)?[{from:history.firstDate,to:history.lastDate}]:[]).slice().sort((a,b)=>a.from-b.from);
 return days.map(d=>{
  const day=d.day,rows=new Map(d.rows.map(r=>[r.productId,{...r}])),placed=byDay.get(iso(day))||new Map();
  let covered=day;for(const range of ranges){if(Number(range.from)>covered)break;covered=Math.max(covered,Number(range.to)||0)}
  const orderCoverage=d.beforeOpening?'ready':!series?'missing':covered>=Math.min(day+DAY,now)?'ready':'partial';
  if(!d.beforeOpening){
   for(const [pid,qty]of placed){const row=rows.get(pid)||{productId:pid};row.orderedQty=qty;rows.set(pid,row)}
   for(const pid of ambiguity){const row=rows.get(pid)||{productId:pid};row.orderPartial=true;rows.set(pid,row)}
  }
  return {...d,rows:[...rows.values()],orderCoverage};
 });
}
export function validProductReportDay(row){
 return Number.isSafeInteger(row?.day)&&row.day>0&&(row.day+O)%DAY===0&&['ready','partial','missing'].includes(row.coverage)&&['ready','partial','missing'].includes(row.orderCoverage)&&Array.isArray(row.rows)&&row.rows.length<=100000&&row.rows.every(r=>{
  if(typeof r.productId!=='string'||!r.productId||r.productId.length>200)return false;
  if(r.orderedQty!=null&&(!known(r.orderedQty)||r.orderedQty<0))return false;
  if(r.buyouts){const b=r.buyouts;if(!['qty','profit','ads'].every(k=>known(b[k])))return false;const d=b.detail;if(d&&!['revenue','cost','fees','fbo'].every(k=>d[k]===null||known(d[k])))return false;}
  return true;
 });
}
export async function saveProductReportDays(client,market,days,generatedAt){
 if(!days.length||!days.every(validProductReportDay))return false;
 await client.query(`INSERT INTO product_report_days(market,day,version,payload,generated_at)
  SELECT $2,(x->>'day')::bigint,$3,x,$4 FROM jsonb_array_elements($1::jsonb) x
  ON CONFLICT(market,day) DO UPDATE SET version=excluded.version,payload=excluded.payload,generated_at=excluded.generated_at
  WHERE product_report_days.generated_at<=excluded.generated_at
  AND (product_report_days.version<>excluded.version OR product_report_days.payload IS DISTINCT FROM excluded.payload
       OR (product_report_days.generated_at<excluded.day+172800000 AND excluded.generated_at>=excluded.day+172800000))`,[JSON.stringify(days),market,productReportVersion(market),generatedAt]);
 return true;
}

function mergeBuyoutPart(acc,b){
 if(!b)return acc;
 acc||={qty:0,profit:0,ads:0,detail:{revenue:0,cost:0,fees:0,fbo:0,profitKnown:false,estimated:false,adsKnown:true}};
 acc.qty+=num(b.qty);acc.ads+=num(b.ads);
 const d=b.detail||{},target=acc.detail;
 // Sum only confirmed profit contributions; missing rows never become fake zero profit.
 if(d.profitKnown&&known(b.profit)){acc.profit+=b.profit;target.profitKnown=true}else target.estimated=true;
 for(const k of ['revenue','cost','fees','fbo'])target[k]=known(target[k])&&known(d[k])?target[k]+d[k]:null;
 target.estimated=target.estimated||Boolean(d.estimated);target.adsKnown=target.adsKnown&&d.adsKnown===true;
 return acc;
}
// Input contains only already-prepared days. Distinct dates and the per-market primary key prevent duplication.
export function aggregateProductReportDays(records,market,from,to,{opening=0,now=Date.now()}={}){
 const rows=new Map(),byDay=new Map();for(const record of records){const d=record.payload;if(!validProductReportDay(d)||d.day<from||d.day>=to||Number(d.opening||0)!==opening)continue;const prior=byDay.get(d.day);if(!prior||Number(record.generated_at)>Number(prior.generated_at))byDay.set(d.day,record)}
 let days=0,readyDays=0,orderReadyDays=0,orderDays=0,generatedAt=0;
 const totalDays=(to-from)/DAY;
 for(let day=from;day<to;day+=DAY){
  if(opening&&day+DAY<=opening){days++;readyDays++;orderDays++;orderReadyDays++;continue}
  const record=byDay.get(day);if(!record)continue;const d=record.payload;generatedAt=Math.max(generatedAt,Number(record.generated_at)||0);
  days+=d.coverage==='missing'?0:1;readyDays+=d.coverage==='ready'?1:0;orderDays+=d.orderCoverage==='missing'?0:1;orderReadyDays+=d.orderCoverage==='ready'?1:0;
  for(const r of d.rows){const id=r.productId,old=rows.get(id)||{productId:id,orderedQty:null,orderPartial:false};
   if(r.buyouts)old.buyouts=mergeBuyoutPart(old.buyouts,r.buyouts);
   if(known(r.orderedQty))old.orderedQty=(old.orderedQty??0)+r.orderedQty;
   old.orderPartial||=Boolean(r.orderPartial);rows.set(id,old);
  }
 }
 return {market,from,to,totalDays,days,readyDays,orderDays,orderReadyDays,coverage:readyDays===totalDays?'ready':days?'partial':'missing',orderCoverage:orderReadyDays===totalDays?'ready':orderDays?'partial':'missing',generatedAt,rows:[...rows.values()]};
}

const memo=new Map();
export async function readPreparedProductReport(market,from,to){
 await ensureProductReportCache();
 const [metadata,warehouse]=await Promise.all([
  pool.query('SELECT day,generated_at FROM product_report_days WHERE market=$1 AND version=$2 AND day >= $3 AND day < $4 ORDER BY day',[market,productReportVersion(market),from,to]),
  pool.query('SELECT payload FROM warehouse_state WHERE id=1')
 ]);
 const opening=reportStoreStartDate(warehouse.rows[0]?.payload,market),openAt=opening?Date.parse(opening+'T00:00:00+05:00'):0;
 // Cache aggregate in process by the exact saved revision vector; no source rows read for unchanged selections.
 const key=market+':'+from+':'+to,signature=JSON.stringify([opening,metadata.rows.map(x=>[x.day,x.generated_at])]),prior=memo.get(key);
 if(prior?.signature===signature)return prior.data;
 const saved=metadata.rows.length?await pool.query('SELECT payload,generated_at FROM product_report_days WHERE market=$1 AND version=$2 AND day >= $3 AND day < $4 ORDER BY day',[market,productReportVersion(market),from,to]):{rows:[]};
 const data=aggregateProductReportDays(saved.rows,market,from,to,{opening:openAt});
 memo.set(key,{signature,data});while(memo.size>24)memo.delete(memo.keys().next().value);
 return data;
}

// Use all saved daily history, including any earlier archive, without starting provider jobs.
export async function preparedProductHistoryStart(markets,client=pool){
 const {rows}=await client.query('SELECT min(day) AS first_day FROM product_report_days WHERE market=ANY($1::text[]) AND version=ANY($2::text[])',[markets,[PRODUCT_REPORT_VERSION,WB_PRODUCT_REPORT_VERSION]]);
 const first=Number(rows[0]?.first_day);
 return first>0&&(first+O)%DAY===0?Math.min(REPORT_HISTORY_FROM,first):REPORT_HISTORY_FROM;
}

export function registerProductReportCache(router){
 router.get('/product-report-prepared',asyncRoute(async(req,res)=>{
  const to=Number(req.query.to),market=String(req.query.market||''),allTime=req.query.allTime==='1';
  const markets=config.storeProfile==='WB3'?['WB']:REPORT_MARKETS;
  if(market!=='all'&&!markets.includes(market))return res.status(400).json({ok:false,error:'Некорректный магазин или период'});
  if(allTime)await ensureProductReportCache();
  const from=allTime?await preparedProductHistoryStart(market==='all'?markets:[market]):Number(req.query.from);
  if(!validProductReportRange(from,to))return res.status(400).json({ok:false,error:'Некорректный магазин или период'});
  // Read-only endpoint: opening a page never enqueues calculations or marketplace requests.
  if(market==='all'){const stores=await Promise.all(markets.map(m=>readPreparedProductReport(m,from,to)));return sendLargeJson(req,res,{ok:true,from,to,stores});}
  return sendLargeJson(req,res,{ok:true,...await readPreparedProductReport(market,from,to)});
 }));
}
