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
.stock-alert-card>.row:first-of-type{padding-right:38px}
.count-warehouse-tools{display:flex;gap:6px;overflow-x:auto;margin:0 0 8px;scrollbar-width:none}.count-warehouse-tools .btn{flex:none;padding:6px 10px;white-space:nowrap;font-size:12px;min-height:36px}
.count-history-nav{margin:0 0 8px;min-height:36px;font-size:12px;color:var(--accent,#111)}
.count-recount-tools{display:grid;grid-template-columns:minmax(0,1fr) auto auto;gap:6px;margin:0 0 8px}.count-recount-tools .btn{margin:0;min-width:0;min-height:36px;font-size:12px}
.count-sort-tools{display:grid;grid-template-columns:minmax(0,1fr) 40px;gap:6px;margin:0 0 8px}.count-sort-tools select,.count-sort-tools .btn{min-width:0;width:100%;margin:0;min-height:36px;font-size:12px}.count-sort-tools select{padding:5px 9px}.count-sort-tools .btn{font-size:18px;padding:2px}
.count-search-tools{position:relative;margin:0 0 9px}.count-search-tools input{width:100%;min-height:40px;padding:8px 43px 8px 11px;border:2px solid #14965c;border-radius:11px;background:#effaf3;color:#125a37;box-shadow:0 0 0 2px #d7f3e2;font-size:14px}.count-search-tools input::-webkit-search-cancel-button{display:none}.count-search-tools input::placeholder{color:#0d7045;opacity:1}.count-search-tools input:focus{outline:none;border-color:#087443;box-shadow:0 0 0 3px #c4efd4}.count-search-tools button{position:absolute;right:5px;top:50%;transform:translateY(-50%);width:32px;height:32px;display:grid;place-items:center;border:0;border-radius:8px;background:#d7f3e2;color:#087443;font-size:22px;padding:0}.count-search-tools input:placeholder-shown+button{visibility:hidden}#sheet [data-count-search][hidden],#sheet #countSearchEmpty[hidden]{display:none!important}
.count-history-card{padding:9px 10px;margin:0 0 6px;border:1px solid var(--line,#ddd);border-radius:10px;font-size:12px;line-height:1.4}
.count-history-head{display:flex;justify-content:space-between;gap:9px;align-items:flex-start}
.count-history-head b{min-width:0;overflow-wrap:anywhere;font-size:13px}
.count-history-head span{flex:none;font-size:10px;color:var(--muted,#777)}
.count-history-card .muted{margin:3px 0;font-size:10px}.count-history-foot{display:flex;align-items:center;justify-content:space-between;gap:8px}.count-history-foot>span{min-width:0;overflow-wrap:anywhere}.count-history-foot .btn{flex:none;min-height:30px;padding:4px 8px;font-size:11px;line-height:1.2;margin:0}`;document.head.appendChild(st)}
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
const RECOUNT_WAREHOUSE_SETTINGS_KEY='warehouseRecountNotifications';
const COUNT_RESET_KEY='warehouseWeekCountsResetAt';
const COUNT_HISTORY_KEY='warehouseCountHistory';
const COUNT_HISTORY_RESET_KEY='warehouseCountHistoryResetAt';
const COUNT_HISTORY_MS=7*86400000;
const RECOUNT_MIN_STOCK=3,RECOUNT_HORIZON_DAYS=7;
let recountWarehouse='all',recountSearchText='',recountSheetSnapshot=null,recountBellTimer=null;
function countSearchNormalize(value){return String(value??'').trim().toLowerCase().replace(/ё/g,'е').replace(/\s+/g,' ');}
function countSearchHay(row){
 const p=row.p||findProduct(row.productId);
 const product=p?(typeof productSearchHaystack==='function'?productSearchHaystack(p):[p.name,p.kaspi,p.wb,p.wb2,p.wb3,p.ozon].filter(Boolean).join(' ')):'';
 return countSearchNormalize([row.name,p?.name,p?.variantLabel,product,p?.barcode,p?.variantBarcode,p?.wbVariant?.barcode,...(Array.isArray(p?.barcodes)?p.barcodes:[])].filter(Boolean).join(' '));
}
function countSearchMatches(hay,query=recountSearchText){return countSearchNormalize(query).split(' ').every(word=>hay.includes(word));}
function countSearchAttrs(row){const hay=countSearchHay(row);return ' data-count-search="'+escText(hay)+'"'+(countSearchMatches(hay)?'':' hidden');}
function countSearchTools(){return '<div class="count-search-tools"><input type="search" id="countSearch" aria-label="Поиск товара" placeholder="Название, артикул или штрихкод" autocomplete="off" value="'+escText(recountSearchText)+'" oninput="filterRecountSearch(this.value)"><button type="button" aria-label="Очистить поиск" onclick="clearRecountSearch()">×</button></div>';}
window.filterRecountSearch=function(value){
 recountSearchText=String(value??'');
 const sheet=document.getElementById('sheet'),empty=document.getElementById('countSearchEmpty');
 if(!sheet||!empty)return;
 let found=false;
 for(const card of sheet.querySelectorAll('[data-count-search]')){
  card.hidden=!countSearchMatches(card.dataset.countSearch||'');if(!card.hidden)found=true;
 }
 empty.hidden=found;
};
window.clearRecountSearch=function(){
 const input=document.getElementById('countSearch');if(input)input.value='';
 window.filterRecountSearch('');
};
const RECOUNT_SORT_KEY='milioner_recount_sort_v1',RECOUNT_FIRST_SEEN_KEY='milioner_recount_first_seen_v1';
const recountSortOptions=[['date','По дате'],['name','По алфавиту'],['qty','По количеству (свободно)']];
function recountSort(){
 const saved=readLocalMap(RECOUNT_SORT_KEY);
 return {key:recountSortOptions.some(([key])=>key===saved.key)?saved.key:'date',direction:saved.direction==='asc'?'asc':'desc'};
}
function recountFirstSeen(rows,now){
 const previous=readLocalMap(RECOUNT_FIRST_SEEN_KEY),seen={...readLocalMap(LOCAL_SEEN_KEY),...readSharedMap(SHARED_SEEN_KEY)},next=Object.create(null);
 for(const row of rows){
  const id=alertIdentity(row);
  // Date is the first observed alert, not an inferred historical stockout date.
  const known=[safeNum(previous[id]),safeNum(seen[id]?.at)].filter(at=>at>0&&at<=now);
  row.firstSeenAt=next[id]=known.length?Math.min(...known):now;
 }
 if(JSON.stringify(next)!==JSON.stringify(previous))writeLocalMap(RECOUNT_FIRST_SEEN_KEY,next);
 return rows;
}
function sortedRecountRows(rows,sort=recountSort()){
 const direction=sort.direction==='asc'?1:-1;
 const name=(a,b)=>String(a.p.name||'').localeCompare(String(b.p.name||''),'ru',{numeric:true,sensitivity:'base'});
 return rows.slice().sort((a,b)=>{
  const diff=sort.key==='name'?name(a,b):sort.key==='qty'?a.free-b.free:a.firstSeenAt-b.firstSeenAt;
  return direction*diff||name(a,b)||String(a.p.id).localeCompare(String(b.p.id));
 });
}
function recountSortTools(){
 const {key,direction}=recountSort(),asc=direction==='asc';
 const title=key==='date'?(asc?'Старые сначала':'Новые сначала'):key==='name'?(asc?'А → Я':'Я → А'):(asc?'Меньше сначала':'Больше сначала');
 return '<div class="count-sort-tools"><select aria-label="Сортировка пересчёта" title="По дате первого обнаружения или свободному количеству в продаже" onchange="setRecountSort(this.value)">'+recountSortOptions.map(([value,label])=>'<option value="'+value+'"'+(key===value?' selected':'')+'>'+label+'</option>').join('')+'</select><button type="button" class="btn" aria-label="'+title+'; изменить направление" title="'+title+'" onclick="toggleRecountSortDirection()">'+(asc?'↑':'↓')+'</button></div>';
}
window.setRecountSort=function(key){
 if(!recountSortOptions.some(([value])=>value===key))return;
 writeLocalMap(RECOUNT_SORT_KEY,{key,direction:key==='date'?'desc':'asc'});
 window.openStockAlerts('recount');
};
window.toggleRecountSortDirection=function(){
 const sort=recountSort();writeLocalMap(RECOUNT_SORT_KEY,{key:sort.key,direction:sort.direction==='asc'?'desc':'asc'});
 window.openStockAlerts('recount');
};
function recountWarehouseKey(p){if(!p)return '';return typeof productWarehouseKey==='function'?productWarehouseKey(p):String(p?.stockWarehouseKey||(String(p?.id||'').startsWith('inferno:')?'inferno':'main'))}
function recountCandidates(){return (state.products||[]).filter(p=>p&&p.kind!=='variant-group'&&!isBundle(p)&&(typeof warehousePlacementActive!=='function'||warehousePlacementActive(p))&&!(typeof isLegacyVariantRow==='function'&&isLegacyVariantRow(p)))}
function recountWarehouses(){return typeof productWarehouses==='function'?productWarehouses():[{key:'main',name:'Основной'},{key:'inferno',name:'Инферно'}]}
function recountWarehouseEnabled(key){return readSharedMap(RECOUNT_WAREHOUSE_SETTINGS_KEY)[key]!==false}
window.openRecountWarehouseSettings=function(){
 const warehouses=recountWarehouses();
 showSheet('<h3>Настройки пересчёта</h3><div class="muted" style="margin-bottom:12px">Уведомлять о пересчёте на выбранных складах. История и остатки не изменятся.</div><form onsubmit="event.preventDefault();saveRecountWarehouseSettings(this)">'+
 warehouses.map(w=>'<label class="item row" style="gap:12px;min-height:44px;cursor:pointer"><input type="checkbox" style="width:22px;height:22px;flex:none" data-recount-setting="'+escText(w.key)+'"'+(recountWarehouseEnabled(w.key)?' checked':'')+'><span class="grow">'+escText(w.name)+'</span></label>').join('')+
 `<div class="actions"><button type="button" class="btn" onclick="openStockAlerts('recount')">Назад</button><button type="submit" class="btn dark">Сохранить</button></div></form>`);
 const sheet=document.getElementById('sheet');if(sheet?.dataset)sheet.dataset.stockAlertPinned='1';
 recountSheetSnapshot=null;
};
window.saveRecountWarehouseSettings=function(form){
 if(!serverReady()||typeof requireWarehouseEditReady==='function'&&!requireWarehouseEditReady())return;
 const settings=sharedSettings();if(!settings)return;
 const current=readSharedMap(RECOUNT_WAREHOUSE_SETTINGS_KEY),next={...current},keys=new Set(recountWarehouses().map(w=>String(w.key)));
 let changed=false;
 for(const box of form.querySelectorAll('[data-recount-setting]')){
  const key=box.dataset.recountSetting;
  if(!keys.has(key)||box.checked===box.defaultChecked)continue;
  if(recountWarehouseEnabled(key)!==box.checked){next[key]=box.checked;changed=true}
 }
 if(changed){
  settings[RECOUNT_WAREHOUSE_SETTINGS_KEY]=next;
  if(typeof markWarehouseDirty==='function'&&typeof scheduleWarehouseSave==='function'){
   if(markWarehouseDirty()===false){settings[RECOUNT_WAREHOUSE_SETTINGS_KEY]=current;alert('Настройки не удалось сохранить. Повторите после подключения.');return;}
   scheduleWarehouseSave();
  }else save();
 }
 window.openStockAlerts('recount');
};
function recountWarehouseLabel(key){return recountWarehouses().find(w=>w.key===key)?.name||'Другой склад'}
function recountWarehouseMatches(key){return recountWarehouse==='all'||key===recountWarehouse}
function recountWarehouseTools(rows,history,view){
 const opts=[{key:'all',name:'Все склады'},...recountWarehouses().filter(w=>view==='recount-history'||recountWarehouseEnabled(w.key))];
 if(!opts.some(w=>w.key===recountWarehouse))recountWarehouse='all';
 return '<div class="count-warehouse-tools">'+opts.map(w=>{
  const count=(view==='recount-history'?history:rows).filter(r=>w.key==='all'||(r.warehouseKey||recountWarehouseKey(r.p||findProduct(r.productId)))===w.key).length;
  return `<button type="button" class="btn ${recountWarehouse===w.key?'dark':''}" aria-pressed="${recountWarehouse===w.key}" data-recount-warehouse="${escText(w.key)}" onclick="setRecountWarehouse('${encodedAlertArg(w.key)}','${view}')">${escText(w.name)} · ${count}</button>`;
 }).join('')+'</div>';
}
window.setRecountWarehouse=function(encoded,view='recount'){const key=decodeURIComponent(encoded);recountWarehouse=key==='all'||recountWarehouses().some(w=>w.key===key)?key:'all';window.openStockAlerts(view==='recount-history'?'recount-history':'recount')};
function countHistoryInRange(at,now=Date.now()){return Number.isFinite(Number(at))&&Number(at)>=now-COUNT_HISTORY_MS&&Number(at)<=now;}
function countHistoryVisible(r,now=Date.now()){const cutoff=safeNum(sharedSettings()?.[COUNT_HISTORY_RESET_KEY]);return countHistoryInRange(r?.at,now)&&(!cutoff||Number(r.at)>cutoff||safeNum(r.historyResetAt)>=cutoff)}
function countAckKey(pid,at){return 'ack:'+encodeURIComponent(String(pid))+':'+Number(at)}
function legacyCountHistory(snapshot,now=Date.now()){
 const out={};
 for(const [pid,record] of Object.entries(snapshot||{})){
  if(!record||record.kind==='inventory'||!countHistoryInRange(record.at,now))continue;
  out[countAckKey(pid,record.at)]={kind:'ack',productId:pid,name:String(record.name||findProduct(pid)?.name||'Товар больше не в каталоге'),at:Number(record.at),historyResetAt:record.resetAt,warehouseKey:record.warehouseKey,free:record.free,book:record.book,warehouse:record.warehouse,reserve:record.reserve,qty:record.qty};
 }
 return out;
}
function updateCountSettings(next,now=Date.now(),settingsOnly=false){
 const settings=sharedSettings();if(!settings)return false;
 const previousCounts=settings[COUNTED_KEY],previousHistory=settings[COUNT_HISTORY_KEY];
 const history={...legacyCountHistory(readSharedMap(COUNTED_KEY),now),...legacyCountHistory(next,now),...readSharedMap(COUNT_HISTORY_KEY)};
 settings[COUNT_HISTORY_KEY]=Object.fromEntries(Object.entries(history).filter(([,r])=>countHistoryInRange(r?.at,now)));
 settings[COUNTED_KEY]=next;
 if(settingsOnly&&typeof markWarehouseDirty==='function'&&typeof scheduleWarehouseSave==='function'){
  // A confirmation only changes the two settings maps, not warehouse entities.
  // The existing conflict-safe save queue captures them with any other edits.
  if(markWarehouseDirty()===false){settings[COUNTED_KEY]=previousCounts;settings[COUNT_HISTORY_KEY]=previousHistory;return false;}
  scheduleWarehouseSave();
 }else save();
 return true;
}
// A no-change warehouse count is an audit event, not a stock movement or a new lot.
// The caller saves it with the ordinary inventory operation, including multi-size counts.
window.recordWarehouseCountMatch=function(p,actual){
 const settings=state.settings||(state.settings={}),now=Date.now(),key='inventory:'+id();
 const history={...readSharedMap(COUNT_HISTORY_KEY),[key]:{kind:'inventory',productId:String(p.id),name:String(p.name||'')+(p.variantLabel?' · '+String(p.variantLabel):''),warehouseKey:recountWarehouseKey(p),at:now,historyResetAt:safeNum(settings[COUNT_HISTORY_RESET_KEY]),scope:'at_warehouse',before:actual,after:actual}};
 settings[COUNT_HISTORY_KEY]=Object.fromEntries(Object.entries(history).filter(([,r])=>countHistoryInRange(r?.at,now)));
 return key;
};
function countHistoryRows(now=Date.now()){
 const records={...legacyCountHistory(readSharedMap(COUNTED_KEY),now),...readSharedMap(COUNT_HISTORY_KEY)};
 const cloud=typeof warehouseLastCloudSnapshot!=='undefined'?warehouseLastCloudSnapshot:null;
 const confirmedMovements=new Set((cloud?.movements||[]).map(m=>String(m.id)));
 const confirmedHistory=cloud?.settings?.[COUNT_HISTORY_KEY]||{};
 const rows=[];
 for(const [key,r] of Object.entries(records)){
  if(!r||!countHistoryVisible(r,now)||!['ack','inventory'].includes(r.kind))continue;
  const legacy=cloud?.settings?.[COUNTED_KEY]?.[r.productId];
  const pending=!!cloud&&!confirmedHistory[key]&&!(r.kind==='ack'&&Number(legacy?.at)===Number(r.at));
  rows.push({...r,key,pending});
 }
 const seen=new Set();
 for(const m of (typeof visibleWarehouseMovements==='function'?visibleWarehouseMovements(state.movements):state.movements||[])){
  if(m?.type!=='инвентаризация'||!m.id||!countHistoryVisible({at:m.date},now)||seen.has(String(m.id)))continue;
  seen.add(String(m.id));
  const balance=m.stockBalance,match=String(m.extra||'').match(/было\s+(\d+)\s*,\s*стало\s+(\d+)/i);
  const legacyMatch=match&&Number(match[2])-Number(match[1])===Number(m.qty);
  const valid=Number.isSafeInteger(balance?.before)&&balance.before>=0&&Number.isSafeInteger(balance?.after)&&balance.after>=0&&balance.after-balance.before===Number(m.qty);
  rows.push({key:'movement:'+m.id,kind:'inventory',productId:String(m.productId),name:String(m.countProductName||findProduct(m.productId)?.name||'Товар больше не в каталоге'),warehouseKey:m.warehouseKey||recountWarehouseKey(findProduct(m.productId)),at:Number(m.date),scope:m.stockScope==='at_warehouse'||balance?.scope==='at_warehouse'?'at_warehouse':'sale',before:valid?balance.before:legacyMatch?Number(match[1]):null,after:valid?balance.after:legacyMatch?Number(match[2]):null,delta:Number(m.qty),pending:!!cloud&&!confirmedMovements.has(String(m.id))});
 }
 return rows.sort((a,b)=>Number(b.at)-Number(a.at)||String(b.key).localeCompare(String(a.key)));
}
function countHistoryEditable(r){
 const p=findProduct(r.productId);
 return !r.pending&&!!p&&p.kind!=='variant-group'&&!isBundle(p)&&
  (!r.warehouseKey||recountWarehouseKey(p)===r.warehouseKey)&&
  (typeof warehousePlacementActive!=='function'||warehousePlacementActive(p))&&
  !(typeof isLegacyVariantRow==='function'&&isLegacyVariantRow(p));
}
window.editCountHistory=function(encodedKey){
 const key=decodeURIComponent(encodedKey),row=countHistoryRows().find(r=>r.key===key);
 if(!row||!countHistoryEditable(row))return alert('Запись или товар больше недоступны для изменения.');
 window.openStockAlertProduct(String(row.productId),'recount-history',row.scope==='at_warehouse'?'at_warehouse':'sale');
};
function countHistoryCard(r){
 const at=new Date(Number(r.at)).toLocaleString('ru-RU',{timeZone:'Asia/Almaty',day:'2-digit',month:'2-digit',hour:'2-digit',minute:'2-digit'});
 const qty=v=>v===null||v===undefined||!Number.isFinite(Number(v))?'—':Number(v).toLocaleString('ru-RU');
 const ack=r.kind==='ack',delta=ack?0:(r.before!=null&&r.after!=null?Number(r.after)-Number(r.before):Number(r.delta));
 const label=ack?'Посчитал · без изменения остатка':r.scope==='at_warehouse'?'Инвентаризация · на складе':'Инвентаризация · в продаже';
 const numbers=ack?(r.book!=null?'По учёту '+qty(r.book)+' · на складе '+qty(r.warehouse)+' · резерв '+qty(r.reserve)+' · ':'')+'Свободно '+qty(r.free)+' шт.':(r.before!=null&&r.after!=null?qty(r.before)+' → '+qty(r.after)+' шт.': 'Изменение остатка')+(Number.isFinite(delta)?' · '+(delta>0?'+':'')+qty(delta)+' шт.':'');
 return '<div class="item count-history-card"'+countSearchAttrs(r)+'><div class="count-history-head"><b>'+escText(r.name||findProduct(r.productId)?.name||'Товар больше не в каталоге')+'</b><span>'+escText(at)+'</span></div><div class="muted">'+label+(r.pending?' · ожидает сохранения':'')+'</div><div class="count-history-foot"><span>'+escText(numbers)+'</span>'+(countHistoryEditable(r)?'<button type="button" class="btn" onclick="editCountHistory(\''+encodedAlertArg(r.key)+'\')">Изменить</button>':'')+'</div></div>';
}

// The recount is an inventory check of goods already on sale, not of unreleased receipts.
function recountSaleFree(book,reserve){return Math.max(0,book-reserve)}
function validRecountConfirmation(record,warehouseKey,lastPurchase=0){
 return !!record&&Number.isFinite(Number(record.at))&&Number(record.at)>lastPurchase
  &&(!record.warehouseKey||record.warehouseKey===warehouseKey);
}
// The real inventory movement already records history. Save its recount
// acknowledgement in the same warehouse transaction, not a duplicate event.
window.recordCompletedSaleRecount=function(p,at){
 const view=document.getElementById('sheet')?.dataset?.stockAlertInventoryReturn;
 if(!['recount','recount-history'].includes(view)||!p)return;
 const settings=sharedSettings();if(!settings)return;
 const done=readSharedMap(COUNTED_KEY),now=Number(at)||Date.now(),pid=String(p.id);
 const history={...legacyCountHistory(done,now),...readSharedMap(COUNT_HISTORY_KEY)};
 settings[COUNT_HISTORY_KEY]=Object.fromEntries(Object.entries(history).filter(([,r])=>countHistoryInRange(r?.at,now)));
 const book=Math.max(0,safeNum(p.stock)),reserve=activeReserved(p);
 settings[COUNTED_KEY]={...done,[pid]:{kind:'inventory',at:now,resetAt:safeNum(settings[COUNT_RESET_KEY]),
  name:String(p.name||'')+(p.variantLabel?' · '+String(p.variantLabel):''),book,warehouse:atWarehouse(pid),
  reserve,free:recountSaleFree(book,reserve),warehouseKey:recountWarehouseKey(p)}};
};
// Recover already performed counts after the last explicit reset for the
// entire catalog. History display can be limited to 7 days; acknowledgement
// itself does not expire with time or forecast changes. A real new purchase
// in sale stock starts a separate count cycle.
function recoverableRecountHistory(now,resetAt){
 const restored=new Map(),historyResetAt=safeNum(sharedSettings()?.[COUNT_HISTORY_RESET_KEY]),cutoff=resetAt||historyResetAt;
 const add=(id,record)=>{
  if(!id||!Number.isFinite(Number(record.at))||Number(record.at)<=0||Number(record.at)>now)return;
  if(cutoff&&Number(record.at)<=cutoff&&safeNum(record.resetAt)<cutoff)return;
  if(Number(record.at)>Number(restored.get(id)?.at||0))restored.set(id,record);
 };
 for(const row of Object.values(readSharedMap(COUNT_HISTORY_KEY))){
  if(row?.kind!=='ack'||!row.productId)continue;
  add(String(row.productId),{at:Number(row.at),resetAt:safeNum(row.historyResetAt),name:row.name,
   book:row.book,warehouse:row.warehouse,reserve:row.reserve,free:row.free,qty:row.qty,warehouseKey:row.warehouseKey});
 }
 for(const movement of state.movements||[]){
  if(movement?.type!=='инвентаризация'||!movement.productId||movement.stockScope==='at_warehouse'||movement.stockBalance?.scope==='at_warehouse')continue;
  const at=Number(movement.date);
  // If there has never been a recorded reset, do not treat years of
  // unrelated archived inventory as this review session.
  if(cutoff?at<=cutoff:at<now-COUNT_HISTORY_MS)continue;
  const id=String(movement.productId),p=findProduct(id);
  if(!p)continue;
  add(id,{kind:'inventory',at,resetAt:cutoff,name:String(movement.countProductName||p.name||''),
   warehouseKey:movement.warehouseKey||recountWarehouseKey(p)});
 }
 return restored;
}
// The existing physical ledger is the durable boundary of a new batch.
// An arrival on the unreleased warehouse, a customer return, a count
// correction, a reservation change or a virtual FBO-in entry is not a new
// purchase in this sale inventory. The movement date works even if the app
// was not opened between receiving the batch and its later depletion.
function recountPurchaseReceipts(now){
 const latest=new Map(),productsById=new Map((state.products||[]).filter(Boolean).map(p=>[String(p.id),p]));
 for(const m of state.movements||[]){
  if(String(m?.type||'').toLowerCase()!=='приход'||!m.productId||!(Number(m.qty)>0))continue;
  if(m.stockScope==='at_warehouse'||m.stockBalance?.scope==='at_warehouse')continue;
  if(String(m.id||'').startsWith('fbo-in-')||/со склада для отправки/i.test(String(m.extra||'')))continue;
  const at=Number(m.date);if(!Number.isFinite(at)||at<=0||at>now)continue;
  const pid=String(m.productId),p=productsById.get(pid);
  if(!p)continue;
  const key=JSON.stringify([pid,m.warehouseKey||recountWarehouseKey(p)]);
  if(at>safeNum(latest.get(key)))latest.set(key,at);
 }
 return latest;
}
function recountRows(){
 const now=Date.now();
 if(!serverReady()||typeof homeOrdersSettled!=='undefined'&&!homeOrdersSettled)return [];
 const cover=purchaseCoverDays(),demand=purchaseDemandByProduct(cover),held=new Map(),supplies=new Map(),parts=new Map(),rows=[];
 const add=(map,id,n)=>{if(id&&n>0)map.set(String(id),(map.get(String(id))||0)+n)};
 for(const p of state.products||[])if(isBundle(p))parts.set(String(p.id),bundleComponents(p));
 function units(map,id,qty){
  const components=parts.get(String(id));
  if(components){for(const c of components)add(map,c.productId,qty*c.qty)}
  else add(map,id,qty);
 }
 for(const r of state.reservations||[])if(r.active)units(held,r.productId,safeNum(r.qty));
 for(const lot of state.purchases||[])add(supplies,lot.productId,purchaseWarehouseQty(lot));
 const done=readSharedMap(COUNTED_KEY),resetAt=safeNum(sharedSettings()?.[COUNT_RESET_KEY]),next={...done};
 const restored=recoverableRecountHistory(now,resetAt),receipts=recountPurchaseReceipts(now);
 let changed=false;
 // A count restored from an older device must not undo a newer explicit reset.
 if(resetAt>0)for(const [id,record] of Object.entries(done)){
  if(safeNum(record?.at)<=resetAt&&safeNum(record?.resetAt)<resetAt){delete next[id];changed=true}
 }
 for(const p of recountCandidates()){
  const warehouseKey=recountWarehouseKey(p);
  if(!recountWarehouseEnabled(warehouseKey))continue;
  const id=String(p.id),forecast=purchaseForecast(p,demand,cover);
  if(!forecast)continue;
  const qty=forecast.required(RECOUNT_HORIZON_DAYS);
  const book=Math.max(0,safeNum(p.stock)),warehouse=supplies.get(id)||0,reserve=held.get(id)||0;
  const free=recountSaleFree(book,reserve);
  const record=next[id],candidate=restored.get(id);
  const lastPurchase=safeNum(receipts.get(JSON.stringify([id,warehouseKey])));
  let valid=validRecountConfirmation(record,warehouseKey,lastPurchase);
  if(!valid&&validRecountConfirmation(candidate,warehouseKey,lastPurchase)){
   // Restore the original timestamp and existing identity; do not create
   // another count event, movement or stock adjustment.
   next[id]={...candidate,warehouseKey};valid=true;changed=true;
  }
  if(free>RECOUNT_MIN_STOCK&&free>=qty)continue;
  if(valid)continue;
  rows.push({p,warehouseKey,qty,free,book,warehouse,reserve,lastPurchase,days:forecast.stockDays(free),alertId:'recount:'+id+':'+(free?'low':'zero')});
 }
 if(changed)updateCountSettings(next,now);
 return recountFirstSeen(rows,now).sort((a,b)=>a.days-b.days||b.qty-a.qty||a.free-b.free);
}
function recountCard(x){
 const pid=encodedAlertArg(x.p.id),days=x.free===0?'Нет запаса':x.free>=x.qty?x.free+' шт.':x.days<0.1?'< 0,1 дня':Number(x.days.toFixed(1)).toLocaleString('ru-RU')+' дн.';
 return `<div class="item stock-alert-card release-compact" data-recount-id="${escText(String(x.p.id))}"${countSearchAttrs(x)} style="cursor:default;border-left-color:${x.free?'#cf8000':'#c62828'}">
 <div class="release-title" style="justify-content:space-between;cursor:default"><span>${escText(x.p.name)}${typeof productWarehouses==='function'&&recountWarehouse==='all'?'<small class="muted" style="display:block;font-weight:400">'+escText(recountWarehouseLabel(x.warehouseKey))+'</small>':''}</span><b style="white-space:nowrap;color:${x.free?'#915500':'#b22121'}">${days}</b></div>
 <div class="release-stats"><span>По учёту <b>${x.book} шт.</b></span><span>На складе <b>${x.warehouse} шт.</b></span>
 <span>В резерве <b>${x.reserve} шт.</b></span><span>Нужно на 7 дн. <b>${x.qty} шт.</b></span>
 <span>Свободно <b>${x.free} шт.</b></span><span>Не хватает <b>${Math.max(0,x.qty-x.free)} шт.</b></span></div>
 <div class="actions"><button class="btn" onclick="openStockAlertProduct(decodeURIComponent('${pid}'),'recount')">Пересчитать</button>
 <button class="btn dark" onclick="confirmWeekCount('${pid}',${x.book},${x.warehouse},${x.reserve},this)">Посчитал</button></div></div>`;
}
window.resetWeekCounts=function(){
 if(!serverReady()||typeof homeOrdersSettled!=='undefined'&&!homeOrdersSettled||typeof requireWarehouseEditReady==='function'&&!requireWarehouseEditReady())return;
 const settings=sharedSettings();if(!settings)return;
 const now=Date.now();
 settings[COUNT_RESET_KEY]=Math.max(now,safeNum(settings[COUNT_RESET_KEY])+1);
 // Begin a new visible history session without deleting accounting movements or pending audit records.
 settings[COUNT_HISTORY_RESET_KEY]=Math.max(settings[COUNT_RESET_KEY],safeNum(settings[COUNT_HISTORY_RESET_KEY])+1);
 updateCountSettings({},now);
 window.openStockAlerts('recount');
};
function countAckRecord(x,now=Date.now()){
 return {at:now,resetAt:safeNum(sharedSettings()?.[COUNT_RESET_KEY]),name:String(x.p.name||'')+(x.p.variantLabel?' · '+String(x.p.variantLabel):''),
  book:x.book,warehouse:x.warehouse,reserve:x.reserve,free:x.free,qty:x.qty,warehouseKey:x.warehouseKey};
}
function updateRecountSheetAfterCount(id,card,added){
 const snapshot=recountSheetSnapshot,sheet=snapshot.sheet;
 const row=snapshot.rows.find(r=>String(r.p.id)===id);
 snapshot.rows=snapshot.rows.filter(r=>String(r.p.id)!==id);
 if(added)snapshot.history.push({productId:id,warehouseKey:row.warehouseKey});
 card.remove();
 const total=sheet.querySelector('[data-recount-total]');
 if(total)total.textContent='Пересчёт · '+snapshot.rows.length;
 for(const button of sheet.querySelectorAll('[data-recount-warehouse]')){
  const key=button.dataset.recountWarehouse,n=snapshot.rows.filter(r=>key==='all'||r.warehouseKey===key).length;
  button.textContent=(key==='all'?'Все склады':recountWarehouseLabel(key))+' · '+n;
 }
 const history=sheet.querySelector('.count-history-nav');
 if(history)history.textContent='История за 7 дней · '+snapshot.history.filter(r=>recountWarehouseMatches(r.warehouseKey||recountWarehouseKey(findProduct(r.productId)))).length;
 const empty=sheet.querySelector('#countSearchEmpty');
 if(empty){
  const left=snapshot.rows.some(r=>recountWarehouseMatches(r.warehouseKey));
  empty.textContent=left?'Товары не найдены.':'Нет товаров для пересчёта.';
  empty.hidden=left&&[...sheet.querySelectorAll('[data-count-search]')].some(r=>!r.hidden);
 }
 // Update the other notification/bell calculations once after a batch of taps.
 if(recountBellTimer!==null)clearTimeout(recountBellTimer);
 recountBellTimer=setTimeout(()=>{recountBellTimer=null;paintBell(recountSheetSnapshot===snapshot?snapshot.rows:undefined);},600);
}
function fastRecountConfirmation(id,book,reserve,button){
 const sheet=document.getElementById('sheet'),card=button?.closest?.('[data-recount-id]'),snapshot=recountSheetSnapshot;
 if(!snapshot||snapshot.sheet!==sheet||!card||!sheet?.contains(card)||card.dataset.recountId!==id)return false;
 const row=snapshot.rows.find(r=>String(r.p.id)===id);
 if(!row)return true; // a repeated tap cannot create another history row
 const now=Date.now(),resetAt=safeNum(sharedSettings()?.[COUNT_RESET_KEY]),p=(state.products||[]).find(item=>String(item?.id)===id);
 const warehouseKey=recountWarehouseKey(p),lastPurchase=safeNum(recountPurchaseReceipts(now).get(JSON.stringify([id,warehouseKey])));
 if(!recountWarehouseEnabled(warehouseKey)){window.openStockAlerts('recount');return true;}
 const record=readSharedMap(COUNTED_KEY)[id];
 if(validRecountConfirmation(record,warehouseKey,lastPurchase)&&(safeNum(record.at)>resetAt||safeNum(record.resetAt)>=resetAt)){
  updateRecountSheetAfterCount(id,card,false);return true;
 }
 // Compare the actual current sale stock, reserve, warehouse identity and
 // purchase cycle with the rendered row; only the demand forecast is reused.
 if(!p||!recountCandidates().includes(p)||warehouseKey!==row.warehouseKey||resetAt!==snapshot.resetAt||lastPurchase!==row.lastPurchase
  ||Math.max(0,safeNum(p.stock))!==book||activeReserved(p)!==reserve){
  window.openStockAlerts('recount');alert('Остаток изменился. Проверьте количество ещё раз.');return true;
 }
 const warehouse=(state.purchases||[]).reduce((sum,lot)=>sum+(String(lot.productId)===id?purchaseWarehouseQty(lot):0),0);
 const x={...row,p,book,reserve,warehouse,free:recountSaleFree(book,reserve),warehouseKey};
 if(updateCountSettings({...readSharedMap(COUNTED_KEY),[id]:countAckRecord(x,now)},now,true)){
  updateRecountSheetAfterCount(id,card,true);
 }else alert('Отметку не удалось сохранить. Повторите после подключения.');
 return true;
}
window.confirmWeekCount=function(encoded,book,warehouse,reserve,button){
 if(!serverReady()||typeof requireWarehouseEditReady==='function'&&!requireWarehouseEditReady())return;
 const id=decodeURIComponent(encoded);
 if(button?.isConnected===false)return;
 if(button&&fastRecountConfirmation(id,book,reserve,button))return;
 const x=recountRows().find(r=>String(r.p.id)===id);
 if(!x&&readSharedMap(COUNTED_KEY)[id])return;
 if(!x||x.book!==book||x.reserve!==reserve){
  window.openStockAlerts('recount');return alert('Остаток изменился. Проверьте количество ещё раз.');
 }
 updateCountSettings({...readSharedMap(COUNTED_KEY),[id]:countAckRecord(x)});
 window.openStockAlerts('recount');
};
function paintBell(counts){const btn=ensureBell();if(!btn||!serverReady()||typeof homeOrdersSettled!=='undefined'&&!homeOrdersSettled)return;const active=activeAlerts();newestAlerts(active);active.push(...(Array.isArray(counts)?counts:recountRows()));forgetResolvedAlerts(active);window.renderPackagingAlerts?.();const pack=window.packagingAlertRows?.()||[],packUnread=pack.filter(r=>!r.acknowledged).length,unread=unreadAlerts(active),badge=document.getElementById('stockAlertCount'),label=active.length+pack.length?`Уведомления: ${active.length+pack.length}, новых: ${unread.length+packUnread}. Нажмите, чтобы просмотреть.`:'Нет активных уведомлений';if(badge){badge.textContent=String(unread.length+packUnread);badge.hidden=!(unread.length+packUnread)}btn.title=label;btn.setAttribute('aria-label',label);btn.style.display='inline-flex';const sig=[...unread.map(alertIdentity),...pack.filter(r=>!r.acknowledged).map(r=>'packaging:'+r.p.id)].join('|');if(sig!==lastSignature){const hadPrevious=lastSignature!==null;lastSignature=sig;if(hadPrevious&&(unread.length+packUnread))btn.animate?.([{transform:'scale(1)'},{transform:'scale(1.08)'},{transform:'scale(1)'}],{duration:260})}}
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
 const counts=recountRows(),isCount=view==='recount',isHistory=view==='recount-history',isPackaging=view==='packaging',pack=window.packagingAlertRows?.()||[];
 if(!isHidden&&!isHistory&&!isPackaging)acknowledgeAlerts(isCount?counts.filter(r=>recountWarehouseMatches(r.warehouseKey)):alerts);paintBell(counts);
 const tabs=`<div style="display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:4px;margin-bottom:10px">`+
 [['active','Активные',alerts.length],['recount','Пересчёт',counts.length],['hidden','Скрытые',hidden.length],['packaging','Упаковка',pack.length]].map(([key,title,n])=>
 `<button type="button" class="btn ${view===key||isHistory&&key==='recount'?'dark':''}"${key==='recount'?' data-recount-total':''} style="min-width:0;padding:7px 2px;font-size:12px;min-height:40px;line-height:1.25" onclick="openStockAlerts('${key}')">${title} · ${n}</button>`).join('')+'</div>';
 const history=isCount||isHistory?countHistoryRows():[];
 const warehouseTools=isCount||isHistory?recountWarehouseTools(counts,history,view):'';
 const visibleCounts=isCount?sortedRecountRows(counts.filter(r=>recountWarehouseMatches(r.warehouseKey))):[];
 const visibleHistory=history.filter(r=>recountWarehouseMatches(r.warehouseKey||recountWarehouseKey(findProduct(r.productId))));
 const historyButton=isCount||isHistory?'<button type="button" class="btn full count-history-nav" onclick="openStockAlerts(\''+(isHistory?'recount':'recount-history')+'\')">'+(isHistory?'← К пересчёту':'История за 7 дней · '+visibleHistory.length)+'</button>':'';
 const historyNav=isCount?'<div class="count-recount-tools">'+historyButton+'<button type="button" class="btn" onclick="resetWeekCounts()">Сброс'+(recountWarehouse==='all'?'':' всех')+'</button><button type="button" class="btn" aria-label="Настройки пересчёта" title="Настройки пересчёта" onclick="openRecountWarehouseSettings()">⚙</button></div>':historyButton;
 const body=isPackaging?(window.packagingAlertPanel?.()||''):isHistory?visibleHistory.map(countHistoryCard).join(''):isCount?visibleCounts.map(recountCard).join(''):isHidden?hidden.map(x=>`<div class="item row" style="margin-top:8px"><div class="grow"><b>${escText(x.name)}</b><div class="muted">${x.kind==='purchase-realized'?'Поставка полностью продана':x.kind==='reserve-restock'?'Товар поступил · есть заказы в резерве':'Выставить со склада'}${x.current?'':' · сейчас не требуется'}</div></div><button type="button" class="btn" onclick="restoreHiddenStockAlert('${encodedAlertArg(x.id)}')">Вернуть</button></div>`).join(''):alerts.map(alertCard).join('')+(alerts.some(x=>!x.kind)?releaseToolbar():'');
 const searchable=isCount||isHistory,searchRows=isCount?visibleCounts:visibleHistory;
 const searchResults=(isCount||searchable&&searchRows.length)?'<div class="empty" id="countSearchEmpty"'+(searchRows.some(row=>countSearchMatches(countSearchHay(row)))?' hidden':'')+'>'+(isCount&&!searchRows.length?(recountWarehouses().every(w=>!recountWarehouseEnabled(w.key))?'Уведомления пересчёта отключены для всех складов.':'Нет товаров для пересчёта.'):'Товары не найдены.')+'</div>':'';
 showSheet('<h3>Уведомления</h3>'+tabs+warehouseTools+historyNav+(isCount?recountSortTools():'')+(searchable?countSearchTools():'')+(isCount?body:body||`<div class="empty">${isHistory?'За последние 7 дней нет сохранённых пересчётов.':isHidden?'Скрытых предупреждений нет.':'Сейчас нет активных предупреждений.'}</div>`)+searchResults);
 const sheet=document.getElementById('sheet');if(sheet?.dataset){if(isCount||isHistory)sheet.dataset.stockAlertPinned='1';else delete sheet.dataset.stockAlertPinned;}
 recountSheetSnapshot=isCount&&sheet?{sheet,rows:counts.slice(),history:history.slice(),resetAt:safeNum(sharedSettings()?.[COUNT_RESET_KEY])}:null;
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
window.openStockAlertProduct=function(pid,returnView='active',scope=''){
 if(!serverReady())return alert('Дождитесь статуса «онлайн», чтобы безопасно начать инвентаризацию.');
 if(typeof requireWarehouseEditReady==='function'&&!requireWarehouseEditReady())return;
 if(!findProduct(pid))return;
 // Replace only the notification sheet; don't navigate to Products.
 if(typeof inventoryForm==='function')showSheet(inventoryForm(pid,returnView==='recount-history'&&scope==='at_warehouse'?'at_warehouse':'sale'));
 else openModal('inventory',pid);
 const sheet=document.getElementById('sheet');
 if(!sheet||!document.getElementById('iq')&&!document.getElementById('sizeInventorySave'))return;
 sheet.dataset.stockAlertInventoryReturn=['recount','recount-history'].includes(returnView)?returnView:'active';
 if(returnView==='recount'||returnView==='recount-history')sheet.dataset.stockAlertPinned='1';
 if(scope!=='at_warehouse')decorateInventory(pid);
};
window.finishStockAlertInventory=function(button){
 const sheet=document.getElementById('sheet'),view=sheet?.dataset?.stockAlertInventoryReturn;
 if(!view||!button?.isConnected||!document.getElementById('modal')?.classList.contains('open')||!sheet.contains(button))return false;
 delete sheet.dataset.stockAlertInventoryReturn;
 render();
 window.openStockAlerts(view);
 return true;
};
window.openStockAlertWarehouse=function(pid){if(!serverReady())return alert('Дождитесь статуса «онлайн».');closeModal();focusProduct(pid);setTimeout(()=>openProductWarehouseRelease(pid),120)};
function refreshPurchaseAlerts(){if(serverReady())window.refreshPurchaseRealization?.().then(changed=>{if(changed)paintBell()})}
window.paintPackagingBell=paintBell;
function start(){migrateLegacyHidden();ensureBell();paintBell();refreshPurchaseAlerts();setInterval(()=>{migrateLegacyHidden();paintBell();refreshPurchaseAlerts()},30000);document.addEventListener('visibilitychange',()=>{if(document.visibilityState==='visible'){setTimeout(paintBell,300);refreshPurchaseAlerts()}});window.addEventListener('focus',()=>{setTimeout(paintBell,300);refreshPurchaseAlerts()})}
if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',start,{once:true});else start();setTimeout(paintBell,1800);setTimeout(paintBell,5000);
})();
