import {createHash} from 'node:crypto';
import {pool} from './db.js';
import {credentialFor} from './connections.js';
import {config} from './config.js';
import {asyncRoute,requireTrustedOrigin,requireWritesEnabled} from './http.js';

const minute=60000,period=31*minute;
const markets=()=>config.storeProfile==='WB3'?['WB']:['WB','WB2'];
let ready;
function ensure(){
 return ready ||= pool.query(`CREATE TABLE IF NOT EXISTS wb_pickup_cache(
 market text PRIMARY KEY, rows_json jsonb NOT NULL DEFAULT '[]', fetched bigint NOT NULL DEFAULT 0,
 next_at bigint NOT NULL DEFAULT 0, problem text NOT NULL DEFAULT '');
 CREATE TABLE IF NOT EXISTS wb_pickup_receipts(
 market text NOT NULL, ref text NOT NULL, picked bigint NOT NULL, item jsonb NOT NULL, PRIMARY KEY(market,ref))`)
 .catch(e=>{ready=null;throw e});
}
const str=x=>String(x??'').trim().slice(0,350);
const day=x=>new Date(x+3*3600000).toISOString().slice(0,10);
export function pickupRows(report,now=Date.now()){
 const rows=new Map();
 for(const r of report){
  if(!r||r.completedDt&&!String(r.completedDt).startsWith('0001'))continue;
  const status=str(r.returnStatus),address=str(r.dstOfficeAddress),method=str(r.repaymentMethod);
  const readyAt=str(r.readyToReturnDt),expires=str(r.expiredDt);
  const stamp=s=>Date.parse(s.replace(' ','T')+(/Z$|[+-]\d\d:\d\d$/.test(s)?'':'+03:00'));
  const expired=stamp(expires)>0&&stamp(expires)<now;
  const moving=/в пути|едет|транзит|направлен|в дороге|отправлен|доставляется|не готов|утилиз|ист[её]к|обратно|выдан|получен продавцом/i.test(status);
  const atPoint=/готов[аоы]? к (выдаче|получению)|ожидает (выдачи|получения|продавца)|прибыл[ао]? (в|на) (пвз|пункт)|находится (в|на) пвз|доставлен[ао]? (в|на) пвз|можно забрать/i.test(status);
  const isPoint=/пвз|пункт[ае]? выдачи/i.test(method+' '+status)||(!method&&address);
  const canCollect=!!isPoint&&!moving&&!expired&&(atPoint||(!status&&stamp(readyAt)>0&&stamp(readyAt)<=now));
  const ids=[r.shkId,r.srid,r.stickerId,r.trackingNumber,r.orderId].map(str);
  const identity=ids.find(x=>x&&x!=='0');
  if(!identity)continue;
  const ref=createHash('sha256').update(JSON.stringify([identity,str(r.nmId),str(r.orderDt)])).digest('hex').slice(0,32);
  rows.set(ref,{ref,canCollect,expired,status,address,method,readyAt,expires,orderId:str(r.orderId),sticker:str(r.stickerId),sku:str(r.sku),nm:str(r.nmId),size:str(r.techSize),subject:str(r.subjectName),reason:str(r.returnReason),type:str(r.returnType),tracking:str(r.trackingNumber)});
 }
 return [...rows.values()];
}
export async function pickupReport(response){return response.status===204?{report:[],count:0}:response.json()}
async function sync(market){
 const now=Date.now();
 const lock=await pool.query(`INSERT INTO wb_pickup_cache(market,next_at) VALUES($1,$2)
 ON CONFLICT(market) DO UPDATE SET next_at=excluded.next_at WHERE wb_pickup_cache.next_at<=$3 RETURNING market`,[market,now+period,now]);
 if(!lock.rowCount)return;
 let retry=period;
 try{
  const token=await credentialFor(market,market==='WB2'?config.wbToken2:config.wbToken);
  if(!token)throw Error('Нет подключения WB');
  const query=new URLSearchParams({dateFrom:day(now-30*86400000),dateTo:day(now),status:'active',locale:'ru',limit:'1000',offset:'0'});
  const r=await fetch('https://seller-analytics-api.wildberries.ru/api/analytics/v1/item-returns?'+query,{headers:{Authorization:token},redirect:'error',signal:AbortSignal.timeout(30000)});
  if(!r.ok){
   for(const k of ['retry-after','x-ratelimit-retry']){
    const v=r.headers.get(k),ms=Number.isFinite(Number(v))?Number(v)*1000:Date.parse(v)-now;
    if(ms>retry)retry=ms;
   }
   throw Error('WB '+r.status+([401,403].includes(r.status)?' · проверьте доступ к Аналитике':''));
  }
  const data=await pickupReport(r);
  if(!Array.isArray(data.report))throw Error('Неполный ответ WB');
  const rows=pickupRows(data.report,now);
  const names=await pool.query('SELECT payload FROM wb_card_group_snapshots WHERE market=$1',[market]);
  const cards=new Map((names.rows[0]?.payload?.cards||[]).map(c=>[str(c.nmId),c]));
  for(const x of rows){
   const card=cards.get(x.nm);x.name=str(card?.title)||x.subject;x.article=str(card?.vendorCode);
  }
  await pool.query('UPDATE wb_pickup_cache SET rows_json=$2,fetched=$3,problem=$4 WHERE market=$1',[market,JSON.stringify(rows),now,Number(data.count)>1000||data.report.length===1000?'Показана первая тысяча записей WB':'']);
  console.info('WB_PICKUP_SYNC',config.storeProfile==='WB3'?'WB3':market,rows.length,rows.filter(x=>x.canCollect).length,JSON.stringify([...new Set(rows.map(x=>x.status.slice(0,65)))].slice(0,10)));
 }catch(e){
  const error=/^(WB \d+|Нет подключения|Неполный ответ)/.test(e.message)?e.message:'Ошибка загрузки отчёта';
  console.warn('WB_PICKUP_SYNC',config.storeProfile==='WB3'?'WB3':market,error,e.name,e.code||e.cause?.code||'');
  await pool.query('UPDATE wb_pickup_cache SET problem=$2,next_at=$3 WHERE market=$1',[market,error,now+retry]);
 }
}
export function startPickup(){
 async function tick(){await ensure();for(const market of markets())await sync(market)}
 const run=()=>tick().catch(()=>console.warn('WB_PICKUP_SYNC storage unavailable'));
 setTimeout(run,5000).unref();setInterval(run,60000).unref();
}
export function registerPickup(app){
 const path='/api/wb-pickup';
 app.get(path,requireTrustedOrigin,asyncRoute(async(req,res)=>{
  const market=req.query.market;
  if(!markets().includes(market))return res.sendStatus(400);
  await ensure();
  const cache=(await pool.query('SELECT rows_json,fetched,next_at,problem FROM wb_pickup_cache WHERE market=$1',[market])).rows[0];
  const picked=(await pool.query('SELECT ref,picked,item FROM wb_pickup_receipts WHERE market=$1 AND (picked>$2 OR ref=ANY($3::text[])) ORDER BY picked DESC',[market,Date.now()-90*86400000,(cache?.rows_json||[]).map(x=>x.ref)])).rows;
  const seen=new Set(picked.map(x=>x.ref));
  res.set('Cache-Control','no-store').json({ok:true,fetched:cache?.fetched||0,next:cache?.next_at||0,problem:cache?.problem||'',rows:[...(cache?.rows_json||[]).filter(x=>!seen.has(x.ref)),...picked.map(x=>({...x.item,picked:x.picked}))]});
 }));
 app.post(path,requireTrustedOrigin,requireWritesEnabled,asyncRoute(async(req,res)=>{
  const {market,ref,confirm,action}=req.body||{};
  if(!markets().includes(market)||!/^([a-f0-9]{32})$/.test(ref)||confirm!==true||!['pickup','undo'].includes(action))return res.sendStatus(400);
  await ensure();
  if(action==='undo'){
   const removed=await pool.query('DELETE FROM wb_pickup_receipts WHERE market=$1 AND ref=$2 AND EXISTS(SELECT 1 FROM wb_pickup_cache c WHERE c.market=$1 AND c.rows_json @> $3::jsonb)',[market,ref,JSON.stringify([{ref}])]);
   if(!removed.rowCount)return res.status(409).json({ok:false,error:'Возврат больше не активен в WB.'});
  }else{
   const hit=await pool.query(`INSERT INTO wb_pickup_receipts(market,ref,picked,item)
   SELECT market,$2,$3,x FROM wb_pickup_cache CROSS JOIN LATERAL jsonb_array_elements(rows_json) x
   WHERE market=$1 AND x->>'ref'=$2 AND x->>'canCollect'='true' AND fetched>$4
   ON CONFLICT(market,ref) DO NOTHING RETURNING ref`,[market,ref,Date.now(),Date.now()-2*3600000]);
   if(!hit.rowCount)return res.status(409).json({ok:false,error:'Проверьте статус возврата. Возможно, его уже забрали.'});
  }
  res.json({ok:true});
 }));
}
