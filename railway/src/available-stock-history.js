import {paceMidnight, PACE_DAY as DAY} from './home-order-pace.js';
import {hydrateWarehouseProducts} from './warehouse-products.js';
import {hydrateWarehousePurchases} from './warehouse-purchases.js';
import {hydrateWarehouseReservations} from './warehouse-reservations.js';

export const stockHistoryWindow = now => {
  const to=paceMidnight(now);
  return {from:to-364*DAY,to};
};
export const isMidnightCapture = now => now-paceMidnight(now)<60000;
const num = v => Number(v)||0;
const positive = v => Math.max(0,num(v));
const bundle = p => p?.kind==='bundle'&&Array.isArray(p.components)&&p.components.length>0;
const activePlacement = p => p.stockWarehouseDisabled!==true||(Number(p.stock)!==0&&Number.isFinite(Number(p.stock)))||['kaspi','wb','wb2','wb3','ozon'].some(f=>p[f]||p[f+'Aliases']?.length);
export const validStockScope = key => ['all','main','inferno'].includes(key)||/^loc-[a-z0-9]+$/.test(key);

// Mirrors renderProductSummary/buildProductRenderStats. "Доступно" is free
// sale stock plus unreleased stock at the accounting warehouse, not FBO
// marketplace stock or incoming purchases. Count physical pieces, not bundles.
export function availableStockTotals(state,{inferno=false,unified=true}={}){
  const products=state.products||[], purchases=state.purchases||[], reservations=state.reservations||[];
  const direct=new Map(),reserved=new Map(),atWarehouse=new Map();
  const add=(map,key,qty)=>map.set(String(key),(map.get(String(key))||0)+qty);
  for(const r of reservations)if(r.active===true)add(direct,r.productId,positive(r.qty));
  for(const [key,qty] of direct)reserved.set(key,qty);
  for(const p of products)if(bundle(p))for(const c of p.components)if(c?.productId)add(reserved,c.productId,(direct.get(String(p.id))||0)*Math.max(1,num(c.qty)));
  for(const lot of purchases)if(lot.status==='at_warehouse')add(atWarehouse,lot.productId,Math.max(0,num(lot.qty)-positive(lot.warehouseWrittenOffQty)));
  const totals={all:0,[inferno?'inferno':'main']:0};
  if(!inferno)for(const w of state.settings?.extraProductWarehouses||[])if(w&&/^loc-[a-z0-9]+$/.test(w.key)&&typeof w.name==='string'&&w.name.trim())totals[w.key]=0;
  for(const p of products){
    // Positive stock or any purchase automatically makes a card part of the
    // catalogue; other zero-stock cards cannot affect this aggregate.
    if(bundle(p)||(unified&&!activePlacement(p)))continue;
    const key=String(p.id),qty=Math.max(0,positive(p.stock)-(reserved.get(key)||0))+(atWarehouse.get(key)||0);
    if(!Number.isFinite(qty))throw new Error('invalid stock quantity');
    totals.all+=qty;
    const w=inferno?'inferno':String(p.stockWarehouseKey||'main');
    if(Object.hasOwn(totals,w)&&w!=='all')totals[w]+=qty;
  }
  return totals;
}

export function stockHistoryPoints(rows,scope,now){
  const {from,to}=stockHistoryWindow(now);
  const points=[];
  for(const row of rows){
    const day=Number(row.day),at=Number(row.captured_at);
    const qty=row.totals?.[scope];
    if(!Number.isFinite(day)||!Number.isFinite(at)||day<from||day>to||paceMidnight(day)!==day||at<day||at>=day+60000||!Number.isFinite(qty)||qty<0)continue;
    points.push({day,qty,capturedAt:at,source:row.source});
  }
  return points.sort((a,b)=>a.day-b.day);
}
export function combineStockHistory(parts,now){
  const {from,to}=stockHistoryWindow(now);
  const maps=parts.map(p=>new Map((p?.points||[]).map(x=>[x.day,x])));
  const points=[];
  for(let day=from;day<=to;day+=DAY){
    if(!maps.length||!maps.every(m=>m.has(day)))continue;
    const values=maps.map(m=>m.get(day));
    points.push({day,qty:values.reduce((sum,x)=>sum+x.qty,0),capturedAt:Math.max(...values.map(x=>x.capturedAt)),source:values.some(x=>x.source==='backup')?'backup':'daily'});
  }
  return {ok:true,from,to,points,expectedDays:365,partial:parts.some(p=>!p)};
}

export async function readAvailableStockHistory(db,scope,now=Date.now()){
  if(!validStockScope(scope))throw Object.assign(new Error('Некорректный склад'),{status:400});
  const {from,to}=stockHistoryWindow(now);
  const r=await db.query('SELECT day,captured_at,totals,source FROM available_stock_history WHERE day BETWEEN $1 AND $2 ORDER BY day',[from,to]);
  return {ok:true,from,to,expectedDays:365,points:stockHistoryPoints(r.rows,scope,now)};
}

export async function captureAvailableStock(db,options,now=Date.now()){
  if(!isMidnightCapture(now))return false;
  const day=paceMidnight(now),client=await db.connect();
  try{
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
    // The database transaction timestamp corresponds to the consistent
    // snapshot, not the time a potentially slow collection completes.
    const clock=await client.query('SELECT (EXTRACT(EPOCH FROM transaction_timestamp())*1000)::bigint AS at');
    const at=Number(clock.rows[0].at);
    if(paceMidnight(at)!==day||!isMidnightCapture(at)){await client.query('ROLLBACK');return false;}
    const existing=await client.query('SELECT 1 FROM available_stock_history WHERE day=$1 AND source=\'daily\'',[day]);
    if(existing.rowCount){await client.query('COMMIT');return true;}
    const r=await client.query('SELECT payload FROM warehouse_state WHERE id=1');
    if(!r.rowCount){await client.query('ROLLBACK');return false;}
    const raw=r.rows[0].payload;
    const state=typeof raw==='string'?JSON.parse(raw):raw;
    await hydrateWarehouseProducts(client,state);
    await hydrateWarehousePurchases(client,state);
    await hydrateWarehouseReservations(client,state);
    const totals=availableStockTotals(state,options);
    await client.query(`INSERT INTO available_stock_history(day,captured_at,totals,source) VALUES($1,$2,$3,'daily')
      ON CONFLICT(day) DO UPDATE SET captured_at=excluded.captured_at,totals=excluded.totals,source=excluded.source
      WHERE available_stock_history.source='backup'`,[day,at,JSON.stringify(totals)]);
    await client.query('COMMIT');
    return true;
  }catch(e){await client.query('ROLLBACK').catch(()=>{});throw e;}finally{client.release();}
}

// Only complete, time-stamped historical backups actually recorded during the
// midnight minute can supply past points. Never backdate today's stock.
export async function recoverAvailableStockHistory(db,options,now=Date.now()){
  const {from,to}=stockHistoryWindow(now);
  const r=await db.query(`SELECT b.created_at,b.payload FROM warehouse_backups b
    WHERE b.created_at >= $1 AND b.created_at < $2::bigint+60000
      AND mod(b.created_at+18000000,86400000)<60000
      AND NOT EXISTS (SELECT 1 FROM available_stock_history h WHERE h.day=b.created_at-mod(b.created_at+18000000,86400000))
    ORDER BY b.created_at ASC`,[from,to]);
  let saved=0;
  const days=new Set();
  for(const row of r.rows){
    const at=Number(row.created_at),day=paceMidnight(at);
    if(days.has(day)||!isMidnightCapture(at))continue;
    let state;try{state=typeof row.payload==='string'?JSON.parse(row.payload):row.payload;}catch{continue;}
    if(!state||!['products','purchases','reservations'].every(k=>Array.isArray(state[k])))continue;
    const totals=availableStockTotals(state,options);
    await db.query("INSERT INTO available_stock_history(day,captured_at,totals,source) VALUES($1,$2,$3,'backup') ON CONFLICT(day) DO NOTHING",[day,at,JSON.stringify(totals)]);
    days.add(day);saved++;
  }
  return saved;
}
export function startAvailableStockHistory(db,options){
  let running=false,doneDay=null;
  const tick=async()=>{
    const now=Date.now(),day=paceMidnight(now);
    if(running||doneDay===day||!isMidnightCapture(now))return;
    running=true;
    try{if(await captureAvailableStock(db,options,now)){doneDay=day;console.info('AVAILABLE_STOCK_HISTORY saved',new Date(day).toISOString());}}
    catch(e){console.warn('AVAILABLE_STOCK_HISTORY capture failed',e.message);}
    finally{running=false;}
  };
  void tick();
  setInterval(tick,5000).unref();
  setTimeout(()=>recoverAvailableStockHistory(db,options).then(n=>console.info('AVAILABLE_STOCK_HISTORY recovered',n)).catch(e=>console.warn('AVAILABLE_STOCK_HISTORY recovery failed',e.message)),15000).unref();
}
