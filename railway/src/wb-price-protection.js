import {combineOrders} from './wb3-order-model.js';
import {zeroStockDays} from './wb-ad-inventory.js';
import express from 'express';
import { pool } from './db.js';
import { config } from './config.js';
import { readWbGuardSource, wbGuardFboStock, wbGuardSources, wbGuardStore } from './wb-store-stock-guard.js';
import { readWb3Inventory } from './wb3-inventory.js';
import { asyncRoute, requireTrustedOrigin, requireWritesEnabled } from './http.js';
import { hydrateWarehouseProducts } from './warehouse-products.js';
import { hydrateWarehouseReservations } from './warehouse-reservations.js';
import { hydrateWarehousePurchases } from './warehouse-purchases.js';
import { warehouseQty } from './fbo-warehouse/core.js';

export const wbPriceProtectionRouter = express.Router();
wbPriceProtectionRouter.use(requireTrustedOrigin);

function cleanText(value) { return String(value ?? '').trim(); }
function number(value) { const n=Number(value); return Number.isFinite(n)?n:0; }
function clampDiscount(value) { return Math.max(0,Math.min(99,Math.round(number(value)))); }
function protectedReturnPrice(currentPrice,lockedPrice){
  const current=number(currentPrice),base=number(lockedPrice);
  if(!(base>0)||!(current>0)||base>=current)return base;
  return Math.max(base,Math.ceil(current/1.9));
}
function marketName(value) {
  const market=cleanText(value);
  if(market!=='WB'&&market!=='WB2'){const error=new Error('Защита цены доступна только для WB');error.status=400;throw error;}
  return market;
}
function parseJson(value,fallback={}){if(value&&typeof value==='object')return value;try{return JSON.parse(String(value||''))}catch{return fallback}}
function parts(product){
  return String(product?.kind||'simple')==='bundle'&&Array.isArray(product?.components)
    ? product.components.map(row=>({productId:cleanText(row?.productId),qty:Math.max(1,Math.floor(number(row?.qty)||1))})).filter(row=>row.productId)
    : [];
}
export function wb3ProtectionStock(snapshot,nmId,now=Date.now()){
  if(!snapshot||!/^[1-9]\d*$/.test(String(nmId))||snapshot.error||snapshot.loading||
    !(snapshot.fetchedAt>0)||now-snapshot.fetchedAt>45*60_000||
    !snapshot.items||Array.isArray(snapshot.items)||typeof snapshot.items!=='object'||
    !Number.isSafeInteger(snapshot.total)||snapshot.total<0)return null;
  const item=snapshot.items[String(nmId)];
  if(!item)return 0; // A completed, unfiltered inventory snapshot covers every WB warehouse.
  return Number.isSafeInteger(item.quantity)&&item.quantity>=0?item.quantity:null;
}
async function warehouseAvailability(client=pool,{includeWarehouse=false}={}){
  let state={};
  state=await hydrateWarehouseReservations(client,state);
  state=await hydrateWarehouseProducts(client,state);
  const products=Array.isArray(state.products)?state.products:[],byId=new Map(products.map(p=>[cleanText(p?.id),p]).filter(([id])=>id));
  const reservations=(Array.isArray(state.reservations)?state.reservations:[]).filter(row=>row?.active===true);
  function unitsInside(productId,targetId,seen=new Set()){
    const id=cleanText(productId);if(!id||seen.has(id))return 0;if(id===targetId)return 1;
    const product=byId.get(id);if(!product)return 0;
    const next=new Set(seen);next.add(id);
    return parts(product).reduce((sum,part)=>sum+part.qty*unitsInside(part.productId,targetId,next),0);
  }
  const reserved=new Map();
  for(const product of products){
    if(parts(product).length)continue;
    const id=cleanText(product?.id);if(!id)continue;
    reserved.set(id,reservations.reduce((sum,row)=>sum+Math.max(0,number(row?.qty))*unitsInside(row?.productId,id),0));
  }
  // The weekly discount guard can replenish its sale stock from arrived lots.
  // Keep ordinary sale availability (including the zero-stock guard) unchanged.
  const warehouse=new Map();
  if(includeWarehouse){
    state=await hydrateWarehousePurchases(client,state);
    for(const lot of state.purchases||[]){
      const id=cleanText(lot.productId);
      if(byId.has(id))warehouse.set(id,(warehouse.get(id)||0)+warehouseQty(lot));
    }
    for(const row of reservations){
      if(row.source!=='FBO')continue;
      const id=cleanText(row.productId);
      warehouse.set(id,(warehouse.get(id)||0)-Math.max(0,number(row.warehouseQty)));
    }
  }
  const cache=new Map();
  function amount(productId,seen=new Set()){
    const id=cleanText(productId);if(!id||!byId.has(id)||seen.has(id))return null;
    if(cache.has(id))return cache.get(id);
    const product=byId.get(id),components=parts(product),next=new Set(seen);next.add(id);
    let value;
    if(components.length){
      const values=components.map(part=>amount(part.productId,next));
      if(values.some(item=>item===null)){cache.set(id,null);return null;}
      value=Math.max(0,Math.floor(Math.min(...components.map((part,index)=>values[index]/part.qty))));
    }else if(product?.stock==null||String(product.stock).trim()===''||!Number.isFinite(Number(product.stock)))value=null;
    else value=Math.max(0,Math.floor(Number(product.stock)-number(reserved.get(id))+number(warehouse.get(id))));
    cache.set(id,value);return value;
  }
  return {byId,amount};
}
async function protectionFbo(market, source, client=pool) {
  if(source==='fbs')return null;
  if(config.storeProfile==='WB3'){
    const fbo=await readWb3Inventory();
    return (nmId,now)=>wb3ProtectionStock(fbo,nmId,now);
  }
  if(!source)return null;
  const row=(await client.query('SELECT payload,fetched_at,last_error FROM wb_stock_snapshots WHERE market=$1',[market])).rows[0];
  const fbo={items:row?.payload?.items,fetchedAt:row?.fetched_at,error:row?.last_error};
  return (nmId,now)=>wbGuardFboStock(fbo,nmId,now);
}

async function priceRows(market,client=pool){
  const result=await client.query('SELECT payload FROM wb_price_snapshots WHERE market=$1',[market]);
  const payload=parseJson(result.rows[0]?.payload,{});
  return Array.isArray(payload.rows)?payload.rows:[];
}
async function protectionRows(market,client=pool){
  const result=await client.query(`SELECT market,nm_id AS "nmId",week_guard AS "weekGuard",week_check AS "weekCheck",manual_price_lock AS "manualPriceLock",
    auto_zero_enabled AS "autoZeroEnabled",auto_zero_stock_source AS "autoZeroStockSource",auto_zero_lock AS "autoZeroLock",promo_block AS "promoBlock",
    locked_price AS "lockedPrice",locked_discount AS "lockedDiscount",own_stock_known AS "ownStockKnown",
    own_available AS "ownAvailable",stock_checked_at AS "stockCheckedAt",updated_at AS "updatedAt"
    FROM wb_price_protection WHERE market=$1 ORDER BY nm_id`,[market]);
  return result.rows.map(row=>({...row,nmId:cleanText(row.nmId),manualPriceLock:Boolean(row.manualPriceLock),
    autoZeroEnabled:Boolean(row.autoZeroEnabled),autoZeroLock:Boolean(row.autoZeroLock),promoBlock:Boolean(row.promoBlock),
    lockedPrice:row.lockedPrice==null?null:Number(row.lockedPrice),lockedDiscount:row.lockedDiscount==null?null:Number(row.lockedDiscount),
    ownStockKnown:Boolean(row.ownStockKnown),ownAvailable:row.ownAvailable==null?null:Number(row.ownAvailable)}));
}
export async function protectionFor(market,nmId,client=pool){
  const result=await client.query(`SELECT manual_price_lock AS "manualPriceLock",auto_zero_enabled AS "autoZeroEnabled",auto_zero_stock_source AS "autoZeroStockSource",
    auto_zero_lock AS "autoZeroLock",promo_block AS "promoBlock",locked_price AS "lockedPrice",
    locked_discount AS "lockedDiscount" FROM wb_price_protection WHERE market=$1 AND nm_id=$2`,[market,nmId]);
  const row=result.rows[0]||{};
  return {manualPriceLock:Boolean(row.manualPriceLock),autoZeroEnabled:Boolean(row.autoZeroEnabled),autoZeroStockSource:row.autoZeroStockSource??null,
    autoZeroLock:Boolean(row.autoZeroLock),promoBlock:Boolean(row.promoBlock),
    lockedPrice:row.lockedPrice==null?null:Number(row.lockedPrice),lockedDiscount:row.lockedDiscount==null?null:Number(row.lockedDiscount),
    priceProtected:Boolean(row.manualPriceLock||row.autoZeroLock)};
}
export async function isWbPriceProtected(market,nmId,client=pool){
  return (await protectionFor(market,nmId,client)).priceProtected;
}
export async function isWbPromoBlocked(market,nmId,client=pool){
  const row=await protectionFor(market,nmId,client);
  return row.promoBlock||row.priceProtected;
}
export function protectionStock(source,fbs,fbo){
  if(source==='fbs')return fbs;
  if(source==='fbo')return fbo;
  if(fbs>0||fbo>0)return (fbs??0)+(fbo??0);
  return fbs===0&&fbo===0?0:null;
}

export async function decorateWbProtectionRows(market,rows){
  const [prefs,inventory,stops,storeSource]=await Promise.all([protectionRows(market),warehouseAvailability(),promoStopRows(market),readWbGuardSource(pool,market,config.storeProfile)]);
  const stopsByNm=new Map(stops.map(stop=>[String(stop.nmId),stop]));
  const byNm=new Map(prefs.map(row=>[row.nmId,row]));
  return (Array.isArray(rows)?rows:[]).map(raw=>{
    const row={...raw},pref=byNm.get(cleanText(row.remoteId))||{};
    const available=cleanText(row.productId)?inventory.amount(row.productId):null;
    row.weekGuard=!!pref.weekGuard;row.weekCheck=pref.weekCheck;
    row.manualPriceLock=Boolean(pref.manualPriceLock);
    row.autoZeroEnabled=Boolean(pref.autoZeroEnabled);
    row.autoZeroLock=Boolean(pref.autoZeroLock);
    row.promoBlocked=Boolean(pref.promoBlock);
    row.promoStop=stopsByNm.get(String(row.remoteId))||null;
    row.priceProtected=Boolean(row.manualPriceLock||row.autoZeroLock);
    row.autoZeroStockSource=storeSource||(config.storeProfile==='WB3'?(pref.autoZeroStockSource||'fbo'):'own');
    row.storeStockSource=storeSource;
    row.autoZeroStockSourceSelectable=config.storeProfile==='WB3'&&!storeSource;
    row.protectionReason=row.manualPriceLock?'Включено вручную':row.autoZeroLock
      ?({fbo:'Нет остатка FBO',fbs:'Нет остатка FBS',both:'Нет остатков FBS и FBO'}[row.autoZeroStockSource]||'Нет на моём складе'):'';
    row.ownStockKnown=available!==null;
    row.ownAvailable=available===null?null:available;
    row.lockedPrice=pref.lockedPrice??null;
    row.lockedDiscount=pref.lockedDiscount??null;
    return row;
  });
}
async function baselineFor(market,nmId,row,client){
  const [scheduleResult,queueResult]=await Promise.all([
    client.query('SELECT base_price AS "basePrice" FROM wb_price_schedules WHERE market=$1 AND nm_id=$2',[market,nmId]),
    client.query(`SELECT desired_price AS "desiredPrice",desired_discount AS "desiredDiscount",source,status
      FROM wb_price_update_queue WHERE market=$1 AND nm_id=$2`,[market,nmId])
  ]);
  const schedule=scheduleResult.rows[0],queue=queueResult.rows[0];
  const manualQueue=cleanText(queue?.source)==='manual'&&['pending','sent','checking'].includes(cleanText(queue?.status));
  const lockedPrice=number(schedule?.basePrice)>0?number(schedule.basePrice)
    :manualQueue&&number(queue?.desiredPrice)>0?number(queue.desiredPrice):number(row?.price);
  const lockedDiscount=manualQueue&&queue?.desiredDiscount!=null?clampDiscount(queue.desiredDiscount):clampDiscount(row?.discount);
  return {lockedPrice:lockedPrice>0?lockedPrice:null,lockedDiscount};
}
async function disableAutomationForLock(market,nmId,client,now){
  await client.query(`DELETE FROM wb_price_update_queue WHERE market=$1 AND nm_id=$2
    AND source IN ('promo','schedule') AND status IN ('pending','held')`,[market,nmId]);
  await client.query(`UPDATE wb_promo_preferences SET enabled=false,protection_override=false,
    status=CASE WHEN status='participating' THEN status ELSE 'off' END,last_error='',updated_at=$3
    WHERE market=$1 AND nm_id=$2`,[market,nmId,now]).catch(()=>{});
  await client.query(`UPDATE wb_price_schedules SET protection_override=false,phase=CASE WHEN base_price IS NOT NULL THEN 'restoring' ELSE 'locked' END,
    last_error='',updated_at=$3 WHERE market=$1 AND nm_id=$2`,[market,nmId,now]).catch(()=>{});
}
async function history(client,market,nmId,action,actor,payload,now=Date.now()){
  await client.query('INSERT INTO wb_control_history(market,nm_id,action,actor,payload,created_at) VALUES($1,$2,$3,$4,$5::jsonb,$6)',
    [market,nmId,action,cleanText(actor)||'owner',JSON.stringify(payload||{}),now]);
}
function actorFrom(req){
  return cleanText(req?.session?.user?.email||req?.session?.user?.name||req?.user?.email||req?.user?.name||'owner');
}
// A discount block is independent of the seller-price/night-price lock.
export async function setWbDiscountBlock(market,nmId,enabled,client=pool,now=Date.now()){
  await client.query(`INSERT INTO wb_price_protection(market,nm_id,promo_block,updated_at)
    VALUES($1,$2,$3,$4) ON CONFLICT(market,nm_id) DO UPDATE SET
    promo_block=excluded.promo_block,
    locked_discount=CASE WHEN excluded.promo_block THEN 0 ELSE wb_price_protection.locked_discount END,
    updated_at=excluded.updated_at`,[market,nmId,Boolean(enabled),now]);
}
export async function syncWbDiscountBlocks(market,now=Date.now(),client=pool){
  const [rows,prefs]=await Promise.all([priceRows(market,client),protectionRows(market,client)]);
  const byNm=new Map(rows.map(row=>[cleanText(row.remoteId),row]));
  let changed=0;
  for(const pref of prefs){
    const autoBlocked=pref.autoZeroEnabled&&pref.autoZeroLock
      &&pref.ownStockKnown&&pref.ownAvailable===0;
    const weeklyLow=pref.weekGuard&&pref.weekCheck?.low===true;
    if(!pref.promoBlock&&!autoBlocked&&!weeklyLow)continue;
    const row=byNm.get(pref.nmId);if(!row)continue;
    const result=await client.query(`SELECT desired_price AS "desiredPrice",desired_discount AS "desiredDiscount",source,status
      FROM wb_price_update_queue WHERE market=$1 AND nm_id=$2`,[market,pref.nmId]);
    const queue=result.rows[0];
    // Never lose uploadID or blindly retry an item WB already rejected at zero.
    if(queue&&(['sent','checking'].includes(queue.status)||queue.desiredDiscount===0))continue;
    if(!queue&&clampDiscount(row.discount)===0)continue;
    if(queue&&queue.desiredDiscount==null&&clampDiscount(row.discount)===0)continue;
    await client.query(`INSERT INTO wb_price_update_queue
      (market,nm_id,desired_price,desired_discount,status,queued_at,sent_at,upload_id,last_error,updated_at,source,promotion_id)
      VALUES($1,$2,NULL,0,'pending',$3,0,0,'',$3,'protection',0)
      ON CONFLICT(market,nm_id) DO UPDATE SET desired_discount=0,status='pending',
        queued_at=excluded.queued_at,sent_at=0,upload_id=0,last_error='',updated_at=excluded.updated_at
      WHERE wb_price_update_queue.status NOT IN ('sent','checking')
        AND wb_price_update_queue.desired_discount IS DISTINCT FROM 0`,[market,pref.nmId,now]);
    changed++;
  }
  return {changed};
}
async function applyProtection(market,ids,input,actor,transaction=null){
  const client=transaction||await pool.connect(),now=Date.now(),applied=[];
  try{
    if(!transaction){
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))',['millioner:wb-prices:'+market]);
    }
    const rows=await priceRows(market,client),byNm=new Map(rows.map(row=>[Number(row?.remoteId),row]));
    for(const nmId of ids){
      const row=byNm.get(nmId);if(!row)continue;
      if(typeof input.weekGuard==='boolean'){
        await client.query('INSERT INTO wb_price_protection(market,nm_id,week_guard,updated_at) VALUES($1,$2,$3,$4) ON CONFLICT(market,nm_id) DO UPDATE SET week_guard=excluded.week_guard,auto_zero_enabled=false,auto_zero_lock=false,week_check=CASE WHEN excluded.week_guard THEN wb_price_protection.week_check END,updated_at=excluded.updated_at',[market,nmId,input.weekGuard,now]);
        if(!input.weekGuard)await releaseWeekDiscount(client,market,nmId);
        await history(client,market,nmId,'week-stock-setting',actor,{enabled:input.weekGuard},now);
        applied.push(String(nmId));continue;
      }
      const current=await protectionFor(market,nmId,client);
      const nextManual=input.manualPriceLock===undefined?current.manualPriceLock:Boolean(input.manualPriceLock);
      const nextAutoEnabled=input.autoZeroEnabled===undefined?current.autoZeroEnabled:Boolean(input.autoZeroEnabled);
      const nextPromoBlock=input.promoBlock===undefined?current.promoBlock:Boolean(input.promoBlock);
      const needsBaseline=(!current.priceProtected&&nextManual)||(input.autoZeroEnabled===true&&current.autoZeroLock);
      const baseline=needsBaseline?await baselineFor(market,nmId,row,client):{lockedPrice:current.lockedPrice,lockedDiscount:current.lockedDiscount};
      const nextSource=input.autoZeroStockSource??current.autoZeroStockSource;
      const sourceChanged=nextSource!==current.autoZeroStockSource;
      const nextAutoLock=nextAutoEnabled&&!sourceChanged&&current.autoZeroLock;
      if(sourceChanged&&!nextManual&&!nextPromoBlock){
        await client.query(`DELETE FROM wb_price_update_queue WHERE market=$1 AND nm_id=$2
          AND source='protection' AND status IN ('pending','held') AND desired_discount=0`,[market,nmId]);
      }
      await client.query(`INSERT INTO wb_price_protection
        (market,nm_id,manual_price_lock,auto_zero_enabled,auto_zero_lock,promo_block,locked_price,locked_discount,updated_at,auto_zero_stock_source)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
        ON CONFLICT(market,nm_id) DO UPDATE SET manual_price_lock=excluded.manual_price_lock,
          auto_zero_enabled=excluded.auto_zero_enabled,auto_zero_lock=excluded.auto_zero_lock,promo_block=excluded.promo_block,
          auto_zero_stock_source=excluded.auto_zero_stock_source,
          locked_price=COALESCE(excluded.locked_price,wb_price_protection.locked_price),
          locked_discount=COALESCE(excluded.locked_discount,wb_price_protection.locked_discount),updated_at=excluded.updated_at`,
        [market,nmId,nextManual,nextAutoEnabled,nextAutoLock,nextPromoBlock,baseline.lockedPrice,nextPromoBlock?0:baseline.lockedDiscount,now,nextSource]);
      if(nextManual||nextAutoLock)await disableAutomationForLock(market,nmId,client,now);
      if(nextPromoBlock){
        await client.query(`DELETE FROM wb_price_update_queue WHERE market=$1 AND nm_id=$2 AND source='promo' AND status IN ('pending','held')`,[market,nmId]);
        await client.query(`UPDATE wb_promo_preferences SET enabled=false,
          status=CASE WHEN status='participating' THEN status ELSE 'off' END,updated_at=$3 WHERE market=$1 AND nm_id=$2`,
          [market,nmId,now]).catch(()=>{});
      }
      await history(client,market,nmId,'price-protection',actor,{manualPriceLock:nextManual,autoZeroEnabled:nextAutoEnabled,autoZeroStockSource:nextSource,promoBlock:nextPromoBlock},now);
      applied.push(String(nmId));
    }
    if(!applied.length){const error=new Error('Выбранные товары не найдены в последнем снимке цен WB');error.status=409;throw error;}
    if(!transaction){await syncWbDiscountBlocks(market,now,client);await client.query('COMMIT');}
  }catch(error){if(!transaction)await client.query('ROLLBACK').catch(()=>{});throw error}finally{if(!transaction)client.release()}
  return {applied,rows:transaction?undefined:await protectionRows(market)};
}
export async function syncWbPriceProtection(market,now=Date.now()){
  const [rows,prefs,inventory,storeSource]=await Promise.all([
    priceRows(market),protectionRows(market),warehouseAvailability(),readWbGuardSource(pool,market,config.storeProfile),
  ]);
  if(!rows.length||!prefs.length)return {changed:0};
  const fboAmount=await protectionFbo(market,storeSource);
  const [nightRows,promoRows]=await Promise.all([
    pool.query(`SELECT nm_id AS "nmId",protection_override AS "protectionOverride",base_price AS "basePrice" FROM wb_price_schedules WHERE market=$1`,[market]),
    pool.query(`SELECT nm_id AS "nmId",enabled,protection_override AS "protectionOverride" FROM wb_promo_preferences WHERE market=$1`,[market])
  ]);
  const nights=new Map(nightRows.rows.map(row=>[cleanText(row.nmId),row])),promos=new Map(promoRows.rows.map(row=>[cleanText(row.nmId),row]));
  const byNm=new Map(rows.map(row=>[cleanText(row?.remoteId),row]));
  let changed=0;
  for(const pref of prefs){
    const row=byNm.get(pref.nmId);
    if(!row)continue;
    const source=storeSource||(config.storeProfile==='WB3'?(pref.autoZeroStockSource||'fbo'):'fbs');
    const fbs=source!=='fbo'&&cleanText(row.productId)?inventory.amount(row.productId):null;
    const fbo=source!=='fbs'&&fboAmount?fboAmount(row.remoteId,now):null;
    const available=protectionStock(source,fbs,fbo);
    const known=available!==null;
    let autoLock=pref.autoZeroLock;
    let lockedPrice=pref.lockedPrice,lockedDiscount=pref.promoBlock?0:pref.lockedDiscount;
    if(pref.autoZeroEnabled&&known&&available===0&&!autoLock){
      const client=await pool.connect();
      try{
        await client.query('BEGIN');
        const baseline=pref.manualPriceLock
          ? {lockedPrice:pref.lockedPrice,lockedDiscount:pref.lockedDiscount}
          : await baselineFor(market,Number(pref.nmId),row,client);
        lockedPrice=baseline.lockedPrice;lockedDiscount=pref.promoBlock?0:baseline.lockedDiscount;autoLock=true;
        await client.query(`UPDATE wb_price_protection SET auto_zero_lock=true,locked_price=$3,locked_discount=$4,
          own_stock_known=true,own_available=0,stock_checked_at=$5,updated_at=$5 WHERE market=$1 AND nm_id=$2`,
          [market,pref.nmId,lockedPrice,lockedDiscount,now]);
        await disableAutomationForLock(market,pref.nmId,client,now);
        await history(client,market,Number(pref.nmId),'auto-zero-lock','system',{ownAvailable:0},now);
        await client.query('COMMIT');changed++;
      }catch(error){await client.query('ROLLBACK').catch(()=>{});throw error}finally{client.release()}
    }else if(autoLock&&(!pref.autoZeroEnabled||(known&&available>0))){
      await pool.query(`UPDATE wb_price_protection SET auto_zero_lock=false,own_stock_known=$3,own_available=$4,
        stock_checked_at=$5,updated_at=$5 WHERE market=$1 AND nm_id=$2`,
        [market,pref.nmId,known,known?available:null,now]);
      autoLock=false;changed++;
      await pool.query(`INSERT INTO wb_control_history(market,nm_id,action,actor,payload,created_at)
        VALUES($1,$2,'auto-zero-unlock','system',$3::jsonb,$4)`,[market,pref.nmId,JSON.stringify({ownAvailable:known?available:null}),now]).catch(()=>{});
    }else{
      await pool.query(`UPDATE wb_price_protection SET own_stock_known=$3,own_available=$4,stock_checked_at=$5
        WHERE market=$1 AND nm_id=$2`,[market,pref.nmId,known,known?available:null,now]).catch(()=>{});
    }
    if(pref.autoZeroLock&&(!known||available>0)&&!pref.manualPriceLock&&!pref.promoBlock){
      await pool.query(`DELETE FROM wb_price_update_queue WHERE market=$1 AND nm_id=$2
        AND source='protection' AND status IN ('pending','held') AND desired_discount=0`,[market,pref.nmId]);
    }
    const effectiveAutoLock=autoLock&&known&&available===0;
    const protectedNow=pref.manualPriceLock||effectiveAutoLock;
    if(!protectedNow)continue;
    const night=nights.get(pref.nmId);
    // Only the explicitly approved night/return owns the temporary price. Once
    // its original baseline is restored, ordinary protection resumes unchanged.
    if(night?.protectionOverride===true&&number(night.basePrice)>0)continue;
    const promo=promos.get(pref.nmId),promoOverride=!effectiveAutoLock&&promo?.enabled===true&&promo?.protectionOverride===true;
    if(effectiveAutoLock)lockedDiscount=0;
    else if(promoOverride)lockedDiscount=null;
    const queueResult=await pool.query(`SELECT desired_price AS "desiredPrice",desired_discount AS "desiredDiscount",source,status
      FROM wb_price_update_queue WHERE market=$1 AND nm_id=$2`,[market,pref.nmId]);
    const queue=queueResult.rows[0];
    if(queue&&['promo','schedule'].includes(cleanText(queue.source))&&!(promoOverride&&queue.source==='promo')&&['pending','held'].includes(cleanText(queue.status))){
      await pool.query('DELETE FROM wb_price_update_queue WHERE market=$1 AND nm_id=$2',[market,pref.nmId]);changed++;
    }
    if(queue&&(['sent','checking'].includes(cleanText(queue.status))||['manual','protection'].includes(cleanText(queue.source))))continue;
    const confirmedPrice=number(row.price);
    const protectedPrice=lockedPrice!=null?protectedReturnPrice(confirmedPrice,lockedPrice):null;
    const desiredPrice=protectedPrice!=null&&row.canEditPrice!==false&&Math.abs(confirmedPrice-number(lockedPrice))>0.000001?protectedPrice:null;
    const desiredDiscount=lockedDiscount!=null&&clampDiscount(row.discount)!==clampDiscount(lockedDiscount)?clampDiscount(lockedDiscount):null;
    if(desiredPrice===null&&desiredDiscount===null)continue;
    await pool.query(`INSERT INTO wb_price_update_queue
      (market,nm_id,desired_price,desired_discount,status,queued_at,sent_at,upload_id,last_error,updated_at,source,promotion_id)
      VALUES($1,$2,$3,$4,'pending',$5,0,0,'',$5,'protection',0)
      ON CONFLICT(market,nm_id) DO UPDATE SET desired_price=excluded.desired_price,desired_discount=excluded.desired_discount,
        status='pending',queued_at=excluded.queued_at,sent_at=0,upload_id=0,last_error='',updated_at=excluded.updated_at,
        source='protection',promotion_id=0
      WHERE wb_price_update_queue.source IN ('promo','schedule','protection')`,
      [market,pref.nmId,desiredPrice,desiredDiscount,now]);
    changed++;
  }
  return {changed};
}
export async function updateProtectionBaseline(market,nmId,{price,discount},client=pool){
  const pref=await protectionFor(market,nmId,client);if(!pref.priceProtected)return false;
  await client.query(`UPDATE wb_price_protection SET
    locked_price=CASE WHEN $3::double precision IS NULL THEN locked_price ELSE $3 END,
    locked_discount=CASE WHEN $4::integer IS NULL THEN locked_discount ELSE $4 END,updated_at=$5
    WHERE market=$1 AND nm_id=$2`,[market,nmId,price==null?null:Number(price),discount==null?null:clampDiscount(discount),Date.now()]);
  return true;
}
function guardMarket(value) {
  const market=marketName(value);
  const store=wbGuardStore(market,config.storeProfile);
  if(!store){const error=new Error('Магазин недоступен на этом складе');error.status=400;throw error;}
  return {market,store};
}
wbPriceProtectionRouter.get('/market-prices/stock-guard',asyncRoute(async(req,res)=>{
  const {market,store}=guardMarket(req.query?.market);
  const source=await readWbGuardSource(pool,market,config.storeProfile);
  res.json({ok:true,store,source,defaultSource:store==='WB3'?'both':'fbs'});
}));
wbPriceProtectionRouter.post('/market-prices/stock-guard',requireWritesEnabled,asyncRoute(async(req,res)=>{
  const {market,store}=guardMarket(req.body?.market);
  const source=req.body?.source;
  if(req.body?.confirm!==true||!wbGuardSources.has(source))return res.status(400).json({ok:false,error:'Отметьте хотя бы один источник остатков'});
  const client=await pool.connect(),now=Date.now();
  try{
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))',['millioner:wb-prices:'+market]);
    const current=await readWbGuardSource(client,market,config.storeProfile);
    if(current!==source){
      await client.query(`INSERT INTO wb_store_stock_guard(store_id,source,updated_at) VALUES($1,$2,$3)
        ON CONFLICT(store_id) DO UPDATE SET source=excluded.source,updated_at=excluded.updated_at`,[store,source,now]);
      // A discount prepared with the previous source must be rechecked before upload.
      // Never interfere with manual blocks, submitted uploads or other shops.
      await client.query(`DELETE FROM wb_price_update_queue q USING wb_price_protection p
        WHERE q.market=$1 AND q.market=p.market AND q.nm_id=p.nm_id AND p.auto_zero_lock
        AND NOT p.manual_price_lock AND NOT p.promo_block AND q.source='protection'
        AND q.status IN ('pending','held')`,[market]);
      await client.query(`UPDATE wb_price_protection SET own_stock_known=false,own_available=NULL
        WHERE market=$1 AND auto_zero_enabled=true`,[market]);
    }
    await client.query('COMMIT');
  }catch(error){await client.query('ROLLBACK').catch(()=>{});throw error;}finally{client.release();}
  res.json({ok:true,store,source});
}));
wbPriceProtectionRouter.post('/market-prices/protection',requireWritesEnabled,asyncRoute(async(req,res)=>{
  if(req.body?.confirm!==true)return res.status(400).json({ok:false,error:'Подтвердите изменение защиты'});
  const market=marketName(req.body?.market);
  const raw=Array.isArray(req.body?.remoteIds)?req.body.remoteIds:[req.body?.remoteId];
  const ids=[...new Set(raw.map(Number).filter(value=>Number.isInteger(value)&&value>0))].slice(0,1000);
  if(!ids.length)return res.status(400).json({ok:false,error:'Не выбраны товары WB'});
  if(req.body?.autoZeroStockSource!==undefined&&(config.storeProfile!=='WB3'||!['fbs','fbo','both'].includes(req.body.autoZeroStockSource)))
    return res.status(400).json({ok:false,error:'Выберите FBS, FBO или оба остатка для WB3'});
  if(typeof req.body?.weekGuard!=='boolean'&&req.body?.manualPriceLock===undefined&&req.body?.autoZeroEnabled===undefined&&req.body?.promoBlock===undefined&&req.body?.autoZeroStockSource===undefined)
    return res.status(400).json({ok:false,error:'Не выбрано изменение защиты'});
  // Older installed clients may still send the former stock switch.
  const input={...req.body};
  if(typeof input.autoZeroEnabled==='boolean'&&input.weekGuard===undefined)input.weekGuard=input.autoZeroEnabled;
  const result=await applyProtection(market,ids,input,actorFrom(req));
  return res.json({ok:true,market,remoteIds:result.applied,count:result.applied.length,protection:result.rows,
    limitation:'Блок поддерживает скидку продавца 0% через регулярные проверки WB. Скидки самой площадки отдельно.'});
}));

function promoStopError(message,status=400){return Object.assign(new Error(message),{status})}
export function promoStopSpec(input,basePrice){
  const base=Number(basePrice),value=Number(input?.value),mode=input?.mode;
  if(!['price','percent'].includes(mode)||!Number.isFinite(base)||base<=0||!Number.isFinite(value)||(mode==='percent'?value<0:value<=0))
    throw promoStopError('Укажите минимальную цену больше 0 или скидку от 0 до 100%.');
  if(mode==='percent'&&value>=100)throw promoStopError('Максимальная скидка должна быть меньше 100%.');
  const minPrice=mode==='price'?value:base*(1-value/100);
  if(minPrice>base)throw promoStopError('Минимальная цена не может быть выше исходной цены.');
  return {mode,value,basePrice:base,minPrice};
}
// Use the confirmed seller price reported by WB (not its buyer/Club price).
// Older snapshots may only contain the seller's price and discount.
export function wbPromoStopObservedPrice(row){
  const price=Number(row?.price),discount=Number(row?.discount),actual=Number(row?.finalPrice);
  if(!Number.isFinite(price)||price<=0)return null;
  if(Number.isFinite(actual)&&actual>0&&actual<=price+0.000001)return actual;
  if(!Number.isFinite(discount)||discount<0||discount>=100)return null;
  return price*(1-discount/100);
}
export function promoStopCrossed(stop,row){
  const actual=wbPromoStopObservedPrice(row);
  return actual!==null&&actual<Number(stop.minPrice)-0.000001;
}
export async function promoStopRows(market,client=pool){
  return (await client.query(`SELECT nm_id AS "nmId",enabled,mode,value,base_price AS "basePrice",
    min_price AS "minPrice",triggered_at AS "triggeredAt",restoring FROM wb_promo_stops WHERE market=$1`,[market])).rows;
}
export async function saveWbPromoStop(market,nmId,input,actor='owner',db=pool){
  return saveWbPromoStops(market,[nmId],input,actor,db);
}
export async function saveWbPromoStops(market,nmIds,input,actor='owner',db=pool,transaction=null,{allowRestoring=false}={}){
  market=marketName(market);
  if(!Array.isArray(nmIds)||!nmIds.length||nmIds.length>1000||nmIds.some(id=>!Number.isSafeInteger(Number(id))||Number(id)<=0))throw promoStopError('Выберите от 1 до 1000 товаров WB.');
  nmIds=[...new Set(nmIds.map(Number))].sort((a,b)=>a-b);
  const client=transaction||await db.connect(),now=Date.now();
  try{
    if(!transaction){
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))',['millioner:wb-prices:'+market]);
    }
    const snapshot=input.enabled===false?[]:await priceRows(market,client),byNm=new Map(snapshot.map(row=>[Number(row.remoteId),row]));
    for(const nmId of nmIds){
    const old=(await client.query('SELECT enabled,base_price,restoring FROM wb_promo_stops WHERE market=$1 AND nm_id=$2 FOR UPDATE',[market,nmId])).rows[0];
    if(old?.restoring){
      if(!allowRestoring)throw promoStopError('Сначала дождитесь возврата исходной цены.',409);
      // A compact settings edit is independent of an already-triggered return.
      // Preserve the original base, trigger, queue and upload ID until WB confirms it.
      if(input.enabled===false){
        await client.query('UPDATE wb_promo_stops SET enabled=false,updated_at=$3 WHERE market=$1 AND nm_id=$2',[market,nmId,now]);
      }else{
        const pref=await protectionFor(market,nmId,client);
        if(pref.promoBlock)throw promoStopError('Сначала выключите «Не участвовать в акциях».',409);
        const spec=promoStopSpec(input,old.base_price);
        await client.query('UPDATE wb_promo_stops SET enabled=true,mode=$3,value=$4,min_price=$5,updated_at=$6 WHERE market=$1 AND nm_id=$2',
          [market,nmId,spec.mode,spec.value,spec.minPrice,now]);
      }
      await history(client,market,nmId,'promo-stop',actor,{enabled:input.enabled!==false,mode:input.mode,value:input.value,restoring:true},now);
      continue;
    }
    if(input.enabled===false){
      await client.query('UPDATE wb_promo_stops SET enabled=false,updated_at=$3 WHERE market=$1 AND nm_id=$2',[market,nmId,now]);
    }else{
      const row=byNm.get(nmId);
      if(!row)throw promoStopError('Сначала загрузите цены магазина.',409);
      if(row.canEditPrice===false)throw promoStopError('Разные цены по размерам: общий стоп нельзя установить.',409);
      const pref=await protectionFor(market,nmId,client);
      if(pref.promoBlock)throw promoStopError('Сначала выключите «Не участвовать в акциях».',409);
      const queue=(await client.query('SELECT status FROM wb_price_update_queue WHERE market=$1 AND nm_id=$2',[market,nmId])).rows[0];
      if(queue&&['pending','sent','checking'].includes(queue.status))throw promoStopError('Дождитесь применения текущего изменения цены.',409);
      const spec=promoStopSpec(input,old?.enabled?old.base_price:row.price);
      await client.query(`INSERT INTO wb_promo_stops(market,nm_id,enabled,mode,value,base_price,min_price,triggered_at,restoring,updated_at)
        VALUES($1,$2,true,$3,$4,$5,$6,0,false,$7) ON CONFLICT(market,nm_id) DO UPDATE SET
        enabled=true,mode=excluded.mode,value=excluded.value,base_price=excluded.base_price,min_price=excluded.min_price,
        triggered_at=0,restoring=false,updated_at=excluded.updated_at`,[market,nmId,spec.mode,spec.value,spec.basePrice,spec.minPrice,now]);
    }
    await history(client,market,nmId,'promo-stop',actor,{enabled:input.enabled!==false,mode:input.mode,value:input.value},now);
    }
    if(!transaction)await client.query('COMMIT');
  }catch(error){if(!transaction)await client.query('ROLLBACK').catch(()=>{});throw error}finally{if(!transaction)client.release()}
  return {ok:true,count:nmIds.length};
}
// Called under the existing per-market price worker lock. No extra WB request:
// snapshot observation, trigger latch and price queue share one DB transaction.
export async function syncWbPromoStops(market,now=Date.now(),db=pool){
  const client=await db.connect();let changed=0;
  try{
    await client.query('BEGIN');
    const rows=await priceRows(market,client),byNm=new Map(rows.map(r=>[String(r.remoteId),r]));
    const stops=(await client.query(`SELECT nm_id AS "nmId",enabled,base_price AS "basePrice",min_price AS "minPrice",
      triggered_at AS "triggeredAt",restoring FROM wb_promo_stops WHERE market=$1 AND (enabled OR restoring) FOR UPDATE`,[market])).rows;
    for(const stop of stops){
      const row=byNm.get(String(stop.nmId));if(!row)continue;
      let restoring=stop.restoring;
      if(!restoring){
        const pref=await protectionFor(market,stop.nmId,client);
        if(pref.promoBlock||!promoStopCrossed(stop,row))continue;
        await client.query('UPDATE wb_promo_stops SET restoring=true,triggered_at=$3,updated_at=$3 WHERE market=$1 AND nm_id=$2',[market,stop.nmId,now]);
        await client.query(`DELETE FROM wb_price_update_queue WHERE market=$1 AND nm_id=$2
          AND source IN ('promo','schedule') AND status IN ('pending','held')`,[market,stop.nmId]);
        // Drop the rejected participation, not the seller's opt-in to future promotions.
        await client.query(`UPDATE wb_promo_preferences SET status=CASE WHEN enabled THEN 'idle' ELSE 'off' END,
          promotion_id=0,promotion_name='',plan_price=NULL,plan_discount=NULL,last_error='',updated_at=$3
          WHERE market=$1 AND nm_id=$2`,[market,stop.nmId,now]);
        await client.query("UPDATE wb_price_schedules SET enabled=false,base_price=NULL,window_key='',phase='off' WHERE market=$1 AND nm_id=$2",[market,stop.nmId]);
        // Protected return must agree with a pre-existing manual/zero-stock lock.
        await client.query('UPDATE wb_price_protection SET locked_price=$3,locked_discount=0 WHERE market=$1 AND nm_id=$2',[market,stop.nmId,stop.basePrice]);
        await history(client,market,stop.nmId,'promo-stop-trigger','system',{basePrice:stop.basePrice,minPrice:stop.minPrice,observedPrice:row.price,observedDiscount:row.discount,observedSellerPrice:wbPromoStopObservedPrice(row)},now);
        restoring=true;changed++;
      }
      const queue=(await client.query(`SELECT desired_price AS "desiredPrice",desired_discount AS "desiredDiscount",status,source
        FROM wb_price_update_queue WHERE market=$1 AND nm_id=$2 FOR UPDATE`,[market,stop.nmId])).rows[0];
      // Preserve the WB upload ID, and preserve rejections instead of retrying blindly.
      if(queue&&(['sent','checking'].includes(queue.status)||queue.status==='error'))continue;
      if(Math.abs(Number(row.price)-Number(stop.basePrice))<0.000001&&Number(row.discount)===0&&Math.abs(wbPromoStopObservedPrice(row)-Number(stop.basePrice))<0.000001&&!queue){
        await client.query('UPDATE wb_promo_stops SET restoring=false,updated_at=$3 WHERE market=$1 AND nm_id=$2',[market,stop.nmId,now]);changed++;continue;
      }
      if(row.canEditPrice===false)continue;
      const target=protectedReturnPrice(row.price,stop.basePrice);
      if(queue?.status==='pending'&&Number(queue.desiredPrice)===target&&Number(queue.desiredDiscount)===0)continue;
      await client.query(`INSERT INTO wb_price_update_queue
        (market,nm_id,desired_price,desired_discount,status,queued_at,sent_at,upload_id,last_error,updated_at,source,promotion_id)
        VALUES($1,$2,$3,0,'pending',$4,0,0,'',$4,'protection',0)
        ON CONFLICT(market,nm_id) DO UPDATE SET desired_price=excluded.desired_price,desired_discount=0,
        status='pending',queued_at=excluded.queued_at,sent_at=0,upload_id=0,last_error='',updated_at=excluded.updated_at,
        source='protection',promotion_id=0 WHERE wb_price_update_queue.status NOT IN ('sent','checking','error')`,[market,stop.nmId,target,now]);changed++;
    }
    await client.query('COMMIT');
  }catch(error){await client.query('ROLLBACK').catch(()=>{});throw error}finally{client.release()}
  return {changed};
}
wbPriceProtectionRouter.post('/market-prices/promo-stop',requireWritesEnabled,asyncRoute(async(req,res)=>{
  if(req.body?.confirm!==true)return res.status(400).json({ok:false,error:'Подтвердите установку стопа.'});
  const market=marketName(req.body.market),nmId=Number(req.body.remoteId);
  if(!Number.isSafeInteger(nmId)||nmId<=0)throw promoStopError('Не выбран товар WB.');
  return res.json(await saveWbPromoStop(market,nmId,req.body,actorFrom(req)));
}));

wbPriceProtectionRouter.post('/market-prices/promo-stop/bulk',requireWritesEnabled,asyncRoute(async(req,res)=>{
  if(req.body?.confirm!==true)return res.status(400).json({ok:false,error:'Подтвердите установку стопов.'});
  return res.json(await saveWbPromoStops(req.body.market,req.body.remoteIds,req.body,actorFrom(req)));
}));

// One compact mass editor, atomic and limited to explicitly edited fields.
export async function saveWbCompactProtection(market,remoteIds,input,actor='owner',db=pool){
  market=marketName(market);
  if(!Array.isArray(remoteIds)||!remoteIds.length||remoteIds.length>1000||remoteIds.some(id=>!(typeof id==='number'||typeof id==='string'&&/^\d+$/.test(id))||!Number.isSafeInteger(Number(id))||Number(id)<=0))
    throw promoStopError('Выберите от 1 до 1000 товаров WB.');
  const ids=[...new Set(remoteIds.map(Number))].sort((a,b)=>a-b);
  const stop=Object.hasOwn(input,'stopPercent'),week=Object.hasOwn(input,'weekGuard'),promo=Object.hasOwn(input,'promoBlock'),manual=Object.hasOwn(input,'manualPriceLock');
  if((!stop&&!week&&!promo&&!manual)||(manual&&input.manualPriceLock!==false)||(week&&typeof input.weekGuard!=='boolean')||(promo&&typeof input.promoBlock!=='boolean'))
    throw promoStopError('Выберите изменение защиты.');
  if(stop&&input.stopPercent!==null&&(typeof input.stopPercent!=='number'||!Number.isFinite(input.stopPercent)||input.stopPercent<0||input.stopPercent>=100||Math.abs(input.stopPercent*100-Math.round(input.stopPercent*100))>1e-5))
    throw promoStopError('Стоп: от 0 до 99,99%.');
  if(stop&&input.stopPercent!==null&&input.promoBlock===true)throw promoStopError('Для настройки стопа выключите «Без акций».');
  const client=await db.connect();
  try{
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))',['millioner:wb-prices:'+market]);
    const present=new Set((await priceRows(market,client)).filter(row=>!row.error).map(row=>Number(row.remoteId)));
    if(ids.some(id=>!present.has(id)))throw promoStopError('Не все товары есть в последнем снимке WB. Обновите цены.',409);
    // An explicit removal of the block may allow changing the stop in the same save.
    if(manual||promo&&input.promoBlock===false)await applyProtection(market,ids,{...(manual?{manualPriceLock:false}:{}),...(promo&&input.promoBlock===false?{promoBlock:false}:{})},actor,client);
    if(stop)await saveWbPromoStops(market,ids,input.stopPercent===null?{enabled:false}:{enabled:true,mode:'percent',value:input.stopPercent},actor,db,client,{allowRestoring:true});
    if(week)await applyProtection(market,ids,{weekGuard:input.weekGuard},actor,client);
    if(promo&&input.promoBlock===true)await applyProtection(market,ids,{promoBlock:true},actor,client);
    if(week||promo||manual)await syncWbDiscountBlocks(market,Date.now(),client);
    await client.query('COMMIT');
    return {ok:true,count:ids.length};
  }catch(error){await client.query('ROLLBACK').catch(()=>{});throw error}finally{client.release()}
}
wbPriceProtectionRouter.post('/market-prices/protection/compact-bulk',requireWritesEnabled,asyncRoute(async(req,res)=>{
  if(req.body?.confirm!==true)return res.status(400).json({ok:false,error:'Подтвердите изменение защиты.'});
  return res.json(await saveWbCompactProtection(req.body.market,req.body.remoteIds,req.body,actorFrom(req)));
}));

export function weekCoverage(own,fbo,orders,days=7){
  if(![own,fbo,orders].every(n=>Number.isSafeInteger(n)&&n>=0))return null;
  const stock=own+fbo;
  return {own,fbo,stock,orders,days,low:stock===0||stock*days<7*orders};
}
export function weekDemand(native,archive,orderDays=null){
  const totals=new Map();
  for(const row of combineOrders(native,archive)){
    if(/cancel|return|declin|defect|отмен|возврат|отказ/i.test([row.status,row.state,row.orderStatus].join(' ')))continue;
    const id=cleanText(row.nmId),qty=Number(row.qty);
    if(id&&Number.isSafeInteger(qty)&&qty>0){totals.set(id,(totals.get(id)||0)+qty);if(orderDays&&Number(row.creationDate)>0){if(!orderDays.has(id))orderDays.set(id,new Map());const day=Math.floor((Number(row.creationDate)+5*3600000)/86400000)*86400000-5*3600000,byDay=orderDays.get(id);byDay.set(day,(byDay.get(day)||0)+qty);}}
  }
  return totals;
}
async function releaseWeekDiscount(client,market,id){
  await client.query(`DELETE FROM wb_price_update_queue q USING wb_price_protection p
    WHERE q.market=$1 AND q.nm_id=$2 AND q.market=p.market AND q.nm_id=p.nm_id
      AND NOT p.promo_block AND NOT p.manual_price_lock AND NOT p.auto_zero_lock
      AND q.source='protection' AND q.desired_price IS NULL AND q.desired_discount=0
      AND q.status IN ('pending','held') AND COALESCE(q.upload_id,0)=0`,[market,id]);
}
// Called under the same market lock as the regular discount queue.
export async function syncWeekGuard(market,now,client){
  const prefs=(await client.query('SELECT nm_id AS id,week_check FROM wb_price_protection WHERE market=$1 AND week_guard',[market])).rows;
  if(!prefs.length)return;
  // The forecast horizon remains seven days; the averaging window follows Purchases.
  const settings=parseJson((await client.query('SELECT payload FROM warehouse_state WHERE id=1')).rows[0]?.payload).settings||{};
  const days=Math.max(25,Math.min(180,Number(settings.purchaseCoverDays)||25));
  const today=Math.floor((now+5*3600000)/86400000)*86400000-5*3600000;
  const start=today-(days-1)*86400000,earliest=today-364*86400000;
  const source=await readWbGuardSource(client,market,config.storeProfile);
  const inv=await warehouseAvailability(client,{includeWarehouse:true}),fbo=source==='fbs'?()=>0:await protectionFbo(market,'both',client);
  const rows=new Map((await priceRows(market,client)).map(r=>[String(r.remoteId),r]));
  const variants=new Map();
  for(const [pid,p] of inv.byId){
    if(p.wbVariant?.market!==market||!p.wbVariant.nmId)continue;
    const key=String(p.wbVariant.nmId);
    if(!variants.has(key))variants.set(key,new Set());
    variants.get(key).add(pid);
  }
  // Own-warehouse stock movements cannot establish the history of WB FBO.
  const stockHistory=new Map();
  if(source==='fbs'){
    const wanted=[...new Set(prefs.flatMap(p=>[...(variants.get(String(p.id))||new Set([cleanText(rows.get(String(p.id))?.productId)]))]))].filter(id=>id&&inv.byId.has(id)&&!parts(inv.byId.get(id)).length);
    if(wanted.length){
      const movements=(await client.query(`SELECT m.product_id,m.payload FROM warehouse_movements m
        WHERE m.product_id=ANY($1::text[]) AND m.movement_date>0 AND m.movement_date<=$3
        AND COALESCE(m.payload->>'stockScope',m.payload->'stockBalance'->>'scope','sale')='sale'
        AND (m.movement_date>=$2 OR m.movement_date=(SELECT max(o.movement_date) FROM warehouse_movements o
          WHERE o.product_id=m.product_id AND o.movement_date<$2 AND COALESCE(o.payload->>'stockScope',o.payload->'stockBalance'->>'scope','sale')='sale'))`,[wanted,earliest,now])).rows;
      const byProduct=new Map();
      for(const m of movements){if(!byProduct.has(m.product_id))byProduct.set(m.product_id,[]);byProduct.get(m.product_id).push(m.payload)}
      for(const id of wanted)stockHistory.set(id,zeroStockDays(inv.byId.get(id),byProduct.get(id)||[],earliest,today+86400000,now,true));
    }
  }
  const zeroByArticle=new Map();
  let from=start;
  for(const p of prefs){
    const id=String(p.id),ids=variants.get(id)||new Set([cleanText(rows.get(id)?.productId)]);
    const histories=[...ids].map(pid=>stockHistory.get(pid));
    const zeros=histories.length&&histories.every(Boolean)?new Set([...histories[0]].filter(day=>histories.every(set=>set.has(day)))):new Set();
    zeroByArticle.set(id,zeros);
    let count=0;for(let day=today;day>=earliest&&count<days;day-=86400000){from=Math.min(from,day);if(!zeros.has(day))count++}
  }
  const native=(await client.query('SELECT raw_json AS "rawJson",qty,status,state,creation_date AS "creationDate" FROM marketplace_order_lines WHERE market=$1 AND creation_date>=$2 AND creation_date<$3',[market,from,now])).rows;
  const archive=config.storeProfile==='WB3'?(await client.query('SELECT payload FROM wb3_order_history WHERE creation_date>=$1 AND creation_date<$2',[from,now])).rows.map(r=>r.payload):[];
  const orderDays=new Map();weekDemand(native,archive,orderDays);
  await client.query('BEGIN');
  try{
    for(const p of prefs){
      const id=String(p.id),row=rows.get(id);
      if(!row)continue;
      const ids=variants.get(id)||new Set([cleanText(row.productId)]);
      const amounts=[...ids].map(pid=>inv.amount(pid));
      const own=amounts.includes(null)?null:amounts.reduce((a,b)=>a+b,0);
      let sampleDays=0,orders=0,calendarDays=0;
      const zeros=zeroByArticle.get(id)||new Set(),ordered=orderDays.get(id)||new Map();
      for(let day=today;day>=from&&sampleDays<days;day-=86400000){calendarDays++;const qty=ordered.get(day)||0;if(zeros.has(day)&&!qty)continue;sampleDays++;orders+=qty}
      const check=weekCoverage(own,fbo(id,now),orders,Math.max(1,sampleDays));
      if(check)check.calendarDays=calendarDays;
      if(check ? !p.week_check||!p.week_check.checkedAt||now-p.week_check.checkedAt>=300000||Object.keys(check).some(k=>check[k]!==p.week_check[k]) : p.week_check)
        await client.query('UPDATE wb_price_protection SET week_check=$3::jsonb WHERE market=$1 AND nm_id=$2',[market,id,check?JSON.stringify({...check,checkedAt:now}):null]);
      if(p.week_check?.low&&!check?.low)await releaseWeekDiscount(client,market,id);
      if(check?.low&&!p.week_check?.low)await history(client,market,id,'week-stock-low','system',check,now);
    }
    await client.query('COMMIT');
  }catch(e){await client.query('ROLLBACK');throw e}
}
