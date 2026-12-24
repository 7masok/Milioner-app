import {sendLargeJson} from './large-json.js';
import {recoverOzonPostings,missingOzonPostings,createOzonPostingReader} from './ozon-posting-recovery.js';
import express from 'express';
import { createHash } from 'node:crypto';
import {REPORT_HISTORY_FROM,reportStoreStartDate} from './report-history-range.js';
import { pool } from './db.js';
import { credentialFor } from './connections.js';
import { asyncRoute, requireTrustedOrigin } from './http.js';
export const ozonRouter=express.Router();
let ready, running, historyTimer;
function ensureTable(){return ready ||= pool.query('CREATE TABLE IF NOT EXISTS ozon_fbo_cache (account TEXT PRIMARY KEY, payload JSONB NOT NULL, updated_at BIGINT NOT NULL)').catch(e=>{ready=null;throw e});}
async function accounts(){return (await pool.query("SELECT id,label FROM marketplace_credentials WHERE provider='OZON' AND enabled=1 AND encrypted_token IS NOT NULL")).rows;}
async function request(credentials,path,body){
 for(let attempt=0;attempt<3;attempt++){
  const response=await fetch('https://api-seller.ozon.ru'+path,{method:'POST',headers:{'Content-Type':'application/json','Client-Id':credentials.clientId,'Api-Key':credentials.apiKey},body:JSON.stringify(body),signal:AbortSignal.timeout(30000)});
  if(response.status>=500&&attempt<2){await new Promise(r=>setTimeout(r,1000*(attempt+1)));continue;}
  if(!response.ok){const detail=await response.json().catch(()=>({}));const reason=String(detail.message||detail.error?.message||'').replaceAll(String(credentials.apiKey),'[hidden]').replaceAll(String(credentials.clientId),'[hidden]').slice(0,300);const e=new Error('Ozon '+path+': HTTP '+response.status+(reason?' · '+reason:''));e.status=502;if(response.status===429){const retry=String(response.headers?.get('Retry-After')||'');e.retryAt=Number.isFinite(Number(retry))&&retry?Date.now()+Number(retry)*1000:Date.parse(retry)||Date.now()+15*60*1000}throw e;}
  const data=await response.json();if(data.error)throw new Error('Ozon '+path+': ошибка ответа');return data;
 }
}
export async function fetchPostings(credentials,from,to){
 const rows=[];let cursor='';
 for(let page=0;page<100;page++){
  const data=await request(credentials,'/v3/posting/fbo/list',{sort_dir:'asc',cursor,filter:{since:from,to},limit:100,translit:false,with:{analytics_data:true,financial_data:true}});
  if(!Array.isArray(data.postings))throw new Error('Ozon: неизвестный формат отправлений ФБО');
  rows.push(...data.postings.map(p=>({...p,products:(p.products||[]).map(x=>({...x,price:typeof x.price==='object'?x.price.amount??x.price.value:x.price,currency_code:x.price?.currency||x.price?.currency_code||x.currency_code||x.currency||p.financial_data?.currency_code}))})));
  if(!data.has_next)return [...new Map(rows.map(x=>[x.posting_number,x])).values()];
  if(!data.cursor||data.cursor===cursor)throw new Error('Ozon: повтор курсора отправлений');cursor=data.cursor;
 }throw new Error('Ozon: превышен лимит страниц отправлений');
}
export async function fetchPostingHistory(credentials,from,to,previous={},fetchRows=fetchPostings){
 const requested=Date.parse(previous.targetFrom||'');
 const target=Math.max(Number(previous.openingFrom)||0,Math.min(REPORT_HISTORY_FROM,Date.parse(to)-366*86400000,Number.isFinite(requested)?requested:Infinity)),fresh=await fetchRows(credentials,from,to),cachedFrom=Date.parse(previous.from||'');
 let older=Array.isArray(previous.rows)?previous.rows:[],coveredFrom=Number.isFinite(cachedFrom)?Math.min(cachedFrom,Date.parse(from)):Date.parse(from);
 // One bounded older chunk per normal sync. Do not claim the target until fetched.
 if(coveredFrom>target){const olderTo=new Date(coveredFrom).toISOString(),olderFrom=new Date(Math.max(target,coveredFrom-30*86400000)).toISOString();older=[...older,...await fetchRows(credentials,olderFrom,olderTo)];coveredFrom=Date.parse(olderFrom)}
 const historyFrom=new Date(coveredFrom).toISOString();
 // Keep all previously collected orders. Coverage is advanced only by complete
 // requests; the age of an individual saved row is not proof of coverage.
 // A list response may omit an already known posting. Retain its confirmed
 // record (including recovered details) until an actual newer record replaces it.
 const outsideCoverage=older.filter(row=>Date.parse(row.created_at||row.in_process_at||'')<Date.parse(historyFrom));
 const retained=older.filter(row=>{const t=Date.parse(row.created_at||row.in_process_at||'');return t>=Date.parse(historyFrom)&&t<Date.parse(from)});
 const freshNumbers=new Set(fresh.map(p=>p.posting_number));
 const omittedRecent=older.filter(row=>Date.parse(row.created_at||row.in_process_at||'')>=Date.parse(from)&&!freshNumbers.has(row.posting_number));
 return {rows:[...new Map([...outsideCoverage,...retained,...omittedRecent,...fresh].map(row=>[row.posting_number,row])).values()],from:historyFrom,to,targetFrom:new Date(target).toISOString(),...(previous.reconciliation?{reconciliation:previous.reconciliation}:{})};
}
export async function fetchStocks(credentials){
 const rows=[];let cursor='';
 for(let page=0;page<100;page++){
  const data=await request(credentials,'/v4/product/info/stocks',{filter:{visibility:'ALL'},limit:1000,cursor});
  const result=data.result||data,items=result.items;
  if(!Array.isArray(items))throw new Error('Ozon: неизвестный формат остатков');
  rows.push(...items.map(x=>({...x,stocks:(x.stocks||[]).filter(s=>String(s.type).toLowerCase()==='fbo')})));
  const next=result.cursor||'';
  if(items.length<1000||!next)return rows;
  if(next===cursor)throw new Error('Ozon: повтор курсора остатков');cursor=next;
 }throw new Error('Ozon: превышен лимит страниц остатков');
}
const SUPPLY_STATES=['DATA_FILLING','READY_TO_SUPPLY','ACCEPTED_AT_SUPPLY_WAREHOUSE','IN_TRANSIT','ACCEPTANCE_AT_STORAGE_WAREHOUSE','REPORTS_CONFIRMATION_AWAITING','REPORT_REJECTED','COMPLETED','REJECTED_AT_SUPPLY_WAREHOUSE','CANCELLED','OVERDUE','SUPPLY_VARIANTS_ARRANGING','SUPPLY_VARIANTS_CONFIRMATION','TIMESLOT_BOOKING'];
function cachedBundleItems(previousRows){
 const map=new Map();
 for(const order of Array.isArray(previousRows)?previousRows:[])for(const supply of order?.supplies||[]){
  const key=String(supply?.bundle_id||'');if(key&&Array.isArray(supply?.items)&&supply.items.length)map.set(key,supply.items);
 }
 return map;
}
async function enrichCrossdockBundles(credentials,orders,previousRows=[]){
 const cached=cachedBundleItems(previousRows);let budget=12;
 for(const order of orders)for(const supply of order?.supplies||[]){
  if(!supply?.is_crossdock)continue;
  const bundleId=String(supply?.bundle_id||'');
  if(!bundleId){supply.items=[];supply.bundle_error='Нет bundle_id';continue;}
  if(cached.has(bundleId)){supply.items=cached.get(bundleId);continue;}
  if(budget<=0){supply.items=[];supply.bundle_pending=true;continue;}
  budget--;
  try{supply.items=await fetchSupplyBundle(credentials,bundleId);supply.bundle_error='';}
  catch(e){supply.items=[];supply.bundle_error=String(e.message||e);}
  await new Promise(r=>setTimeout(r,150));
 }
 return orders;
}
export async function fetchSupplyOrders(credentials,previousRows=[]){
 const listed=await request(credentials,'/v3/supply-order/list',{filter:{states:SUPPLY_STATES},last_id:'',limit:100,sort_by:'ORDER_CREATION',sort_dir:'DESC'});
 const ids=(Array.isArray(listed.order_ids)?listed.order_ids:[]).map(String).filter(Boolean);
 if(!ids.length)return [];
 const rows=[];
 for(let offset=0;offset<ids.length;offset+=50){
  const data=await request(credentials,'/v3/supply-order/get',{order_ids:ids.slice(offset,offset+50)});
  if(!Array.isArray(data.orders))throw new Error('Ozon: неизвестный формат заявок FBO');
  rows.push(...data.orders);
 }
 return enrichCrossdockBundles(credentials,rows,previousRows);
}
async function fetchSupplyBundle(credentials,bundleId){
 const rows=[];let lastId='';
 for(let page=0;page<100;page++){
  const data=await request(credentials,'/v1/supply-order/bundle',{bundle_ids:[String(bundleId)],last_id:lastId,limit:100,is_asc:true,sort_field:'SKU'});
  if(!Array.isArray(data.items))throw new Error('Ozon: неизвестный формат состава поставки');
  rows.push(...data.items);
  if(!data.has_next)return rows;
  const next=String(data.last_id||'');if(!next||next===lastId)throw new Error('Ozon: повтор курсора состава поставки');lastId=next;
 }
 throw new Error('Ozon: превышен лимит страниц состава поставки');
}
async function detailedSupplyOrder(credentials,orderId){
 const data=await request(credentials,'/v3/supply-order/get',{order_ids:[String(orderId)]});
 const order=Array.isArray(data.orders)?data.orders[0]:null;if(!order)throw new Error('Ozon: заявка FBO не найдена');
 const supplies=[];
 for(const supply of order.supplies||[]){
  let items=[];let error='';
  try{items=supply.bundle_id?await fetchSupplyBundle(credentials,supply.bundle_id):[];}catch(e){error=String(e.message||e);}
  supplies.push({...supply,items,bundle_error:error});
 }
 return {...order,supplies};
}
export function normalizeAccruals(accruals,date,types){
 const rows=[];
 for(let index=0;index<accruals.length;index++){
  const a=accruals[index],posting=a.posting||{},unitNumber=String(a.unit_number||''),accruedCategory=String(a.accrued_category||'');
  const add=(value,name,sku,kind='service',typeId='',scope='service')=>{
   if(value==null)return;
   if(typeof value!=='object'||!Number.isFinite(Number(value.amount)))throw new Error('Ozon: неизвестный формат суммы начисления');
   const amount=Number(value.amount);
   rows.push({operation_id:date+':'+String(a.accrual_id??index)+':'+rows.length,operation_date:date+'T12:00:00Z',operation_type_name:name,operation_type_id:String(typeId||a.type_id||''),unit_number:unitNumber,accrued_category:accruedCategory,fee_scope:scope,amount,currency_code:value.currency,accruals_for_sale:kind==='sale'?amount:0,sale_commission:kind==='commission'?amount:0,posting:{posting_number:posting.posting_number||''},items:sku?[{sku:String(sku)}]:[]});
  };
  for(const p of posting.products||[]){
   add(p.commission?.seller_price,'Продажа',p.sku,'sale',a.type_id,'posting');
   add(p.commission?.sale_commission,'Комиссия Ozon',p.sku,'commission',a.type_id,'posting');
   const delivery=p.delivery;
   if(delivery?.services?.length){for(const fee of delivery.services)add(fee.accrued,types.get(String(fee.type_id))||'Доставка · '+fee.type_id,p.sku,'service',fee.type_id,'posting_delivery');}
   else add(delivery?.total_accrued,'Доставка',p.sku,'service',a.type_id,'posting_delivery');
  }
  for(const group of a.item_fees?.fees||[])for(const fee of group.fees||[])add(fee.accrued,types.get(String(fee.type_id))||'Услуга · '+fee.type_id,group.sku,'service',fee.type_id,'item_fee');
  const fee=a.non_item_fee;if(fee)add(fee.accrued,types.get(String(fee.type_id))||'Услуга · '+fee.type_id,null,'service',fee.type_id,'non_item_fee');
  if(!a.posting&&!a.item_fees&&!a.non_item_fee)throw new Error('Ozon: неизвестная категория начисления '+String(a.accrued_category));
 }
 return rows;
}
export async function fetchFinance(credentials,from,to){
 const typesData=await request(credentials,'/v1/finance/accrual/types',{});
 const types=new Map((typesData.accrual_types||[]).map(x=>[String(x.id),x.description||x.name]));
 const rows=[];const end=to.slice(0,10);
 for(let day=new Date(from.slice(0,10)+'T00:00:00Z');day.toISOString().slice(0,10)<=end;day.setUTCDate(day.getUTCDate()+1)){
  const date=day.toISOString().slice(0,10);let cursor='';const raw=[];
  for(let page=0;page<200;page++){
   const data=await request(credentials,'/v1/finance/accrual/by-day',{date,last_id:cursor});
   if(!Array.isArray(data.accruals))throw new Error('Ozon: неизвестный формат начислений');
   raw.push(...data.accruals);
   const next=data.last_id||'';if(!next||!data.accruals.length)break;
   if(next===cursor||page===199)throw new Error('Ozon: не завершена загрузка начислений за '+date);
   cursor=next;await new Promise(r=>setTimeout(r,300));
  }
  rows.push(...normalizeAccruals(raw,date,types));
  await new Promise(r=>setTimeout(r,300));
 }
 return rows;
}
// Accruals are calendar-day records. Refresh a small recent overlap, then
// advance one seven-day archive chunk. Completed days are retained in PostgreSQL.
export async function fetchFinanceHistory(credentials,to,previous={},fetchRows=fetchFinance,{archiveOnly=false,start=0}={}){
 const DAY=86400000,end=Date.parse(to),today=Date.parse(new Date(end+18000000).toISOString().slice(0,10)+'T00:00:00Z'),goal=Math.max(today-364*DAY,start||0),from=Math.max(goal,today-2*DAY),oldFrom=Date.parse(String(previous.coveredFromDate||previous.from||'').slice(0,10)+'T00:00:00Z'),oldTo=Date.parse(previous.to||'');
 let covered=Number.isFinite(oldFrom)?oldFrom:from,rows=Array.isArray(previous.rows)?previous.rows:[];
 const replace=async(a,b)=>{const fresh=await fetchRows(credentials,new Date(a).toISOString(),new Date(b).toISOString());if(!Array.isArray(fresh))throw Error('Ozon: неизвестная финансовая история');const after=b+DAY;rows=[...rows.filter(r=>{const t=Date.parse(r.operation_date||'');return t<a||t>=after}),...fresh]};
 let coveredTo=archiveOnly&&Number.isFinite(oldTo)&&Number.isFinite(oldFrom)?previous.to:to;
 if(!archiveOnly||!Number.isFinite(oldTo)||!Number.isFinite(oldFrom)){const freshFrom=Number.isFinite(oldTo)?Math.max(covered,Math.min(from,Date.parse(new Date(oldTo+18000000).toISOString().slice(0,10)+'T00:00:00Z'))):from,freshTo=Math.min(today,freshFrom+6*DAY);await replace(freshFrom,freshTo);covered=Math.min(covered,freshFrom);if(freshTo<today)coveredTo=new Date(freshTo+DAY-18000000).toISOString()}
 if(covered>goal){const next=Math.max(goal,covered-7*DAY);await replace(next,covered-DAY);covered=next}
 return {rows,coveredFromDate:new Date(covered).toISOString().slice(0,10),from:new Date(covered-18000000).toISOString(),to:coveredTo,targetFrom:new Date(goal-18000000).toISOString()};
}
function scheduleHistory(delay=60000){
 if(historyTimer)return;
 historyTimer=setTimeout(()=>{historyTimer=null;syncOzon(true).catch(e=>console.error('Ozon history sync failed',String(e.message||e)))},delay);
 historyTimer.unref();
}
async function run(historyOnly=false){
 await ensureTable();const results=[];let pending=false,historyFailed=false;
 const stored=(await pool.query("SELECT payload FROM warehouse_state WHERE id=1")).rows[0]?.payload,startDate=reportStoreStartDate(stored,'Ozon'),storeStart=startDate?Date.parse(startDate+'T00:00:00Z'):0;
 for(const account of await accounts()){
  const previous=(await pool.query('SELECT payload FROM ozon_fbo_cache WHERE account=$1',[account.id])).rows[0]?.payload||{};
  const targetFrom=new Date(Math.max(storeStart?storeStart-18000000:0,Math.min(REPORT_HISTORY_FROM,Date.now()-366*86400000,Date.parse(previous.historyTargetFrom||'')||Infinity))).toISOString();
  const financeGoal=Math.max(storeStart||0,Date.parse(new Date(Date.now()+18000000).toISOString().slice(0,10)+'T00:00:00Z')-364*86400000)-18000000,financePending=!(Date.parse(previous.finance?.from||'')<=financeGoal)||Date.parse(previous.finance?.to||'')<Date.now()-86400000;
  const gapsPending=missingOzonPostings(previous).length>0;
  if(historyOnly&&Date.parse(previous.postings?.from||'')<=Date.parse(targetFrom)&&!financePending&&!gapsPending)continue;
  const allowedAt=Math.max(Number(previous.historyRetryAt)||0,historyOnly?(Number(previous.postings?.updatedAt)||0)+60000:0);
  if(Date.now()<allowedAt){scheduleHistory(allowedAt-Date.now());if(historyOnly)continue}
  let credentials;
  try{credentials=JSON.parse(await credentialFor(account.id));if(!credentials.clientId||!credentials.apiKey)throw new Error('missing');}catch{results.push({account:account.id,error:'Проверьте Client ID и API-ключ'});continue;}
  const to=new Date().toISOString(),from=new Date(Math.max(storeStart?storeStart-18000000:0,Date.now()-30*86400000)).toISOString();
  const payload={...previous,account:account.id,label:account.label,scheme:'FBO',attemptAt:Date.now(),historyTargetFrom:targetFrom,errors:historyOnly?{...previous.errors}:{}};
  for(const [key,fn] of [...(historyOnly&&Date.parse(previous.postings?.from||'')<=Date.parse(targetFrom)?[]:[['postings',()=>fetchPostingHistory(credentials,from,to,{...previous.postings,targetFrom,openingFrom:storeStart?storeStart-18000000:0})]]),...(!historyOnly||financePending?[['finance',()=>fetchFinanceHistory(credentials,to,previous.finance||{},fetchFinance,{archiveOnly:historyOnly&&Date.parse(previous.finance?.to||'')>=Date.now()-86400000,start:storeStart})]]:[]),...(!historyOnly?[['stocks',()=>fetchStocks(credentials)],['supplies',()=>fetchSupplyOrders(credentials,previous.supplies?.rows||[])]]:[])]){
   if(key==='finance'&&Number(previous.financeRetryAt)>Date.now()){payload.errors.finance=previous.errors?.finance||'Финансовая история Ozon ожидает повторной попытки';continue}
   if(key==='postings'&&Number(previous.historyRetryAt)>Date.now()){payload.errors.postings=previous.errors?.postings||'История Ozon ожидает повторной попытки';continue}
   delete payload.errors[key];
   try{const result=await fn();payload[key]={...(['postings','finance'].includes(key)?result:{rows:result,from,to}),updatedAt:Date.now()};}
   catch(e){payload.errors[key]=String(e.message||e);if(key==='finance')payload.financeRetryAt=Math.max(Number(e.retryAt)||0,Date.now()+15*60*1000);}
  }
  // Five exact read requests per minute, persisted cooldowns and the existing
  // single-account sync mutex; no stock, receipt or order mutation.
  payload.postings=await recoverOzonPostings(payload,createOzonPostingReader((path,body)=>request(credentials,path,body)));
  if(payload.postings.reconciliation.pending){pending=true;}
  if(!payload.errors.finance)payload.financeRetryAt=0;
  payload.historyRetryAt=payload.errors.postings?(Number(previous.historyRetryAt)>Date.now()?Number(previous.historyRetryAt):Date.now()+15*60*1000):0;
  // Preserve an earlier target requested while this sync was in flight.
  await pool.query("INSERT INTO ozon_fbo_cache(account,payload,updated_at) VALUES($1,$2::jsonb,$3) ON CONFLICT(account) DO UPDATE SET payload=EXCLUDED.payload || jsonb_build_object('historyTargetFrom',LEAST(ozon_fbo_cache.payload->>'historyTargetFrom',EXCLUDED.payload->>'historyTargetFrom')),updated_at=EXCLUDED.updated_at",[account.id,JSON.stringify(payload),Date.now()]);
  if(!payload.postings?.from||Date.parse(payload.postings.from)>Date.parse(targetFrom)){pending=true;if(payload.errors.postings)historyFailed=true}
  if(!(Date.parse(payload.finance?.from||'')<=financeGoal)||Date.parse(payload.finance?.to||'')<Date.now()-86400000){pending=true;if(payload.errors.finance)historyFailed=true}
  console.info('Ozon financial daily history progress',JSON.stringify({account:account.id,from:payload.finance?.from,targetFrom:new Date(financeGoal).toISOString(),rows:payload.finance?.rows?.length||0,retryAt:payload.financeRetryAt||null,error:payload.errors.finance||null}));
  if(historyOnly)console.info('Ozon order history progress',JSON.stringify({account:account.id,from:payload.postings?.from,targetFrom,pending,failed:Boolean(payload.errors.postings)}));
  const result={account:account.id,postings:payload.postings?.rows?.length||0,stocks:payload.stocks?.rows?.length||0,finance:payload.finance?.rows?.length||0,supplies:payload.supplies?.rows?.length||0,errors:payload.errors};
  results.push(result);if(result.error||Object.keys(result.errors||{}).length)console.warn('Ozon FBO sync issue',JSON.stringify(result));
 }
 if(pending)scheduleHistory(historyFailed?15*60*1000:60000);
 return {ok:results.every(x=>!x.error&&!Object.keys(x.errors||{}).length),results};
}
export function syncOzon(historyOnly=false){if(!running)running=run(historyOnly).finally(()=>{running=null});return running;}
export function startOzonSyncLoop(){const tick=()=>syncOzon().catch(e=>console.error('Ozon FBO sync failed',String(e.message||e)));setTimeout(tick,5000).unref();setInterval(tick,10*60*1000).unref();}
ozonRouter.use(requireTrustedOrigin);
ozonRouter.post('/ozon-order-history',asyncRoute(async(req,res)=>{
 const from=Number(req.body?.from);
 if(!Number.isFinite(from)||from<Date.UTC(2000,0,1)||from>Date.now())return res.status(400).json({ok:false,error:'Некорректная дата истории Ozon'});
 await ensureTable();const configured=await accounts(),target=new Date(from).toISOString();
 await pool.query("INSERT INTO ozon_fbo_cache(account,payload,updated_at) SELECT id,jsonb_build_object('account',id,'historyTargetFrom',$1::text),0 FROM unnest($2::text[]) AS selected(id) WHERE true ON CONFLICT(account) DO UPDATE SET payload=ozon_fbo_cache.payload || jsonb_build_object('historyTargetFrom',LEAST(ozon_fbo_cache.payload->>'historyTargetFrom',EXCLUDED.payload->>'historyTargetFrom'))",[target,configured.map(x=>x.id)]);
 // The live snapshot remains immediately available. Only the server collects
 // older orders, in bounded chunks, using the existing single sync mutex.
 if(configured.length)scheduleHistory();
 res.status(202).json({ok:true,configured:configured.length>0,pending:configured.length>0});
}));
export function compactOzonAccount(account){
 const pick=(value,keys)=>Object.fromEntries(keys.filter(key=>value?.[key]!==undefined).map(key=>[key,value[key]]));
 if(!account.postings)return account;
 return{...account,postings:{...account.postings,rows:(account.postings.rows||[]).map(posting=>({
  ...pick(posting,['posting_number','created_at','in_process_at','delivered_date','status','fulfillment']),
  products:(posting.products||[]).map(product=>pick(product,['sku','offer_id','name','quantity','price','currency_code','currency']))
 }))}};
}
export async function readOzonCacheResponse(db,configured,{statusOnly=false,revision='',compact=false,syncing=false}={}){
 const ids=configured.map(x=>String(x.id)).sort();
 const version=rows=>createHash('sha256').update(JSON.stringify([ids,rows.map(r=>[String(r.account),String(r.updated_at),String(r.version)]).sort((a,b)=>a[0].localeCompare(b[0]))])).digest('hex');
 const base={ok:true,configured:ids.length>0,syncing};
 if(statusOnly||revision){
  const meta=(await db.query('SELECT account,updated_at,xmin::text AS version FROM ozon_fbo_cache WHERE account=ANY($1::text[])',[ids])).rows;
  const current=version(meta);
  if(statusOnly)return {...base,revision:current,accounts:meta.map(r=>({account:r.account}))};
  if(revision===current)return {...base,revision:current,unchanged:true};
 }
 const rows=(await db.query('SELECT account,payload,updated_at,xmin::text AS version FROM ozon_fbo_cache WHERE account=ANY($1::text[])',[ids])).rows;
 const visible=rows.map(x=>x.payload).filter(x=>ids.includes(String(x.account)));
 return {...base,revision:version(rows),accounts:compact?visible.map(compactOzonAccount):visible};
}
ozonRouter.get('/ozon-fbo',asyncRoute(async(req,res)=>{
 await ensureTable();const configured=await accounts();
 await sendLargeJson(req,res,await readOzonCacheResponse(pool,configured,{statusOnly:req.query.status==='1',revision:String(req.query.revision||''),compact:req.query.compact==='1',syncing:Boolean(running)}));
}));
ozonRouter.get('/ozon-supply-order',asyncRoute(async(req,res)=>{
 const accountId=String(req.query.account||''),orderId=String(req.query.orderId||'');
 if(!accountId||!orderId)return res.status(400).json({ok:false,error:'Нужны account и orderId'});
 const configured=(await accounts()).find(x=>String(x.id)===accountId);if(!configured)return res.status(404).json({ok:false,error:'Ozon магазин не найден'});
 const credentials=JSON.parse(await credentialFor(accountId));
 const order=await detailedSupplyOrder(credentials,orderId);
 res.json({ok:true,account:accountId,label:configured.label,order});
}));
ozonRouter.post('/ozon-sync-now',asyncRoute(async(_req,res)=>{syncOzon().catch(e=>console.error('Ozon FBO sync failed',String(e.message||e)));res.status(202).json({ok:true,syncing:true});}));
