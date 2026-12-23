(function(){
'use strict';
const LEGACY_HIDDEN_KEY='milioner_warehouse_release_hidden_v1';
const LOCAL_SEEN_KEY='milioner_warehouse_release_seen_v1';
const SHARED_HIDDEN_KEY='warehouseReleaseAlertDismissals';
const SHARED_SEEN_KEY='warehouseReleaseAlertAcknowledged';
let lastSignature=null;
let legacyHiddenMigrated=false;

function safeNum(v){const n=Number(v);return Number.isFinite(n)?n:0}
function escText(v){return String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]))}
function serverReady(){try{return typeof warehouseRemoteReady!=='undefined'&&warehouseRemoteReady}catch{return false}}
function products(){try{return typeof stockProducts==='function'?stockProducts():Array.isArray(state?.products)?state.products:[]}catch{return []}}
function isBundle(p){try{return typeof isBundleProduct==='function'&&isBundleProduct(p)}catch{return false}}
function activeReserved(p){try{return Math.max(0,safeNum(reserved(p)))}catch{return 0}}
function availableStock(p){try{return Math.max(0,safeNum(productAvailableStock(p)))}catch{return Math.max(0,safeNum(p?.stock)-activeReserved(p))}}
function atWarehouse(pid){try{return Math.max(0,safeNum(purchaseAtWarehouseQty(pid)))}catch{return 0}}
function inbound(pid){try{return Math.max(0,safeNum(purchaseInboundQty(pid)))}catch{return 0}}
function readLocalMap(key){try{const x=JSON.parse(localStorage.getItem(key)||'{}');return x&&typeof x==='object'&&!Array.isArray(x)?x:{}}catch{return {}}}
function writeLocalMap(key,value){try{localStorage.setItem(key,JSON.stringify(value||{}))}catch{}}
function sharedSettings(){try{return state&&state.settings&&typeof state.settings==='object'?state.settings:null}catch{return null}}
function readSharedMap(key){const value=sharedSettings()?.[key];return value&&typeof value==='object'&&!Array.isArray(value)?value:{}}
function writeSharedMap(key,value){const settings=sharedSettings();if(!settings)return false;settings[key]=value;try{if(typeof save==='function')save()}catch{}return true}
function readHidden(){return {...readLocalMap(LEGACY_HIDDEN_KEY),...readSharedMap(SHARED_HIDDEN_KEY)}}
function migrateLegacyHidden(){if(legacyHiddenMigrated||!serverReady())return;const legacy=readLocalMap(LEGACY_HIDDEN_KEY),ids=Object.keys(legacy),settings=sharedSettings();if(!ids.length||!settings)return;const shared=readSharedMap(SHARED_HIDDEN_KEY),next={...shared};let changed=false;for(const id of ids)if(!next[id]){next[id]=legacy[id];changed=true}legacyHiddenMigrated=true;if(changed)writeSharedMap(SHARED_HIDDEN_KEY,next)}
function acknowledgeAlerts(alerts){if(!alerts?.length)return;const seen=readSharedMap(SHARED_SEEN_KEY),next={...seen};let changed=false;for(const x of alerts){const id=alertIdentity(x);if(!next[id]){next[id]={seen:true,at:Date.now()};changed=true}}if(changed){if(!writeSharedMap(SHARED_SEEN_KEY,next)){const local=readLocalMap(LOCAL_SEEN_KEY);for(const x of alerts)local[alertIdentity(x)]={seen:true,at:Date.now()};writeLocalMap(LOCAL_SEEN_KEY,local)}}}
function shouldAlertWarehouseRelease(available,warehouse){return Math.max(0,Number(available)||0)<=0&&Math.max(0,Number(warehouse)||0)>0}

function stockAlertFor(p){
  if(!p||isBundle(p))return null;
  const available=availableStock(p),warehouse=atWarehouse(p.id);
  if(!shouldAlertWarehouseRelease(available,warehouse))return null;
  const book=Math.max(0,safeNum(p.stock)),reserve=activeReserved(p);
  return {p,available,warehouse,book,reserve};
}
function reserveRestockAlerts(snapshot){
  const catalog=new Map((snapshot.products||[]).map(p=>[String(p.id),p])),byProduct=new Map(),feed=new Map();
  for(const [rows,market] of [[snapshot.kaspiOrderFeed,'Kaspi'],[snapshot.wbOrderFeed,'WB'],[snapshot.ozonOrderFeed,'Ozon']])for(const row of rows||[])feed.set(String(row.market||market)+':'+String(row.orderId)+':'+String(row.entryId),row);
  const seen=new Set();
  for(const r of snapshot.reservations||[]){
    if(r.active!==true||!['Kaspi','WB','WB2'].includes(r.source))continue;
    const source=String(r.source),raw=String(r.externalKey||''),key=raw.startsWith(source+':')?raw:source+':'+raw;
    if(!raw||seen.has(key))continue;seen.add(key);
    const line=feed.get(key);
    if(line&&typeof marketplaceLifecycleStage==='function'&&['delivery','cancelled'].includes(marketplaceLifecycleStage(source,line.status,line.state)))continue;
    const product=catalog.get(String(r.productId));if(!product)continue;
    const count=Math.max(0,safeNum(r.qty)),parts=product.kind==='bundle'?(product.components||[]).map(c=>({productId:String(c.productId),qty:count*Math.max(1,safeNum(c.qty))})):[{productId:String(product.id),qty:count}];
    for(const part of parts){if(!part.qty)continue;const p=catalog.get(part.productId);if(!p||p.kind==='bundle')continue;const group=byProduct.get(part.productId)||{p,orders:[]};
      group.orders.push({key,source,orderId:line?String(line.orderId):'',code:line?String(line.code||line.orderId):raw,qty:part.qty,date:safeNum(r.date)||safeNum(line?.creationDate),bundle:product.kind==='bundle'?product.name:''});byProduct.set(part.productId,group);
    }
  }
  const alerts=[];
  for(const [pid,group] of byProduct){
    const receipts=new Map();let warehouse=0;
    for(const row of snapshot.purchases||[]){
      if(String(row.productId)!==pid||!['at_warehouse','received'].includes(String(row.status))||row.relocation||row.inventoryAdjustment)continue;
      const qty=Math.max(0,safeNum(row.qty)-Math.max(0,safeNum(row.warehouseWrittenOffQty)));if(!qty)continue;
      const at=safeNum(row.receiptRecordedAt)||safeNum(row.warehouseReceivedAt)||safeNum(row.receivedAt)||safeNum(row.date);if(!at)continue;
      const receiptKey=String(at),receipt=receipts.get(receiptKey)||{at,qty:0,ids:new Set()};receipt.qty+=qty;receipt.ids.add(String(row.shipmentId||row.batch||row.id));receipts.set(receiptKey,receipt);
      if(row.status==='at_warehouse')warehouse+=qty;
    }
    const book=Math.max(0,safeNum(group.p.stock)),total=group.orders.reduce((n,r)=>n+r.qty,0),capacity=book+warehouse;
    if(!capacity)continue;
    const arrivals=[...receipts.values()].map(r=>({...r,key:JSON.stringify([r.at,[...r.ids].sort()])})).sort((a,b)=>b.at-a.at||a.key.localeCompare(b.key));
    // Only an actual received lot can trigger this; goods still on the road do not count.
    const oldest=Math.min(...group.orders.filter(o=>o.date>0).map(o=>o.date)),arrived=arrivals.filter(r=>r.at>=oldest).reduce((n,r)=>n+r.qty,0);
    const receipt=arrivals.find(r=>group.orders.some(o=>o.date>0&&o.date<=r.at));
    if(!receipt||Math.max(0,capacity-arrived)>total)continue;
    let remaining=capacity;
    const orders=group.orders.slice().sort((a,b)=>a.date-b.date||a.key.localeCompare(b.key)).map(order=>{const available=Math.min(order.qty,remaining);remaining=Math.max(0,remaining-order.qty);return {...order,available}}).filter(o=>o.date>0&&o.date<=receipt.at&&o.available>0);
    if(!orders.length)continue;
    alerts.push({p:group.p,kind:'reserve-restock',alertId:'reserve-restock:'+JSON.stringify([pid,receipt.key]),orders,warehouse,book,reserve:total,available:Math.max(0,book-total)});
  }
  return alerts.sort((a,b)=>String(a.p.name).localeCompare(String(b.p.name),'ru'));
}
function reserveAlertRows(){try{if(!serverReady()||typeof homeOrdersSettled!=='undefined'&&!homeOrdersSettled)return [];return reserveRestockAlerts(state)}catch{return []}}
function alertIdentity(x){return String(x.alertId||x.p.id)}
function alertName(x){return x.name||x.p?.name||''}
function realizedPurchaseAlerts(){
 if(!serverReady()||typeof window.purchaseRealizationSummary!=='function')return [];
 return [...window.purchaseRealizationSummary().values()].filter(x=>x.complete).map(x=>{
  const number=window.purchaseShipmentNumber?.(x.key);
  return {...x,kind:'purchase-realized',alertId:'purchase-realized:'+x.key,name:number?'Поставка № '+number:'Поставка'};
 });
}
function realizedPurchaseCard(x){
 const key=encodedAlertArg(x.key),id=encodedAlertArg(x.alertId);
 return `<div class="item stock-alert-card" style="border-left-color:#17884d"><button type="button" class="stock-alert-dismiss" aria-label="Скрыть уведомление" onclick="hideReserveRestockAlert('${id}')">×</button><div class="row"><div class="grow"><b>${escText(x.name)} полностью продана</b><div class="muted">Продано ${x.total} из ${x.total} шт.</div><div class="muted">Закупка с доставкой · ${escText(fmt(x.cost))}</div><div>Прибыль <b>${escText(fmt(x.profit))}</b></div></div></div><button type="button" class="btn" style="margin-top:8px" onclick="openRealizedPurchaseAlert('${key}')">Открыть поставку</button></div>`;
}
window.openRealizedPurchaseAlert=function(key){
 closeModal();
 openPurchaseShipment(key);
};

function isHiddenRecord(value){return Boolean(value&&value.dismissed!==false)}
function allAlerts(){const restocked=reserveAlertRows(),hidden=readHidden(),shown=new Set(restocked.filter(x=>!isHiddenRecord(hidden[alertIdentity(x)])).map(x=>String(x.p.id)));return [...restocked,...products().map(stockAlertFor).filter(x=>x&&!shown.has(String(x.p.id))),...realizedPurchaseAlerts()].sort((a,b)=>String(alertName(a)).localeCompare(String(alertName(b)),'ru'))}
function activeAlertsFrom(rows,hidden){return (Array.isArray(rows)?rows:[]).filter(x=>!isHiddenRecord(hidden?.[alertIdentity(x)]))}
function unreadAlertsFrom(rows,seen){return (Array.isArray(rows)?rows:[]).filter(x=>!seen?.[alertIdentity(x)])}
function activeAlerts(){return activeAlertsFrom(allAlerts(),readHidden())}
function unreadAlerts(rows=activeAlerts()){const seen={...readLocalMap(LOCAL_SEEN_KEY),...readSharedMap(SHARED_SEEN_KEY)};return unreadAlertsFrom(rows,seen)}
function forgetResolvedAlerts(rows){const activeIds=new Set((rows||[]).map(alertIdentity)),shared=readSharedMap(SHARED_SEEN_KEY),local=readLocalMap(LOCAL_SEEN_KEY),nextShared={...shared},nextLocal={...local};let sharedChanged=false,localChanged=false;for(const id of Object.keys(nextShared))if(!activeIds.has(id)){delete nextShared[id];sharedChanged=true}for(const id of Object.keys(nextLocal))if(!activeIds.has(id)){delete nextLocal[id];localChanged=true}if(sharedChanged)writeSharedMap(SHARED_SEEN_KEY,nextShared);if(localChanged)writeLocalMap(LOCAL_SEEN_KEY,nextLocal)}
function ensureStyle(){if(document.getElementById('stockAlertStyle'))return;const st=document.createElement('style');st.id='stockAlertStyle';st.textContent=`
.stock-alert-button{position:relative;width:44px;min-width:44px;height:44px;padding:0;border:0;background:transparent;display:inline-flex;align-items:center;justify-content:center;color:#111}
.stock-alert-button:hover{background:#f4f5f6}.stock-alert-button:active{transform:scale(.96)}
.stock-alert-icon{display:block;width:27px;height:27px;fill:none;stroke:currentColor;stroke-width:2.15;stroke-linecap:round;stroke-linejoin:round}
.stock-alert-count{position:absolute;right:-3px;top:-4px;min-width:20px;height:20px;padding:0 5px;border-radius:12px;background:#d52b2b;color:#fff;font:800 11px/18px system-ui;text-align:center;border:2px solid #fff}
.stock-alert-card{position:relative;border-left:4px solid #c62828;cursor:pointer}.stock-alert-card+.stock-alert-card{margin-top:8px}
.stock-alert-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:7px;margin-top:10px}.stock-alert-mini{background:#f6f7f8;border-radius:11px;padding:9px}
.inventory-diff-note{margin:10px 0;padding:11px;border-radius:12px;background:#f6f7f8;line-height:1.45}.inventory-diff-note.bad{background:#fff1f1;color:#9d1717}.inventory-diff-note.ok{background:#edf8ef;color:#196b2b}
.stock-alert-dismiss{position:absolute;right:8px;top:8px;width:36px;height:36px;border:0;border-radius:50%;background:#eceef0;color:#555;font:500 26px/34px system-ui;z-index:3;padding:0;text-align:center}.stock-alert-dismiss:active{background:#dde0e3;transform:scale(.95)}
.stock-alert-card.release-compact{padding:5px 10px 9px;border-radius:13px}
.release-compact .stock-alert-dismiss{top:5px;right:6px}
.release-title{display:flex;align-items:center;gap:8px;min-height:38px;font-size:14px;font-weight:650;overflow-wrap:anywhere;cursor:pointer}
.release-title input{flex:none;margin:0}
.release-stats{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:3px 14px;font-size:12px;color:#565b60;margin:2px 0 7px}
.release-stats span{display:flex;justify-content:space-between;flex-wrap:wrap;align-items:center}
.release-stats b{font-size:13px;color:#151515}
.release-stats span:first-child b{color:#b42318}
.release-compact .actions{display:grid;grid-template-columns:1.35fr 1fr;gap:6px;margin:0}
.release-compact .actions .btn{min-width:0;min-height:38px;padding:5px 2px;font-size:13px;line-height:1.2;border-radius:10px}
.stock-alert-card>.row:first-of-type{padding-right:38px}`;document.head.appendChild(st)}
function ensureBell(){ensureStyle();const head=document.querySelector('header .head-actions')||document.querySelector('header .headrow');if(!head)return null;let btn=document.getElementById('stockAlertBell');if(btn)return btn;btn=document.createElement('button');btn.id='stockAlertBell';btn.type='button';btn.className='btn stock-alert-button';btn.innerHTML='<svg class="stock-alert-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M18 8a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9"></path><path d="M10 21h4"></path></svg><span id="stockAlertCount" class="stock-alert-count" hidden>0</span>';btn.title='Предупреждения по остаткам';btn.setAttribute('aria-label','Предупреждения по остаткам');btn.onclick=()=>window.openStockAlerts?.();const sync=head.querySelector('button[onclick*="syncNow"]')||head.querySelector('button:last-child');if(sync)head.insertBefore(btn,sync);else head.appendChild(btn);return btn}
function newestAlerts(rows){
 const key='milioner_alert_first_seen_v1',previous=readLocalMap(key),now=Date.now();
 const seen={...readLocalMap(LOCAL_SEEN_KEY),...readSharedMap(SHARED_SEEN_KEY)};
 const times=Object.create(null);
 for(const row of rows){
  const id=alertIdentity(row);
  times[id]=safeNum(previous[id])||safeNum(seen[id]?.at)||(seen[id]?1:now);
 }
 if(JSON.stringify(times)!==JSON.stringify(previous))writeLocalMap(key,times);
 return rows.slice().sort((a,b)=>times[alertIdentity(b)]-times[alertIdentity(a)]);
}
const COUNTED_KEY='warehouseWeekCounts';
function recountRows(){
 const now=Date.now();
 if(!serverReady()||typeof homeOrdersSettled!=='undefined'&&!homeOrdersSettled)return [];
 const demand=new Map(),held=new Map(),supplies=new Map(),parts=new Map(),rows=[];
 const add=(map,id,n)=>{if(id&&n>0)map.set(String(id),(map.get(String(id))||0)+n)};
 for(const p of state.products||[])if(isBundle(p))parts.set(String(p.id),bundleComponents(p));
 function units(map,id,qty){
  const components=parts.get(String(id));
  if(components){for(const c of components)add(map,c.productId,qty*c.qty)}
  else add(map,id,qty);
 }
 for(const feed of [state.kaspiOrderFeed,state.wbOrderFeed,state.ozonOrderFeed])for(const o of feed||[]){
  const at=safeNum(o.creationDate),qty=safeNum(o.qty);
  if(!o.productId||qty<=0||at<now-7*86400000||at>now)continue;
  if(['FBO','FBW'].includes(String(o.fulfillment||'').toUpperCase()))continue;
  if(['RETURN','RETURNDEFECTIVE','RETURNED','DEFECT','CANCELED'].includes(String(o.status||'').toUpperCase()))continue;
  if(marketplaceLifecycleStage(o.market||'Kaspi',o.status,o.state)==='cancelled')continue;
  units(demand,o.productId,qty);
 }
 if(!demand.size)return [];
 for(const r of state.reservations||[])if(r.active)units(held,r.productId,safeNum(r.qty));
 for(const lot of state.purchases||[])if(demand.has(String(lot.productId)))add(supplies,lot.productId,purchaseWarehouseQty(lot));
 const done=readSharedMap(COUNTED_KEY),next={...done};let changed=false;
 for(const p of products()){
  const id=String(p.id),qty=demand.get(id);
  if(!qty||isBundle(p))continue;
  const book=Math.max(0,safeNum(p.stock)),warehouse=supplies.get(id)||0,reserve=held.get(id)||0;
  const free=Math.max(0,book+warehouse-reserve);
  if(free>=qty){
   if(done[id]){delete next[id];changed=true}
   continue;
  }
  const record=done[id];
  if(record&&(free>0||record.free===0))continue;
  rows.push({p,qty,free,book,warehouse,reserve,days:7*free/qty,alertId:'recount:'+id+':'+(free?'low':'zero')});
 }
 if(changed)writeSharedMap(COUNTED_KEY,next);
 return rows.sort((a,b)=>a.days-b.days||b.qty-a.qty);
}
function recountCard(x){
 const pid=encodedAlertArg(x.p.id),days=x.free===0?'Нет запаса':x.days<0.1?'< 0,1 дня':(Math.floor(x.days*10)/10).toLocaleString('ru-RU')+' дн.';
 return `<div class="item stock-alert-card release-compact" style="cursor:default;border-left-color:${x.free?'#cf8000':'#c62828'}">
 <div class="release-title" style="justify-content:space-between;cursor:default"><span>${escText(x.p.name)}</span><b style="white-space:nowrap;color:${x.free?'#915500':'#b22121'}">${days}</b></div>
 <div class="release-stats"><span>По учёту <b>${x.book} шт.</b></span><span>На складе <b>${x.warehouse} шт.</b></span>
 <span>В резерве <b>${x.reserve} шт.</b></span><span>За 7 дней <b>${x.qty} шт.</b></span>
 <span>Свободно <b>${x.free} шт.</b></span><span>Не хватает <b>${x.qty-x.free} шт.</b></span></div>
 <div class="actions"><button class="btn" onclick="openStockAlertProduct(decodeURIComponent('${pid}'))">Пересчитать</button>
 <button class="btn dark" onclick="confirmWeekCount('${pid}',${x.book},${x.warehouse},${x.reserve})">Посчитал</button></div></div>`;
}
window.confirmWeekCount=function(encoded,book,warehouse,reserve){
 if(!serverReady()||typeof requireWarehouseEditReady==='function'&&!requireWarehouseEditReady())return;
 const id=decodeURIComponent(encoded),x=recountRows().find(r=>String(r.p.id)===id);
 if(!x||x.book!==book||x.warehouse!==warehouse||x.reserve!==reserve){
  window.openStockAlerts('recount');return alert('Остаток изменился. Проверьте количество ещё раз.');
 }
 writeSharedMap(COUNTED_KEY,{...readSharedMap(COUNTED_KEY),[id]:{at:Date.now(),free:x.free}});
 window.openStockAlerts('recount');
};
function paintBell(counts){const btn=ensureBell();if(!btn||!serverReady()||typeof homeOrdersSettled!=='undefined'&&!homeOrdersSettled)return;const active=activeAlerts();newestAlerts(active);active.push(...(Array.isArray(counts)?counts:recountRows()));forgetResolvedAlerts(active);const unread=unreadAlerts(active),badge=document.getElementById('stockAlertCount'),label=active.length?`Уведомления: ${active.length}, новых: ${unread.length}. Нажмите, чтобы просмотреть.`:'Нет активных уведомлений';if(badge){badge.textContent=String(unread.length);badge.hidden=!unread.length}btn.title=label;btn.setAttribute('aria-label',label);btn.style.display='inline-flex';const sig=unread.map(alertIdentity).join('|');if(sig!==lastSignature){const hadPrevious=lastSignature!==null;lastSignature=sig;if(hadPrevious&&unread.length)btn.animate?.([{transform:'scale(1)'},{transform:'scale(1.08)'},{transform:'scale(1)'}],{duration:260})}}
function findProduct(pid){try{return prod(pid)}catch{return products().find(p=>String(p.id)===String(pid))||null}}
function releaseToolbar(){
 return `<div class="row" style="position:sticky;bottom:0;background:white;padding:8px 0;z-index:3;border-top:1px solid #ddd">
 <label class="grow row" style="min-height:44px"><input id="releaseAll" type="checkbox" style="width:22px;height:22px" onchange="syncReleaseSelection(this.checked)">Выбрать все</label>
 <button type="button" class="btn dark" id="releaseSelected" disabled onclick="submitAlertRelease()">Выставить (0)</button></div>`;
}
function releaseInputs(){return Array.from(document.querySelectorAll('#sheet [data-release-id]'))}
window.syncReleaseSelection=function(checked){
 const boxes=releaseInputs(),all=document.getElementById('releaseAll'),button=document.getElementById('releaseSelected');
 let count=0;
 for(const box of boxes){
  if(typeof checked==='boolean')box.checked=checked;
  box.parentElement.nextElementSibling.style.display=box.checked?'flex':'none';
  if(box.checked)count++;
 }
 all.checked=count===boxes.length;
 all.indeterminate=count>0&&!all.checked;
 button.disabled=!count;
 button.textContent='Выставить ('+count+')';
};
function planAlertRelease(requests,alerts){
 const eligible=new Map(alerts.filter(x=>!x.kind).map(x=>[String(x.p.id),x]));
 const plan=[];
 for(const {pid,qty} of requests){
  const row=eligible.get(pid);
  if(!row)throw Error('Список изменился. Откройте уведомления заново.');
  eligible.delete(pid);
  if(!Number.isSafeInteger(qty)||qty<1||qty>row.warehouse)throw Error(row.p.name+' — укажите целое количество от 1 до '+row.warehouse+' шт.');
  const date=x=>Number(x.warehouseReceivedAt||x.orderedAt||x.date||x.createdAt)||0;
  const lots=state.purchases.filter(x=>String(x.productId)===pid&&purchaseWarehouseQty(x)>0).sort((a,b)=>date(a)-date(b));
  const parts=[];
  let left=qty;
  for(const lot of lots){
   const take=Math.min(left,purchaseWarehouseQty(lot));
   parts.push({lot,take});
   left-=take;
   if(!left)break;
  }
  if(left)throw Error(row.p.name+' — остаток изменился. Обновите список.');
  plan.push({p:row.p,qty,parts});
 }
 return plan;
}
window.submitAlertRelease=function(){
 if(!serverReady()||!requireWarehouseEditReady())return;
 const requests=releaseInputs().filter(box=>box.checked).map(box=>({pid:box.dataset.releaseId,qty:Number(box.parentElement.nextElementSibling.querySelector('input').value)}));
 if(!requests.length)return;
 let plan;
 try{plan=planAlertRelease(requests,activeAlerts())}catch(e){return alert(e.message)}
 const total=plan.reduce((sum,r)=>sum+r.qty,0);
 if(!confirm('Выставить со склада в продажу? Товаров: '+plan.length+', всего '+total+' шт.\n'+plan.slice(0,8).map(r=>r.p.name+' — '+r.qty+' шт.').join('\n')+(plan.length>8?'\nИ ещё '+(plan.length-8):'')))return;
 const now=Date.now();
 for(const {p,qty,parts} of plan){
  for(const {lot,take} of parts)releaseWarehousePurchaseUnits(lot,take,now);
  p.stock=(Number(p.stock)||0)+qty;
  refreshProductAverageCost(p);
  log('приход',p.id,qty,'из склада в продажу');
 }
 save();closeModal();render();
 alert('Выставлено в продажу: '+total+' шт. Товаров: '+plan.length);
};
function alertCard(x){if(x.kind==='purchase-realized')return realizedPurchaseCard(x);if(x.kind==='reserve-restock')return reserveRestockCard(x);const pid=String(x.p.id).replace(/'/g,"\\'");return `<div class="item stock-alert-card release-compact" onclick="openStockAlertWarehouse('${pid}')"><button type="button" class="stock-alert-dismiss" aria-label="Скрыть" title="Скрыть на всех устройствах" onclick="event.stopPropagation();hideStockAlert('${pid}')">×</button><div onclick="event.stopPropagation()" style="padding-right:36px"><label class="release-title"><input type="checkbox" data-release-id="${escText(x.p.id)}" aria-label="Выбрать ${escText(x.p.name)}" style="width:22px;height:22px" onchange="syncReleaseSelection()"><span>${escText(x.p.name)}</span></label><label style="display:none;align-items:center;gap:6px">Шт.<input type="number" inputmode="numeric" min="1" max="${x.warehouse}" value="${x.warehouse}" style="width:85px"></label></div><div class="release-stats"><span>Свободно <b>${x.available} шт.</b></span><span>На складе <b>${x.warehouse} шт.</b></span><span>По учёту <b>${x.book} шт.</b></span><span>В резерве <b>${x.reserve} шт.</b></span></div><div class="actions" onclick="event.stopPropagation()"><button class="btn dark" onclick="openStockAlertWarehouse('${pid}')">Выставить со склада</button><button class="btn" onclick="openStockAlertProduct('${pid}')">Пересчитать</button></div></div>`}
function encodedAlertArg(value){return encodeURIComponent(String(value)).replace(/'/g,'%27')}
function reserveRestockCard(x){
 const encodedId=encodedAlertArg(alertIdentity(x)),pid=encodedAlertArg(String(x.p.id));
 const orders=x.orders.map(o=>`<div style="margin-top:8px"><b>${escText(o.source==='WB'?'WB1':o.source)} · заказ ${escText(o.code)}</b><div class="muted">${o.available} из ${o.qty} шт. можно выделить${o.bundle?' · для набора «'+escText(o.bundle)+'»':''}</div>${o.orderId?`<button type="button" class="btn" style="margin-top:5px" onclick="event.stopPropagation();openRestockedReserveOrder('${encodedAlertArg(o.source)}','${encodedAlertArg(o.orderId)}','${encodedAlertArg(o.code)}')">Открыть заказ</button>`:''}</div>`).join('');
 return `<div class="item stock-alert-card" style="border-left-color:#17884d"><button type="button" class="stock-alert-dismiss" aria-label="Скрыть напоминание" onclick="event.stopPropagation();hideReserveRestockAlert('${encodedId}')">×</button><div style="padding-right:38px"><div class="name">${escText(x.p.name)}</div><div class="muted">Товар поступил · есть заказы в резерве</div></div><div class="link-note" style="margin:8px 0">Проверьте состав и распечатайте заказ для отправки.</div>${orders}${x.warehouse>0?`<button type="button" class="btn dark full" style="margin-top:10px" onclick="openStockAlertWarehouse(decodeURIComponent('${pid}'))">Выставить со склада</button>`:''}</div>`;
}
window.hideReserveRestockAlert=function(encodedId){hideAlert(decodeURIComponent(String(encodedId)))};
window.openRestockedReserveOrder=function(encodedMarket,encodedId,encodedCode){
 const market=decodeURIComponent(encodedMarket),orderId=decodeURIComponent(encodedId),code=decodeURIComponent(encodedCode);closeModal();openView('home',true);
 try{selectedOrderMarket=market==='WB2'?'WB':market;if(market==='WB'||market==='WB2')selectedWbAccount=market;unmatchedOrderFilter=false;orderPage=1;orderSearchText=normalizeName(code||orderId);orderPeriodMode='custom';const rows=[...(state.kaspiOrderFeed||[]),...(state.wbOrderFeed||[])].filter(o=>String(o.market||'Kaspi')===market&&String(o.orderId)===orderId),date=rows[0]?.creationDate;if(date){orderCustomFrom=orderDateValue(date);orderCustomTo=orderCustomFrom}const input=document.getElementById('orderSearch');if(input)input.value=code||orderId;document.querySelectorAll('.market-tab[data-market]').forEach(b=>b.classList.toggle('active',b.dataset.market===selectedOrderMarket));renderOrderPeriodControls();renderMarketplaceOrders();setTimeout(()=>document.getElementById('kaspiOrderList')?.scrollIntoView({behavior:'smooth',block:'start'}),50)}catch{alert('Найдите заказ '+code+' в '+market)}
};
function hiddenAlertEntries(alerts=allAlerts()){
 const live=new Map(alerts.map(x=>[alertIdentity(x),x]));
 return Object.entries(readHidden()).filter(([,value])=>isHiddenRecord(value)).map(([id,value])=>{
  const current=live.get(id);let productId=String(value?.productId||current?.p?.id||id);
  if(!value?.productId&&!current&&id.startsWith('reserve-restock:'))try{productId=String(JSON.parse(id.slice('reserve-restock:'.length))[0])}catch{}
  const p=current?.p||(!id.startsWith('purchase-realized:')&&findProduct(productId));
  return {id,productId,name:String(current?.name||p?.name||value?.name||'Товар больше не в каталоге'),kind:current?.kind||value?.kind||(id.startsWith('reserve-restock:')?'reserve-restock':'warehouse-release'),current};
 }).sort((a,b)=>a.name.localeCompare(b.name,'ru'));
}
function hideAlert(id){
 if(typeof requireWarehouseEditReady==='function'&&!requireWarehouseEditReady())return;
 const row=allAlerts().find(x=>alertIdentity(x)===String(id));if(!row)return;
 const value={dismissed:true,at:Date.now(),productId:String(row.p?.id||''),name:String(alertName(row)),kind:row.kind||'warehouse-release'},hidden={...readSharedMap(SHARED_HIDDEN_KEY),[String(id)]:value};
 if(!writeSharedMap(SHARED_HIDDEN_KEY,hidden))writeLocalMap(LEGACY_HIDDEN_KEY,{...readLocalMap(LEGACY_HIDDEN_KEY),[String(id)]:value});
 paintBell();window.openStockAlerts();
}
window.openStockAlerts=function(view='active'){
 const all=allAlerts(),alerts=newestAlerts(activeAlertsFrom(all,readHidden())),hidden=hiddenAlertEntries(all),isHidden=view==='hidden';
 const counts=recountRows(),isCount=view==='recount';
 if(!isHidden)acknowledgeAlerts(isCount?counts:alerts);paintBell(counts);
 const tabs=`<div style="display:grid;grid-template-columns:1fr 1.2fr 1fr;gap:4px;margin-bottom:10px">`+
 [['active','Активные',alerts.length],['recount','Пересчёт',counts.length],['hidden','Скрытые',hidden.length]].map(([key,title,n])=>
 `<button type="button" class="btn ${view===key?'dark':''}" style="min-width:0;padding:7px 2px;font-size:12px;min-height:40px;line-height:1.25" onclick="openStockAlerts('${key}')">${title} · ${n}</button>`).join('')+'</div>';
 const body=isCount?counts.map(recountCard).join(''):isHidden?hidden.map(x=>`<div class="item row" style="margin-top:8px"><div class="grow"><b>${escText(x.name)}</b><div class="muted">${x.kind==='purchase-realized'?'Поставка полностью продана':x.kind==='reserve-restock'?'Товар поступил · есть заказы в резерве':'Выставить со склада'}${x.current?'':' · сейчас не требуется'}</div></div><button type="button" class="btn" onclick="restoreHiddenStockAlert('${encodedAlertArg(x.id)}')">Вернуть</button></div>`).join(''):alerts.map(alertCard).join('')+(alerts.some(x=>!x.kind)?releaseToolbar():'');
 showSheet('<h3>Уведомления</h3>'+tabs+(body||`<div class="empty">${isCount?'Нет товаров для пересчёта.':isHidden?'Скрытых предупреждений нет.':'Сейчас нет активных предупреждений.'}</div>`));
};
window.hideStockAlert=function(pid){hideAlert(String(pid))};
window.restoreHiddenStockAlert=function(encodedId){
 if(typeof requireWarehouseEditReady==='function'&&!requireWarehouseEditReady())return;
 const id=decodeURIComponent(String(encodedId)),value={dismissed:false,at:Date.now()},hidden={...readSharedMap(SHARED_HIDDEN_KEY),[id]:value};
 // A shared tombstone overrides legacy local dismissals on other devices too.
 if(!writeSharedMap(SHARED_HIDDEN_KEY,hidden))writeLocalMap(LEGACY_HIDDEN_KEY,{...readLocalMap(LEGACY_HIDDEN_KEY),[id]:value});
 else{const local=readLocalMap(LEGACY_HIDDEN_KEY);delete local[id];writeLocalMap(LEGACY_HIDDEN_KEY,local)}
 paintBell();window.openStockAlerts(hiddenAlertEntries().length?'hidden':'active');
};
function focusProduct(pid){const p=findProduct(pid);if(!p)return false;openView('products',true);const q=document.getElementById('q'),filter=document.getElementById('filter');if(q)q.value=String(p.name||'');if(filter)filter.value='all';try{productPage=1}catch{}try{render()}catch{}setTimeout(()=>document.getElementById('productList')?.scrollIntoView({behavior:'smooth',block:'start'}),80);return true}
function decorateInventory(pid){const p=findProduct(pid),input=document.getElementById('iq');if(!p||!input)return;const expected=Math.max(0,safeNum(p.stock)),reserve=activeReserved(p),available=availableStock(p),warehouse=atWarehouse(pid);let note=document.getElementById('inventoryExpectedNote');if(!note){note=document.createElement('div');note.id='inventoryExpectedNote';note.className='inventory-diff-note';input.closest('.two')?.insertAdjacentElement('afterend',note)}const update=()=>{const actual=Math.max(0,safeNum(input.value)),diff=actual-expected;note.className='inventory-diff-note '+(diff===0?'ok':'bad');note.innerHTML=`<b>Проверка учёта</b><br>По системе: ${expected} шт. · резерв ${reserve} шт. · свободно ${available} шт.${warehouse?` · отдельно на складе ${warehouse} шт.`:''}<br><b>${diff===0?'Совпадает с учётом':`Расхождение: ${diff>0?'+':''}${diff} шт.`}</b>`};input.addEventListener('input',update);update();input.focus();input.select()}
window.openStockAlertProduct=function(pid){if(!serverReady())return alert('Дождитесь статуса «онлайн», чтобы безопасно начать инвентаризацию.');closeModal();if(!focusProduct(pid))return;setTimeout(()=>{openModal('inventory',pid);setTimeout(()=>decorateInventory(pid),30)},130)};
window.openStockAlertWarehouse=function(pid){if(!serverReady())return alert('Дождитесь статуса «онлайн».');closeModal();focusProduct(pid);setTimeout(()=>openProductWarehouseRelease(pid),120)};
function refreshPurchaseAlerts(){if(serverReady())window.refreshPurchaseRealization?.().then(changed=>{if(changed)paintBell()})}
function start(){migrateLegacyHidden();ensureBell();paintBell();refreshPurchaseAlerts();setInterval(()=>{migrateLegacyHidden();paintBell();refreshPurchaseAlerts()},30000);document.addEventListener('visibilitychange',()=>{if(document.visibilityState==='visible'){setTimeout(paintBell,300);refreshPurchaseAlerts()}});window.addEventListener('focus',()=>{setTimeout(paintBell,300);refreshPurchaseAlerts()})}
if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',start,{once:true});else start();setTimeout(paintBell,1800);setTimeout(paintBell,5000);
})();
