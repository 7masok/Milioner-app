import {classify as documentStatus} from './wb-document-review.js';
import { pool, transaction } from './db.js';
import { pruneWarehouseBackups } from './warehouse-backups.js';
import { hydrateWarehouseProducts, persistWarehouseProducts } from './warehouse-products.js';
import { hydrateWarehouseReservations } from './warehouse-reservations.js';
import { legacyCompatibleWarehousePayload } from './warehouse-movements.js';
import { warehousePayloadForStorage } from './warehouse-document.js';
import { linkFingerprint, validateWbLink, applyLinkObservation } from './wb-link-validation.js';
import { config } from './config.js';
import { credentialFor } from './connections.js';
import { normalizeWbCard, normalizeWbText } from './wb-variant-normalize.js';
import { wbCardGroupCard, saveWbCardGroupSnapshot } from './wb-card-groups.js';

const CONTENT_API='https://content-api.wildberries.ru';
const MARKETPLACE_API='https://marketplace-api.wildberries.ru';
const TIMEOUT_MS=25_000;

async function requestJson(url,options,label){
  const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),TIMEOUT_MS);
  try{
    const response=await fetch(url,{...options,signal:controller.signal});
    const text=await response.text();let data={};try{data=text?JSON.parse(text):{}}catch{data={message:text.slice(0,500)}}
    if(!response.ok){
      const hint=response.headers?.get?.('Retry-After')||response.headers?.get?.('X-Ratelimit-Retry');
      const retryDelay=Number.isFinite(Number(hint))?Number(hint)*1000:Date.parse(hint)-Date.now();
      throw Object.assign(new Error(label+' HTTP '+response.status+(data?.message?': '+data.message:'')),
        {status:response.status,retryDelay:Math.max(0,retryDelay||0)+1000});
    }
    return data||{};
  }finally{clearTimeout(timer)}
}
function parse(value){try{const x=JSON.parse(String(value||'{}'));return x&&typeof x==='object'?x:{}}catch{return {}}}
export function wbStockAliases(product,field){
  const raw=product?.[field+'Aliases'];
  return [...new Set([product?.[field],...(Array.isArray(raw)?raw:String(raw||'').split(/[;,\n]/))].map(value=>String(value||'').trim()).filter(Boolean))];
}
function parts(product){return String(product?.kind||'simple')==='bundle'&&Array.isArray(product?.components)?product.components.map(x=>({productId:String(x?.productId||''),qty:Math.max(1,Math.floor(Number(x?.qty)||1))})).filter(x=>x.productId):[]}
function sharedAvailable(state){
  const products=Array.isArray(state?.products)?state.products:[],byId=new Map(products.map(p=>[String(p?.id||''),p]).filter(([id])=>id));
  const reservations=(Array.isArray(state?.reservations)?state.reservations:[]).filter(row=>row?.active===true);
  function unitsInside(productId,targetId,seen=new Set()){
    const id=String(productId||'');if(!id||seen.has(id))return 0;if(id===targetId)return 1;
    const next=new Set(seen);next.add(id);return parts(byId.get(id)).reduce((sum,part)=>sum+part.qty*unitsInside(part.productId,targetId,next),0);
  }
  const reserved=new Map();
  for(const product of products){if(parts(product).length)continue;const id=String(product?.id||'');reserved.set(id,reservations.reduce((sum,row)=>sum+Math.max(0,Number(row?.qty)||0)*unitsInside(row?.productId,id),0))}
  const cache=new Map();
  function amount(productId,seen=new Set()){
    const id=String(productId||'');if(!id||seen.has(id))return 0;if(cache.has(id))return cache.get(id);
    const product=byId.get(id);if(!product)return 0;const next=new Set(seen);next.add(id);const components=parts(product);
    const value=components.length?Math.max(0,Math.floor(Math.min(...components.map(part=>amount(part.productId,next)/part.qty)))):Math.max(0,Math.floor((Number(product?.stock)||0)-(Number(reserved.get(id))||0)));
    cache.set(id,value);return value;
  }
  return {products,amount};
}
async function catalog(token,groupCards=null,observe=null){
  const cards=[];let cursor={};
  for(let page=0;page<20;page++){
    const body={settings:{sort:{ascending:true},cursor:{limit:100,...cursor},filter:{withPhoto:-1}}};
    const data=await requestJson(CONTENT_API+'/content/v2/get/cards/list',{method:'POST',headers:{Accept:'application/json','Content-Type':'application/json',Authorization:token},body:JSON.stringify(body)},'WB Content cards');
    const batch=Array.isArray(data?.cards)?data.cards:[];
    if(observe)for(const card of batch)observe(card);
    if(groupCards)groupCards.push(...batch.map(wbCardGroupCard).filter(card=>card.nmId));
    cards.push(...batch.map(raw=>({...normalizeWbCard(raw),...wbCardGroupCard(raw)})).filter(card=>card.vendorCode&&card.sizes.length));
    if(!Array.isArray(data?.cards))throw new Error('WB catalog response is incomplete');
    if(!batch.length||batch.length<100)return cards;
    const next=data?.cursor||{};if(!next.updatedAt||!next.nmID)throw new Error('WB catalog cursor is incomplete');cursor={updatedAt:next.updatedAt,nmID:next.nmID};
  }
  throw new Error('WB catalog pagination limit reached; links were not changed');
}

export async function validateWbStockLinks(market) {
  const id=market==='WB2'?'WB2':'WB',field=id==='WB2'?'wb2':'wb';
  const token=await credentialFor(id,id==='WB2'?config.wbToken2:config.wbToken);
  if(!token)return;
  const initial=await pool.query('SELECT payload FROM warehouse_state WHERE id=1');
  const audit=new Map();
  const groupCards=[],cards=await catalog(token,groupCards,card=>{
    if(!card?.nmID)return;
    const d=card.documents,status=documentStatus(card);
    if(status!=='unknown'||!d){audit.set(card.nmID,d?status:'noDocumentsField');return}
    const flag=d.excludeDocuments===false?'false':'missing';
    const items=Array.isArray(d.items)?'empty':d.items===null?'null':'missing';
    const issues=Array.isArray(d.issues)&&d.issues.length
      ? [...new Set(d.issues.map(i=>/^[a-z_]{1,48}$/.test(i?.code)?i.code:'other_issue'))].sort().join('+'):'clear';
    const verdict=/^[a-z_]{1,32}$/i.test(d.overallVerdict?.status||'')?d.overallVerdict.status:'other';
    const missing=['brand','title','description','kizMarked','characteristics','sizes','dimensions'].filter(k=>card[k]==null);
    if(card.needKiz&&!card.kizMarked)missing.push('needKiz');
    audit.set(card.nmID,[flag,items,issues,verdict,missing.join('+')||'complete'].join('/'));
  });
  const counts={};
  for(const status of audit.values())counts[status]=(counts[status]||0)+1;
  console.info('WB_DOC_CODES '+JSON.stringify({market:config.storeProfile==='WB3'?'WB3':id==='WB'?'WB1':id,total:audit.size,counts}));
  // Reuse the already permitted Content API crawl for the Prices tab group snapshot.
  if(groupCards.length)await saveWbCardGroupSnapshot(id,groupCards).catch(error=>console.warn('WB card group snapshot failed',id,String(error?.message||error)));
  // An empty successful response is not sufficient evidence to detach a shop.
  if(!cards.length)return;
  const initialState=await hydrateWarehouseProducts(pool, parse(initial.rows[0]?.payload));
  const products=initialState.products||[];
  const observations=products.filter(p=>p[field]&&p.kind!=='variant-group').map(p=>({
    id:String(p.id), fingerprint:linkFingerprint(p,field), result:validateWbLink(p,field,cards)
  }));
  return transaction(async client=>{
    await client.query('SELECT pg_advisory_xact_lock($1)',[730021]);
    const current=await client.query('SELECT payload,revision FROM warehouse_state WHERE id=1 FOR UPDATE');
    if(!current.rowCount)return;
    const state=parse(current.rows[0].payload),now=Date.now();let changed=false,detached=0,backedUp=false;
    await hydrateWarehouseProducts(client, state);
    async function backupBeforeLinkChange(){
      if(backedUp)return;
      await client.query('INSERT INTO warehouse_backups(label,payload,revision,created_at) VALUES($1,$2,$3,$4)',['Before WB article link change '+id, await legacyCompatibleWarehousePayload(client, current.rows[0].payload), current.rows[0].revision, now]);
      await pruneWarehouseBackups(client);
      backedUp=true;
    }
    for(const product of state.products||[]){
      const marker=product[field+'RelinkRequired'];
      if(product[field]||product.kind==='variant-group'||marker?.reason!=='seller-article-not-found')continue;
      const sku=String(marker.oldSku||'').trim();
      if(!sku||cards.filter(card=>card.vendorCode===sku).length!==1)continue;
      if((state.products||[]).some(other=>other!==product&&wbStockAliases(other,field).includes(sku)))continue;
      const result=validateWbLink({...product,[field]:sku},field,cards);
      if(!result?.valid)continue;
      const prior=marker.previousVariant;
      if(prior?.market===id&&(String(prior.nmId)!==String(result.identity.nmId)||Number(prior.chrtId)!==result.identity.chrtId))continue;
      const link=await client.query(`INSERT INTO product_links(product_id,market,sku,created_at,updated_at)
        VALUES($1,$2,$3,$4,$4) ON CONFLICT(market,sku) DO UPDATE SET updated_at=excluded.updated_at
        WHERE product_links.product_id=excluded.product_id RETURNING product_id`,[String(product.id),id,sku,now]);
      if(!link.rowCount)continue;
      product[field]=sku;
      product._syncUpdatedAt=now;
      changed=applyLinkObservation(product,field,result,now)||changed;
    }
    for(const observation of observations){
      const product=(state.products||[]).find(p=>String(p.id)===observation.id);
      if(!product||linkFingerprint(product,field)!==observation.fingerprint)continue;
      // An absent card is inconclusive. Stock publishing separately checks the
      // current catalog and skips any unresolved article.
      if(observation.result?.reason==='seller-article-not-found')continue;
      let result=observation.result;
      if(result.rename){
        const {nextSku,oldVendorCode}=result.rename;
        const otherOwner=(state.products||[]).some(other=>{
          if(other===product||other.kind==='variant-group')return false;
          const i=other[field+'Identity']||(other.wbVariant?.market===id?other.wbVariant:null);
          return wbStockAliases(other,field).includes(nextSku)||
            (other[field]&&String(i?.nmId||'')===String(result.identity.nmId)&&Number(i?.chrtId||0)===result.identity.chrtId);
        });
        // Keep the old relationship only if the new current article is not
        // already held by another product. Never steal an existing link.
        await backupBeforeLinkChange();
        const link=otherOwner?null:await client.query(`INSERT INTO product_links(product_id,market,sku,created_at,updated_at)
          VALUES($1,$2,$3,$4,$4) ON CONFLICT(market,sku) DO UPDATE SET updated_at=excluded.updated_at
          WHERE product_links.product_id=excluded.product_id RETURNING product_id`,[observation.id,id,nextSku,now]);
        if(!link?.rowCount){
          result={valid:false,oldSku:String(product[field]),currentSku:result.identity.vendorCode,
            reason:'seller-article-changed',previousIdentity:{...result.identity,vendorCode:oldVendorCode}};
        }else{
          if(oldVendorCode!==nextSku)await client.query('DELETE FROM product_links WHERE product_id=$1 AND market=$2 AND sku=$3',[observation.id,id,oldVendorCode]);
        }
      }
      if(!result.valid){
        await backupBeforeLinkChange();
        await client.query('DELETE FROM product_links WHERE product_id=$1 AND market=$2',[observation.id,id]);
        detached++;
      }
      changed=applyLinkObservation(product,field,result,now)||changed;
    }
    if(changed){
      await persistWarehouseProducts(client, state.products, now);
      await client.query('UPDATE warehouse_state SET payload=$1,revision=revision+1,updated_at=$2 WHERE id=1',[JSON.stringify(warehousePayloadForStorage(state)),now]);
    }
    return {market:id,detached};
  });
}
async function warehouseId(token,market){
  const rows=await pool.query('SELECT raw_json FROM marketplace_order_lines WHERE market=$1 ORDER BY creation_date DESC LIMIT 500',[market]);
  const recent=new Set();
  for(const row of rows.rows){const value=String(parse(row.raw_json)?.order?.warehouseId||'').trim();if(value)recent.add(value)}
  const data=await requestJson(MARKETPLACE_API+'/api/v3/warehouses',{headers:{Accept:'application/json',Authorization:token}},'WB warehouses');
  const active=(Array.isArray(data)?data:[]).filter(row=>!row?.isDeleting&&row?.id!=null);
  if(recent.size===1&&(!active.length||active.some(row=>String(row.id)===[...recent][0])))return [...recent][0];
  if(active.length===1)return String(active[0].id);
  return '';
}
async function readStocks(token,warehouse,ids,invalid){
  const values=new Map(),all=[...new Set(ids.map(Number).filter(Boolean))];
  for(let i=0;i<all.length;i+=1000){
    const data=await requestJson(MARKETPLACE_API+'/api/v3/stocks/'+encodeURIComponent(warehouse),{method:'POST',headers:{Accept:'application/json','Content-Type':'application/json',Authorization:token},body:JSON.stringify({chrtIds:all.slice(i,i+1000)})},'WB stocks');
    if(invalid&&!Array.isArray(data?.stocks))throw new Error('WB stocks response is incomplete');
    for(const row of Array.isArray(data?.stocks)?data.stocks:[]){
      const id=Number(row?.chrtId||0),amount=row?.amount;
      if(!id)continue;
      if(amount!==null&&amount!==undefined&&Number.isInteger(Number(amount))&&Number(amount)>=0)values.set(id,Number(amount));
      else invalid?.add(id);
    }
  }
  return values;
}
// Observation metadata only. Never import marketplace stock into the ledger.
export async function persistWbStockObservations(market,warehouse,items,actual,pending,at){
  return transaction(async client=>{
    await client.query('SELECT pg_advisory_xact_lock($1)',[730021]);
    const current=await client.query('SELECT payload FROM warehouse_state WHERE id=1 FOR UPDATE');
    if(!current.rowCount)return;
    const state=await hydrateWarehouseProducts(client,parse(current.rows[0].payload));
    const byId=new Map((state.products||[]).map(p=>[String(p.id),p]));let changed=false;
    for(const item of items){
      const product=byId.get(item.productId),variant=product?.wbVariant;
      if(!actual.has(item.chrtId)||!variant||variant.market!==market||Number(variant.chrtId)!==item.chrtId||linkFingerprint(product,market==='WB2'?'wb2':'wb')!==item.fingerprint||Number(variant.stockObservation?.at||0)>at)continue;
      variant.stockObservation={amount:actual.get(item.chrtId),at,warehouseId:String(warehouse),pending:pending.has(item.chrtId)};
      changed=true;
    }
    if(changed){
      await persistWarehouseProducts(client,state.products,Date.now());
      await client.query('UPDATE warehouse_state SET payload=$1,revision=revision+1,updated_at=$2 WHERE id=1',[JSON.stringify(warehousePayloadForStorage(state)),Date.now()]);
    }
  });
}
async function writeStocks(token,warehouse,items){
  for(let i=0;i<items.length;i+=1000)await requestJson(MARKETPLACE_API+'/api/v3/stocks/'+encodeURIComponent(warehouse),{method:'PUT',headers:{Accept:'application/json','Content-Type':'application/json',Authorization:token},body:JSON.stringify({stocks:items.slice(i,i+1000)})},'WB stock update');
}
export function wbStockChanges(items,actual,initialUploads){
  return items.filter(item=>actual.has(item.chrtId)?actual.get(item.chrtId)!==item.amount:
    initialUploads&&item.amount>0&&!initialUploads.has(item.chrtId));
}
export function wbStockPublishReady(product,market){return product?.wbSizeStockPending?.[market]!==true}
export function changedWbMarkets(before,after){
 const old=new Map(before.map(p=>[p.id,p])),markets=new Set();
 let componentsChanged=false;
 for(const p of after){
   const prev=old.get(p.id);
   const changed=Number(prev?.stock||0)!==Number(p.stock||0)||JSON.stringify(parts(prev))!==JSON.stringify(parts(p));
   if(changed)componentsChanged=true;
   for(const [market,field] of [['WB','wb'],['WB2','wb2']]){
     if(p[field]&&p.kind!=='variant-group'&&wbStockPublishReady(p,market)&&
        (changed||!wbStockPublishReady(prev,market)||prev?.[field]!==p[field]||prev?.wbVariant?.chrtId!==p.wbVariant?.chrtId))markets.add(market);
   }
 }
 if(componentsChanged)for(const p of after)if(parts(p).length){if(p.wb)markets.add('WB');if(p.wb2)markets.add('WB2')}
 return [...markets];
}
export function publishSavedWbStocks(markets){
 for(const market of markets){
   if(config.storeProfile==='WB3'&&market!=='WB')continue;
   syncWbStockMarket(market,{fresh:true}).catch(error=>console.warn('WB stock save failed',market,error.status||'network'));
 }
}
const stockJobs=new Map(),stockRetries=new Map();
function scheduleStockRetry(market,attempt,after=0){
 if(attempt>=2||stockRetries.has(market))return;
 const delay=Math.max(attempt?180000:60000,after);
 const timer=setTimeout(()=>{
   stockRetries.delete(market);
   // Never replay a saved quantity. Re-read reservations, links and WB stock.
   syncWbStockMarket(market,{attempt:attempt+1}).catch(error=>console.warn('WB stock retry failed',market,error.status||'network'));
 },delay);
 timer.unref?.();
 stockRetries.set(market,{timer,until:Date.now()+delay});
}
export async function syncWbStockMarket(market,{write=true,attempt=0,fresh=false}={}){
 if(!write)return runStockSync(market,{write:false});
 const key=String(market).toUpperCase().replace(/^WB1$/,'WB');
 if(stockJobs.has(key)){
   const active=stockJobs.get(key);
   if(!fresh)return active;
   // Coalesce edits received while WB is processing the previous snapshot.
   active.next??=active.catch(()=>{}).then(()=>syncWbStockMarket(key));
   return active.next;
 }
 const retry=stockRetries.get(key);
 if(retry&&retry.until>Date.now())return {ok:false,market:key,skipped:true,reason:'retry-scheduled',retryAt:retry.until};
 if(retry){clearTimeout(retry.timer);stockRetries.delete(key);}
 const job=Promise.resolve(runStockSync(key,{write:true}));
 stockJobs.set(key,job);
 try{
   const result=await job;
   if(result.sent&&result.confirmed<result.changed)scheduleStockRetry(key,attempt,result.retryDelay);
   return result;
 }catch(error){
   if(error.status===429||error.status>=500||error.name==='AbortError'||error.message==='fetch failed'){
    scheduleStockRetry(key,attempt,error.retryDelay);
   }
   throw error;
 }finally{stockJobs.delete(key);}
}
async function runStockSync(market,{write=true}={}){

  if(config.storeProfile==='WB3'&&write&&process.env.WB3_STOCK_PUBLISH_ENABLED!=='true')return {ok:true,market:'WB',skipped:true,reason:'initial-inventory-required'};
  const id=String(market||'').toUpperCase()==='WB1'?'WB':String(market||'').toUpperCase();
  if(!/^WB(?:[2-9]\d*|1\d+)?$/.test(id))throw new Error('Unsupported WB market');
  const token=await credentialFor(id,id==='WB2'?config.wbToken2:config.wbToken);
  if(!token)return {ok:false,market:id,skipped:true,reason:'token-not-configured'};
  const stateRow=await pool.query('SELECT payload FROM warehouse_state WHERE id=1');
  const state=await hydrateWarehouseProducts(pool, await hydrateWarehouseReservations(pool, parse(stateRow.rows[0]?.payload))),availability=sharedAvailable(state),field=id==='WB2'?'wb2':'wb';
  // Variant-group rows are display-only parents. Their children carry the real
  // WB barcode and characteristic ID, so never send the parent as a stock item.
  const linked=[...availability.products.values()].filter(product=>String(product?.[field]||'').trim()&&String(product?.kind||'')!=='variant-group');
  if(linked.length<20)return {ok:false,market:id,skipped:true,reason:'warehouse-safety-gate',linked:linked.length};
  const cards=await catalog(token),byCode=new Map(),byChrt=new Map(),byBarcode=new Map();
  for(const card of cards){const key=normalizeWbText(card.vendorCode);if(key){const rows=byCode.get(key)||[];rows.push(card);byCode.set(key,rows)}}
  for(const card of cards)for(const size of card.sizes){
    byChrt.set(Number(size.chrtId),{card,size});
    for(const barcode of size.barcodes||[])if(!byBarcode.has(String(barcode).trim()))byBarcode.set(String(barcode).trim(),{card,size});
  }
  const unresolved=[],candidates=[];
  for(const product of linked){
    if(!wbStockPublishReady(product,id)){
      unresolved.push({sku:String(product[field]),name:String(product.name||''),reason:'size-stock-not-confirmed'});
      if(product.wbVariant?.market!==id||!product.wbVariant.chrtId)continue;
    }
    const sku=String(product[field]).trim(),aliases=wbStockAliases(product,field);
    const validation=validateWbLink(product,field,cards);
    if(!validation?.valid||validation.rename){unresolved.push({sku,name:String(product.name||''),reason:validation?.reason||(validation?.rename?'article-rename-pending':'relink-required')});continue}
    const variant=product?.wbVariant&&String(product.wbVariant.market||'').toUpperCase()===id?product.wbVariant:null;
    let hit=variant?.chrtId?byChrt.get(Number(variant.chrtId)):null;
    if(!hit){
      const single=aliases.flatMap(value=>byCode.get(normalizeWbText(value))||[]).find(card=>card?.sizes?.length===1);
      hit=single?{card:single,size:single.sizes[0]}:aliases.map(value=>byBarcode.get(value)).find(Boolean);
    }
    if(!hit){unresolved.push({sku,name:String(product?.name||''),reason:'article-or-barcode-not-found'});continue}
    if(variant&&(!variant.chrtId||Number(hit.size.chrtId)!==Number(variant.chrtId)||
       (variant.nmId&&String(hit.card.nmId)!==String(variant.nmId))||
       (variant.barcode&&!(hit.size.barcodes||[]).map(String).includes(String(variant.barcode))))){
      unresolved.push({sku,name:String(product.name||''),reason:'size-identity-mismatch'});continue;
    }
    candidates.push({observeOnly:!wbStockPublishReady(product,id),chrtId:Number(hit.size.chrtId),amount:availability.amount(product.id),sku,name:String(product?.name||''),productId:String(product.id),fingerprint:linkFingerprint(product,field)});
  }
  const duplicates=new Set(),seenChrt=new Set();
  for(const item of candidates){if(seenChrt.has(item.chrtId))duplicates.add(item.chrtId);seenChrt.add(item.chrtId)}
  const items=candidates.filter(item=>!duplicates.has(item.chrtId));
  for(const item of candidates)if(duplicates.has(item.chrtId))unresolved.push({sku:item.sku,name:item.name,reason:'duplicate-characteristic'});
  // Exact matches are safe to update even when unrelated legacy rows remain
  // unlinked. Unresolved rows are deliberately left untouched.
  if(!items.length)return {ok:false,market:id,skipped:true,reason:'zero-payload-safety',linked:linked.length,unresolved:unresolved.slice(0,50)};
  const warehouse=await warehouseId(token,id);
  if(!warehouse)return {ok:false,market:id,skipped:true,reason:'warehouse-not-unique',linked:linked.length};
  const initialUploads=config.storeProfile==='WB3'?new Set():undefined;
  const actual=await readStocks(token,warehouse,items.map(item=>item.chrtId),initialUploads);
  const observedAt=Date.now();
  // Newly split sizes have placeholder zeroes until counted. Read WB but
  // never include those rows in writes or the nonzero-payload safety check.
  const writable=items.filter(item=>!item.observeOnly);
  const safe=writable.some(item=>item.amount>0);
  const changed=safe?wbStockChanges(writable,actual,initialUploads):[];
  const initial=changed.filter(item=>!actual.has(item.chrtId)).length;
  const pending=new Set();
  let verificationError,retryDelay;
  if(write&&changed.length){
    await writeStocks(token,warehouse,changed.map(item=>({chrtId:item.chrtId,amount:item.amount})));
    for(const item of changed)pending.add(item.chrtId);
    {
      try{
        const verified=await readStocks(token,warehouse,changed.map(item=>item.chrtId),new Set());
        for(const item of changed){
          const amount=verified.get(item.chrtId);
          if(amount!==undefined)actual.set(item.chrtId,amount);
          if(amount===item.amount)pending.delete(item.chrtId);
        }
      }catch(error){retryDelay=error.retryDelay;verificationError=String(error?.message||error)}
    }
  }
  await persistWbStockObservations(id,warehouse,items,actual,pending,observedAt);
  const blocked=items.filter(item=>item.observeOnly&&actual.get(item.chrtId)>0).length;
  const zeroPending=changed.filter(item=>item.amount===0&&pending.has(item.chrtId)).length;
  if(blocked||zeroPending)console.warn('WB stock verification',id,{positiveUnconfirmedSizes:blocked,zeroPending});
  if(!safe)return {ok:false,market:id,skipped:true,reason:'zero-payload-safety',linked:linked.length,unresolved:unresolved.slice(0,50)};
  return {ok:true,market:id,warehouseId:warehouse,linked:linked.length,mapped:items.length,unresolved:unresolved.slice(0,50),
    changed:changed.length,initial,sent:write&&changed.length>0,confirmed:write?changed.length-pending.size:undefined,
    verificationError,retryDelay,items:items.slice(0,100).map(({fingerprint,productId,...item})=>item)};
}
