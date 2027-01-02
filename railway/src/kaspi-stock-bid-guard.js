import {parts,warehouseQty} from './fbo-warehouse/core.js';
import {zeroStockDays,demandWindow} from './wb-ad-inventory.js';
import {hydrateWarehouseProducts} from './warehouse-products.js';
import {hydrateWarehouseReservations} from './warehouse-reservations.js';
import {hydrateWarehousePurchases} from './warehouse-purchases.js';
import {confirmedKaspiIdentities} from './kaspi-product-identities.js';
import {optedIn} from './kaspi-automation-policy.js';

const DAY=86400000, minBid=3, days=7;
const array=x=>Array.isArray(x)?x:[];
const n=x=>Math.max(0,Number(x)||0);
const id=x=>String(x??'').trim();
const skuKey=x=>{const s=id(x);return /^\d+$/.test(s)?s.replace(/^0+/,'')||'0':s.toLowerCase()};
const validStock=x=>x!==null&&x!==undefined&&x!==''&&Number.isSafeInteger(Number(x))&&Number(x)>=0;
const realArrival=row=>['received','at_warehouse'].includes(row.status)&&n(row.qty)>0&&
 !row.inventoryAdjustment&&!row.opening&&!row.relocation&&!row.returnAdjustment&&!row.adjustmentMovementId;
const receiptTime=row=>Math.max(n(row.receiptRecordedAt),n(row.warehouseReceivedAt||row.receivedAt));
const identityKey=row=>JSON.stringify([row.accountId,row.campaignId,row.sku]);
export const stockGuardBlocked=(settings,productId)=>Boolean(settings.kaspiStockGuardRisks?.[String(productId)]||
 Object.values(settings.kaspiStockBidGuards||{}).some(row=>row.productId===String(productId)));
// Calendar days touched by stock protection are not comparable demand data.
export function stockGuardContaminated(settings,productId,from,to){
 return array(settings.kaspiStockGuardWindows?.[String(productId)]).some(w=>
  Number(w.startedAt)<to&&(!w.endedAt||Number(w.endedAt)>from));
}
export function syncStockGuardWindows(settings,now){
 const windows=settings.kaspiStockGuardWindows||={};
 const active=new Set([...Object.keys(settings.kaspiStockGuardRisks||{}),
  ...Object.values(settings.kaspiStockBidGuards||{}).map(row=>row.productId)]);
 for(const pid of new Set([...Object.keys(windows),...active])){
  const list=array(windows[pid]).filter(w=>!w.endedAt||w.endedAt>now-120*DAY);
  const tail=list.at(-1);
  if(active.has(pid)&&(!tail||tail.endedAt))list.push({startedAt:now});
  else if(!active.has(pid)&&tail&&!tail.endedAt)tail.endedAt=now;
  if(list.length)windows[pid]=list;else delete windows[pid];
 }
}


export function kaspiGuardForecast(state,orders,now){
 const start=demandWindow(now),end=start+30*DAY,products=array(state.products),byId=new Map(products.map(p=>[id(p.id),p]));
 const lots=new Map(),reserved=new Map(),warehouseReserved=new Map(),daily=new Map(),receipts=new Map(),index=new Map();
 const add=(map,key,qty)=>map.set(key,(map.get(key)||0)+qty);
 const partsCache=new Map();
 const components=pid=>{pid=id(pid);if(!partsCache.has(pid)){try{partsCache.set(pid,parts(state,pid))}catch{partsCache.set(pid,[])}}return partsCache.get(pid)};
 for(const p of products)for(const market of ['kaspi','wb','wb2','wb3','ozon']){
  const codes=[...new Set([p[market],...array(p[market+'Aliases'])].map(skuKey).filter(Boolean))];
  for(const code of codes){const key=market+':'+code,list=index.get(key)||[];list.push(id(p.id));index.set(key,list)}
 }
 for(const row of array(state.purchases)){
  const pid=id(row.productId);add(lots,pid,warehouseQty(row));
  if(realArrival(row)&&receiptTime(row)<=now)receipts.set(pid,Math.max(receipts.get(pid)||0,receiptTime(row)));
 }
 for(const row of array(state.reservations))if(row.active===true){
  if(row.source==='FBO')add(warehouseReserved,id(row.productId),n(row.warehouseQty));
  for(const c of components(row.productId))add(reserved,id(c.product.id),c.qty*n(row.qty));
 }
 for(const row of orders){
  if(/cancel|return|declin|defect|отмен|возврат|отказ/i.test([row.status,row.state].join(' ')))continue;
  const market=({Kaspi:'kaspi',WB:'wb',WB1:'wb',WB2:'wb2',WB3:'wb3',Ozon:'ozon'})[row.market],day=Number(row.day);
  if(!market||day<start||day>=end||!Number.isFinite(day))continue;
  const matches=index.get(market+':'+skuKey(row.sku))||[];
  if(matches.length!==1)continue;
  for(const c of components(matches[0])){
   const pid=id(c.product.id),map=daily.get(pid)||new Map();
   add(map,day,c.qty*n(row.qty));daily.set(pid,map);
  }
 }
 const history=new Map();
 for(const row of array(state.movements)){
  const pid=id(row.productId),rows=history.get(pid)||[];rows.push(row);history.set(pid,rows);
 }
 const simple=new Map();
 for(const p of products){
  if(p.kind==='bundle'||p.kind==='variant-group'||!validStock(p.stock))continue;
  const pid=id(p.id),sale=Math.max(0,Number(p.stock)-(reserved.get(pid)||0));
  const available=Math.max(0,Math.floor(Number(p.stock)-(reserved.get(pid)||0)+(lots.get(pid)||0)-(warehouseReserved.get(pid)||0)));
  const zeros=zeroStockDays(p,history.get(pid)||[],start,end,now),map=daily.get(pid)||new Map();
  let qty=0,sample=0;
  for(let day=start;day<end;day+=DAY){const q=map.get(day)||0;if(stockGuardContaminated(state.settings||{},pid,day,day+DAY)||(!q&&zeros.has(day)))continue;qty+=q;sample++}
  simple.set(pid,{sale,available,daily:sample?qty/sample:0,receiptAt:receipts.get(pid)||0});
 }
 const result=new Map();
 for(const p of products){
  const pid=id(p.id),cs=components(pid);
  if(!cs.length||cs.some(c=>!simple.has(id(c.product.id))))continue;
  const values=cs.map(c=>({...simple.get(id(c.product.id)),qty:c.qty}));
  const available=Math.floor(Math.min(...values.map(x=>x.available/x.qty))),sale=Math.floor(Math.min(...values.map(x=>x.sale/x.qty)));
  const demand=Math.max(...values.map(x=>x.daily/x.qty)),receiptAt=Math.max(...values.map(x=>x.receiptAt));
  result.set(pid,{available,sale,daily:Math.round(demand*1e6)/1e6,receiptAt,low:available===0||available+1e-9<days*demand});
 }
 return result;
}
export function matchKaspiGuardProduct(state,identities,sku){
 const key=JSON.stringify(['sku',id(sku)]),links=state.settings?.kaspiAdProductLinks;
 const products=array(state.products).filter(p=>p.kind!=='variant-group');
 if(links&&Object.hasOwn(links,key)){
  const p=products.find(p=>id(p.id)===id(links[key]));return p?id(p.id):null;
 }
 const evidence=identities.filter(row=>skuKey(row.productCode)===skuKey(sku));
 const codes=new Set((evidence.length?evidence.flatMap(row=>array(row.merchantSkus)):[sku]).map(skuKey).filter(Boolean));
 const matches=products.filter(p=>[p.kaspi,...array(p.kaspiAliases)].map(skuKey).some(code=>codes.has(code)));
 return matches.length===1?id(matches[0].id):null;
}
// A saved intention always precedes a remote write. On a retry, live state
// decides whether the original request took effect; do not overwrite a human edit.
export function kaspiGuardTransition(hold,forecast,live,now){
 if(!forecast||!Number.isFinite(live)||live<minBid)return {action:'wait'};
 if(!hold)return forecast.low?{action:'create',hold:{before:live,startedAt:now,phase:'lowering'}}:{action:'none'};
 const recovered=!forecast.low&&forecast.sale>0&&forecast.receiptAt>hold.startedAt&&forecast.available+1e-9>=days*n(hold.daily);
 if(hold.phase==='manual')return {action:recovered?'release':'wait'};
 if(hold.phase==='restoring'){
  if(live===hold.before)return {action:'release'};
  if(live!==minBid)return {action:'manual'};
  return recovered?{action:'restore',bid:hold.before}:{action:'wait'};
 }
 if(hold.phase==='held'&&live!==minBid)return {action:'manual'};
 if(hold.phase==='lowering'){
  if(live!==hold.before&&live!==minBid)return {action:'manual'};
  if(live===minBid)return {action:'held'};
  if(!forecast.low)return {action:'release'};
  return {action:'lower',bid:minBid};
 }
 if(recovered)return hold.before===minBid?{action:'release'}:{action:'prepare-restore'};
 return {action:'wait'};
}

async function readStock(db,now){
 const from=demandWindow(now),end=from+30*DAY;
 const [row,orders,movements,identities]=await Promise.all([
  db.query('SELECT payload FROM warehouse_state WHERE id=1'),
  db.query(`SELECT market,sku,status,state,FLOOR((creation_date+18000000)/86400000.0)*86400000-18000000 AS day,SUM(qty) AS qty FROM marketplace_order_lines
   WHERE creation_date >= $1 AND creation_date < $2 GROUP BY market,sku,status,state,day`,[from,end]),
  db.query(`SELECT payload FROM warehouse_movements WHERE movement_date >= $1 AND COALESCE(payload->>'stockScope',payload->'stockBalance'->>'scope','sale')='sale'
    UNION ALL SELECT payload FROM (SELECT payload,DENSE_RANK() OVER(PARTITION BY product_id ORDER BY movement_date DESC) AS pos FROM warehouse_movements WHERE movement_date<$1 AND movement_date>0 AND COALESCE(payload->>'stockScope',payload->'stockBalance'->>'scope','sale')='sale') opening WHERE pos=1`,[from]),
  confirmedKaspiIdentities(db)
 ]);
 if(!row.rows[0])throw Error('Склад не загружен');
 let state=row.rows[0].payload;
 if(typeof state==='string')state=JSON.parse(state);
 state=await hydrateWarehouseProducts(db,await hydrateWarehouseReservations(db,await hydrateWarehousePurchases(db,state)));
 state.movements=movements.rows.map(r=>typeof r.payload==='string'?JSON.parse(r.payload):r.payload);
 return {state,forecasts:kaspiGuardForecast(state,orders.rows,now),identities};
}
export async function runKaspiStockGuard({db,settings,connection,now,edit,marketing,stopTests,read=readStock}){
 const accountId=String(connection.accountId||'');
 const selected=Object.entries(settings.kaspiAutomationCampaigns||{}).filter(([k,on])=>on===true&&k.startsWith(accountId+':')&&/^\d+$/.test(k.split(':')[1])).map(([k])=>k.split(':')[1]);
 if(!accountId||!selected.length||settings.kaspiStockGuardScanAt>now-10*60000)return;
 const {state,forecasts,identities}=await read(db,now);
 const linkedIds=new Set(array(state.products).filter(p=>[p.kaspi,...array(p.kaspiAliases)].some(Boolean)).map(p=>id(p.id)));
 const risks=Object.fromEntries([...forecasts].filter(([pid,r])=>r.low&&linkedIds.has(pid)));
 // Immediate exclusion of low-stock products, even if Kaspi is offline or a
 // bid update needs retry. Keep original bid/test state in the same transaction.
 await edit(latest=>{
  const old=latest.kaspiStockGuardRisks||{};
  const changed=JSON.stringify(old)!==JSON.stringify(risks);
  if(changed)latest.kaspiStockGuardRisks=risks;
  latest.kaspiStockGuardScanAt=now;
  syncStockGuardWindows(latest,now);stopTests(latest,now);return true;
 });
 settings.kaspiStockGuardRisks=risks;
 if(!connection.connected||connection.reconnect)return;
 const holds=settings.kaspiStockBidGuards||={};
 const today=new Date(now+18000000).toISOString().slice(0,10);
 let writes=0;
 // Persist a write-ahead state before changing a bid, and confirm the response.
 // Opted-out campaigns never get automated bid writes.
 const set=async(key,row,action)=>{
  const changed=await edit(latest=>{
   const map=latest.kaspiStockBidGuards||={};
   const prior=map[key];
   if(!optedIn(latest,row)||JSON.stringify(prior||null)!==JSON.stringify(holds[key]||null))return false;
   const linkKey=JSON.stringify(['sku',row.sku]);
   if(latest.kaspiAdProductLinks?.[linkKey]!==state.settings?.kaspiAdProductLinks?.[linkKey])return false;
   if(action==='release'){delete map[key];syncStockGuardWindows(latest,now);return true}
   map[key]=row;syncStockGuardWindows(latest,now);stopTests(latest,now);return true;
  });
  if(changed){if(action==='release')delete holds[key];else holds[key]=row;
   console.info('KASPI_STOCK_GUARD',JSON.stringify({action,sku:row.sku,campaignId:row.campaignId,productId:row.productId,before:row.before,phase:row.phase,...(row.lastError?{error:row.lastError}:{}),available:forecasts.get(row.productId)?.available??row.available,daily:forecasts.get(row.productId)?.daily??row.daily}));}
  return changed;
 };
 for(const campaignId of selected){
  const snapshot=await marketing.products({accountId,campaignId,from:today,to:today});
  for(const row of snapshot.products){
   const productId=matchKaspiGuardProduct(state,identities,row.sku);
   if(!productId)continue;
   const forecast=forecasts.get(productId),key=identityKey({accountId,campaignId,sku:row.sku});
   let hold=holds[key];
   if(hold&&hold.productId!==productId)continue; // never restore an old product into a new link
   const manual=hold&&array(connection.bidChanges).some(change=>change.accountId===accountId&&String(change.campaignId)===campaignId
    &&String(change.sku)===String(row.sku)&&change.at>=hold.startedAt&&change.source!=='stock-guard');
   if(manual&&hold.phase!=='manual'){
    const changed={...hold,phase:'manual',lastError:'',retryAt:0};
    if(await set(key,changed,'manual'))hold=changed;else continue;
   }
   let next=kaspiGuardTransition(hold,forecast,row.bid,now);
   if(next.action==='create'){
    hold={...next.hold,accountId,campaignId,sku:row.sku,productId,available:forecast.available,daily:forecast.daily};
    if(!await set(key,hold,'created'))continue;
    next=kaspiGuardTransition(hold,forecast,row.bid,now);
   }
   if(!hold)continue;
   if(next.action==='prepare-restore'){
    hold={...hold,phase:'restoring'};
    if(!await set(key,hold,'restore-pending'))continue;
    next=kaspiGuardTransition(hold,forecast,row.bid,now);
   }
   if(next.action==='lower'||next.action==='restore'){
    if(writes>=6||hold.retryAt>now)continue;
    writes++;
    let result;
    try{result=await marketing.setBid({accountId,campaignId,sku:row.sku,bid:next.bid,expectedBid:row.bid,stockGuard:true})}
    catch(error){
     const failed={...hold,lastError:String(error.message||'Не подтверждена ставка').slice(0,160),retryAt:Math.max(now+30*60000,Number(error.retryAt)||0)};
     await set(key,failed,'error');
     if(error.status===429)throw error;
     continue;
    }
    if(result.skipped)continue;
    if(next.action==='lower')await set(key,{...hold,phase:'held',lastError:'',retryAt:0},'lowered');
    else await set(key,hold,'release');
   }else if(next.action==='held'||next.action==='manual')await set(key,{...hold,phase:next.action,lastError:'',retryAt:0},next.action);
   else if(next.action==='release')await set(key,hold,'release');
  }
 }
}
