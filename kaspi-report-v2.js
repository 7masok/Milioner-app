function storeProfitSortSpec(){if(storeProfitSortSpec.current)return {...storeProfitSortSpec.current};try{const saved=JSON.parse(localStorage.getItem('milioner_store_profit_sort_v1')||'null');return {metric:saved?.metric==='unit'?'unit':'total',direction:saved?.direction==='asc'?'asc':'desc'}}catch{return {metric:'total',direction:'desc'}}}
function storeProfitSortControls(){const spec=storeProfitSortSpec();return '<div class="row" style="gap:6px;margin:8px 0" data-store-profit-sort><button type="button" class="btn grow '+(spec.metric==='total'?'dark':'')+'" data-store-profit-metric="total" aria-pressed="'+(spec.metric==='total')+'" onclick="setStoreProfitSort(\'total\')">Общая прибыль</button><button type="button" class="btn grow '+(spec.metric==='unit'?'dark':'')+'" data-store-profit-metric="unit" aria-pressed="'+(spec.metric==='unit')+'" onclick="setStoreProfitSort(\'unit\')">За штуку</button><button type="button" class="btn" data-store-profit-direction onclick="setStoreProfitSort(\'direction\')" aria-label="'+(spec.direction==='asc'?'От меньшей прибыли к большей':'От большей прибыли к меньшей')+'">'+(spec.direction==='asc'?'↑':'↓')+'</button></div>'}
function compareStoreProfitRows(a,b,spec){const value=row=>{const raw=spec.metric==='unit'?row.dataset.unitProfit:row.dataset.totalProfit;return raw!==''&&raw!==undefined&&raw!==null&&Number.isFinite(Number(raw))?Number(raw):null},av=value(a),bv=value(b);if(av===null||bv===null){if(av!==bv)return av===null?1:-1}else if(av!==bv)return (spec.direction==='asc'?1:-1)*(av-bv);return String(a.dataset.productName||'').localeCompare(String(b.dataset.productName||''),'ru',{numeric:true})||Number(a.dataset.profitRow)-Number(b.dataset.profitRow)}
function sortStoreProfitRows(){const root=document.querySelector('[data-report-profit-products]');if(!root)return;const spec=storeProfitSortSpec(),rows=[...root.querySelectorAll('[data-profit-row]')].sort((a,b)=>compareStoreProfitRows(a,b,spec));rows.forEach((row,i)=>{root.appendChild(row);const rank=row.querySelector('[data-profit-rank]');if(rank)rank.textContent=(i+1)+'. '});for(const button of document.querySelectorAll('[data-store-profit-metric]')){const active=button.dataset.storeProfitMetric===spec.metric;button.classList.toggle('dark',active);button.setAttribute('aria-pressed',String(active))}const arrow=document.querySelector('[data-store-profit-direction]');if(arrow){arrow.textContent=spec.direction==='asc'?'↑':'↓';arrow.setAttribute('aria-label',spec.direction==='asc'?'От меньшей прибыли к большей':'От большей прибыли к меньшей')}}
function setStoreProfitSort(choice){const spec=storeProfitSortSpec();if(choice==='direction')spec.direction=spec.direction==='asc'?'desc':'asc';else if(['total','unit'].includes(choice))spec.metric=choice;else return;storeProfitSortSpec.current={...spec};try{localStorage.setItem('milioner_store_profit_sort_v1',JSON.stringify(spec))}catch{}sortStoreProfitRows()}
function reportConfidenceNote(market,models=[]){let el=document.getElementById('reportConfidence');if(!el){el=document.createElement('div');el.id='reportConfidence';el.className='link-note';document.getElementById('mpReport')?.before(el);}const missing=models.some(x=>!x.financeAvailable),costMissing=models.some(x=>!x.complete),stale=models.some(x=>x.sync&&Number(x.sync.financeOk)!==1);el.textContent=(market==='Kaspi'||market==='all'?'Kaspi: расходы по расчётным ставкам, прибыль ориентировочная. ':'')+(missing?'Не по всем магазинам получен финансовый отчёт: общая прибыль не определена. ':'')+(costMissing?'Часть себестоимости не определена. ':'')+(stale?'WB: последнее обновление финансов не удалось. ':'')+(['WB','WB2','all'].includes(market)?'Финансовые даты WB — по Москве. ':'')+'Учтены доступные расходы маркетплейсов, реклама и себестоимость. Налоги, аренда, зарплаты и прочие расходы бизнеса сюда не включены.';}
(function(){
window.kaspiAdOrderModel=kaspiAdOrderModel;
function kaspiAdOrderModel(snapshot,range){
  const {start,end}=explicitRangeBounds(range);
  const coverage=snapshot?.historyCoverage?.find(row=>row.market==='Kaspi');
  const historyIncomplete=!snapshot?.orders||snapshot.orders.length>=15000||!coverage||!(Number(coverage.from)>0)
    ||Number(coverage.from)>start||Math.max(coverage.to||0,coverage.liveTo||0)<end
    ||[...(coverage.gaps||[]),...(coverage.repairs||[])].some(gap=>gap.from<end&&gap.to>start);
  const rows=(snapshot?.orders||[]).filter(row=>row.market==='Kaspi'&&row.creationDate>=start&&row.creationDate<end);
  const groups=groupMarketplaceOrders(rows).filter(group=>!isCancelledOrder(group));
  const orders=groups.map(group=>({id:group.orderId,code:group.code,creationDate:group.creationDate,
    totalPrice:group.lines.reduce((sum,line)=>sum+lineTotal(line),0),
    deliveryCostForSeller:group.lines.reduce((sum,line)=>sum+Math.max(0,Number(line.sellerDeliveryCost)||0),0),
    lines:group.lines.filter(line=>!isPendingMarketplaceLine(line)).map(line=>({...line,
      productId:line.orderedProductId??line.productId,productName:line.orderedProductName??line.productName,
      quantity:line.orderedQty??qtyOf(line),totalPrice:lineTotal(line)}))}));
  const model=buildModel({orders},0,range,{groups:new Map(),saved:new Map()},true);
  const count=new Map();
  const byCode=new Map();
  for(const row of rows.filter(isCancelledOrder))for(const key of [row.code,row.orderId])if(key)byCode.set(String(key),null);
  for(const order of model.buyouts){
    for(const key of [order.code,order.id])if(key)byCode.set(String(key),order);
    for(const id of new Set(order.lines.map(line=>line.productId).filter(Boolean).map(String)))count.set(id,(count.get(id)||0)+1);
  }
  const orderHistoryIncomplete=historyIncomplete||orders.some(order=>!order.lines.length
    ||order.lines.some(line=>!(line.orderedProductId??line.productId)&&!localProduct(line)))
    ||Boolean(model.pendingOrders||model.rows.some(row=>!row.productId&&row.revenue!==0));
  const incomplete=historyIncomplete||Boolean(model.pendingOrders||model.adsDateMissing
    ||model.rows.some(row=>!row.productId&&(row.revenue!==0||row.ads>0)));
  // Accounting stays partial, but a dated, identified ad SKU without a warehouse
  // link is not a reason to suppress every other product's weekly decision.
  const unmatchedAds=model.rows.filter(row=>!row.productId&&row.ads>0).reduce((sum,row)=>sum+row.ads,0);
  const unmatchedAdRows=model.unmatchedAdRows||[];
  const globalReasons=[];
  if(orderHistoryIncomplete)globalReasons.push(historyIncomplete?'История заказов неполная':'Не определён состав или товар заказа');
  if(model.adsDateMissing)globalReasons.push('Расходы рекламы без разбивки по датам');
  if(unmatchedAds>0&&(unmatchedAdRows.some(row=>!row.sku||row.legacy)
    ||Math.abs(unmatchedAds-unmatchedAdRows.reduce((sum,row)=>sum+row.amount,0))>.005))
    globalReasons.push('Есть расходы рекламы без определённого артикула');
  return {products:model.rows.map(row=>({...row,orderCount:count.get(String(row.productId))||0})),byCode,
    automationIncomplete:globalReasons.length>0,automationIssues:{globalReasons,unmatchedAds,unmatchedAdRows},
    orderCount:orders.length,revenue:model.revenue,qty:model.qty,spend:model.ads,adsDateMissing:model.adsDateMissing,
    profit:model.unknownRevenue||model.pendingOrders?null:model.profit,historyIncomplete,incomplete,orderHistoryIncomplete};
}
window.loadKaspiCampaignFinance=async function(range){
  const snapshot=await loadKaspiOrders(0,{range});
  const model=buildModel(snapshot,0,range,null,true);
  return {
    historyIncomplete:snapshot.historyIncomplete,
    returns:snapshot.returns,
    buyouts:model?.buyouts || [],
    products:model?.rows || null,
    pendingOrders:model?.pendingOrders || 0,
    adsDateMissing:model?.adsDateMissing || 0,
  };
};
if(typeof state==='undefined')return;
window.__kaspiOnlyReportsReady=true;
const baseStats=marketplaceProductStats;
const baseSheet=renderMarketplaceReportSheet;
const orderCache=new Map(),wbModelCache=new Map(),kaspiBuiltCache=new Map(),ozonSummaryCache=new Map();
let renderSeq=0;
const REPORT_MARKET_UI_KEY='milioner_report_market_v1',REPORT_MARKETS=['all','Kaspi','WB','WB2','WB3','Ozon'];
if(window.WB3_ONLY)REPORT_MARKETS.splice(0,REPORT_MARKETS.length,'WB');
let reportMarket=(()=>{try{const saved=localStorage.getItem(REPORT_MARKET_UI_KEY);return REPORT_MARKETS.includes(saved)?saved:'all'}catch{return 'all'}})();
if(window.WB3_ONLY)reportMarket='WB';
state.settings.reportMarket=reportMarket;
// The report selection belongs to this browser, not to a warehouse snapshot.
// All report surfaces must read the same live choice as the active store tab.
window.getReportMarket=()=>window.unifiedWarehouseEnabled?(selectedStoreIds('reports').length===1?selectedStoreIds('reports')[0]:'all'):reportMarket;
const money=n=>new Intl.NumberFormat('ru-RU',{maximumFractionDigits:2}).format(Number(n)||0)+' ₸';
const cancelStatuses=new Set(['CANCELLED','CANCELLING','RETURNED','KASPI_DELIVERY_RETURN_REQUESTED']);
function rateForName(name){return /xinzuo/i.test(String(name||''))?11.542:14.5586}
function periodBounds(days){const raw=Number(days);if(raw===0)return reportCustomBounds();const d=new Date();d.setHours(0,0,0,0);const today=d.getTime();if(raw===-1)return{start:today-86400000,end:today};const n=Math.max(1,raw||1);return{start:today-(n-1)*86400000,end:today+86400000}}
function orderKey(o){return String(o?.id||o?.orderId||o?.code||'').trim()}
function isCancelledOrder(o){return cancelStatuses.has(String(o?.status||'').toUpperCase())}
function skuOf(line){return String(line?.merchantCode??line?.sku??'').trim()}
function qtyOf(line){return Math.max(0,Number(line?.quantity??line?.qty??0)||0)}
function lineTotal(line,qty=qtyOf(line)){const total=Math.max(0,Number(line?.totalPrice)||0);if(total>0)return total;const unit=Math.max(0,Number(line?.basePrice??line?.unitPrice)||0);return unit*qty}
function localProduct(line){if(line?.productId){const p=prod(String(line.productId));if(p)return p}const sku=skuOf(line);return sku?(state.products||[]).find(p=>String(p.kaspi||'').trim()===sku)||null:null}
function savedSalesMap(){const map=new Map();for(const s of(state.sales||[])){if(String(s.channel||'')!=='Kaspi'||!s.externalKey)continue;let k=String(s.externalKey);map.set(k,s);if(k.startsWith('Kaspi:')){k=k.slice(6);map.set(k,s)}}return map}
function cleanReportsDom(){const r=document.getElementById('reports');if(!r)return;const panel=[...r.querySelectorAll('.setting')].find(x=>x.querySelector('.integration-title b')?.textContent.trim()==='Реклама Kaspi');if(panel)panel.remove()}
function cacheKey(days){return Number(days)===0?'range:'+String(reportCustomFrom)+':'+String(reportCustomTo):String(Number(days))}
function explicitRangeBounds(range){if(!range?.from||!range?.to)return null;const start=Date.parse(String(range.from)+'T00:00:00+05:00'),end=Date.parse(String(range.to)+'T00:00:00+05:00')+86400000;return Number.isFinite(start)&&Number.isFinite(end)&&end>start?{start,end}:null}
function periodCacheKey(days,range=null){const b=explicitRangeBounds(range);return b?'range:'+String(range.from)+':'+String(range.to):cacheKey(days)}
function rememberOrderSnapshot(key,snapshot){orderCache.delete(key);orderCache.set(key,{at:Date.now(),data:snapshot});const ready=[...orderCache].filter(([,entry])=>entry.data).map(([id])=>id);while(ready.length>4)orderCache.delete(ready.shift())}
async function loadKaspiOrders(days,{force=false,range=null}={}){const key=periodCacheKey(days,range),old=orderCache.get(key);if(!force&&old?.data&&Date.now()-old.at<60000)return old.data;if(!force&&old?.promise)return old.promise;const promise=(async()=>{const explicit=explicitRangeBounds(range),{start,end}=explicit||periodBounds(days),query=explicit?('?days=0&from='+encodeURIComponent(start)+'&to='+encodeURIComponent(end)):(Number(days)===0?('?days=0&from='+encodeURIComponent(start)+'&to='+encodeURIComponent(end)):('?days='+encodeURIComponent(days)));const data=await apiJson(MILLIONER_API+'/api/kaspi-report-orders'+query);const seen=new Set(),orders=[];for(const o of(data.orders||[])){const id=orderKey(o);if(!id||seen.has(id))continue;seen.add(id);const ts=Number(o.completionDate)||0,status=String(o.status||'').toUpperCase();if(ts>=start&&ts<end&&status==='COMPLETED')orders.push(o)}const snap={orders,returns:Array.isArray(data.returns)?data.returns:[],source:data.source||'',warnings:data.warnings||[],historyIncomplete:Boolean(data.historyIncomplete),historyIncompleteDays:Array.isArray(data.historyIncompleteDays)?data.historyIncompleteDays:null,coverageFrom:data.coverageFrom||null,lastRefreshAt:data.lastRefreshAt||null,lastSuccessAt:data.lastSuccessAt||null,fetchedAt:Number(data.fetchedAt)||Date.now()};rememberOrderSnapshot(key,snap);return snap})().catch(e=>{orderCache.delete(key);throw e});orderCache.set(key,{at:Date.now(),promise});return promise}
function localOrderGroups(){const map=new Map();for(const g of groupMarketplaceOrders(state.kaspiOrderFeed||[])){for(const k of [String(g.orderId||''),String(g.code||'')].filter(Boolean))map.set(k,g)}return map}
function addRow(map,key,patch){let x=map.get(key);if(!x){x={productId:patch.productId||null,name:patch.name||'Товар Kaspi',qty:0,revenue:0,cost:0,deliveryExplicit:0,ads:0,unknownCost:false,unknownOrders:0};map.set(key,x)}x.qty+=Number(patch.qty)||0;x.revenue+=Number(patch.revenue)||0;x.cost+=Number(patch.cost)||0;x.deliveryExplicit+=Number(patch.deliveryExplicit)||0;x.unknownCost=x.unknownCost||!!patch.unknownCost;x.unknownOrders+=Number(patch.unknownOrders)||0;x.isReturn=x.isReturn||!!patch.isReturn;return x}
function kaspiBuyoutRows(buyouts,map){return buyouts.map(order=>{const lines=order.lines.map(line=>{const group=map.get(line.key),commission=line.revenue*rateForName(group.name)/100,kaspiPay=line.revenue*.0095,otherFees=line.revenue*.0008,pool=group.deliveryExplicit>0?group.deliveryExplicit:(group.revenue>0?Math.max(1,group.qty||group.unknownOrders||1)*57:0),share=group.deliveryExplicit>0?(Number(line.deliveryExplicit)||0)/group.deliveryExplicit:group.qty>0?(Number(line.qty)||0)/group.qty:(Number(line.unknownOrders)||0)/Math.max(1,group.unknownOrders),delivery=pool*share,fees=commission+kaspiPay+otherFees+delivery;return{...line,commission,kaspiPay,otherFees,delivery,fees,profit:line.revenue-(Number(line.cost)||0)-fees}}),totals=lines.reduce((a,line)=>{for(const key of ['qty','revenue','cost','fees','profit'])a[key]+=Number(line[key])||0;a.unknownCost=a.unknownCost||Boolean(line.unknownCost);return a},{qty:0,revenue:0,cost:0,fees:0,profit:0,unknownCost:!lines.length});return{...order,...totals,lines}}).sort((a,b)=>b.at-a.at||a.code.localeCompare(b.code,'ru'))}
function buildModel(snapshot,days,range=null,prepared=null,includeBuyouts=false){const buyouts=includeBuyouts?[]:null;let buyout=null;const record=(map,key,patch)=>{const row=addRow(map,key,patch);if(buyout)buyout.lines.push({...patch,key});return row};const groups=prepared?.groups||localOrderGroups(),saved=prepared?.saved||savedSalesMap(),map=new Map();let pendingOrders=0,pendingRevenue=0,totalOrders=0;for(const order of(snapshot.orders||[])){buyout=buyouts?{id:String(order.id||order.orderId||order.code||''),code:String(order.code||order.id||order.orderId||''),at:Number(order.completionDate)||0,lines:[]}:null;if(buyout)buyouts.push(buyout);totalOrders++;const oid=String(order.id||order.orderId||''),group=groups.get(oid)||groups.get(String(order.code||''))||null,workerLines=Array.isArray(order.lines)?order.lines.filter(x=>qtyOf(x)>0):[],localLines=(group?.lines||[]).filter(x=>!isPendingMarketplaceLine(x)&&qtyOf(x)>0),lines=workerLines.length?workerLines:localLines,orderRevenue=Math.max(0,Number(order.totalPrice)||0),localDelivery=localLines.reduce((n,x)=>n+Math.max(0,Number(x.sellerDeliveryCost)||0),0),orderDelivery=Math.max(0,Number(order.deliveryCostForSeller)||0)||localDelivery;
 if(lines.length){const raw=lines.map(line=>({line,qty:qtyOf(line),total:lineTotal(line)})),rawSum=raw.reduce((n,x)=>n+x.total,0);if(rawSum>0){const target=orderRevenue>0?orderRevenue:rawSum,factor=target/rawSum;for(const item of raw){const line=item.line,qty=item.qty,revenue=item.total*factor,p=localProduct(line),pid=p?.id||line?.productId||null,entry=String(line?.entryId||line?.id||''),old=saved.get(oid+':'+entry)||saved.get('Kaspi:'+oid+':'+entry)||null,unitCost=pid?reportSaleUnitCost(String(pid),old):0,share=target>0?revenue/target:1/raw.length,delivery=orderDelivery*share,key=pid?String(pid):('__unlinked__:'+skuOf(line)+':'+String(line?.productName||line?.name||''));record(map,key,{productId:pid,name:p?.name||String(line?.productName||line?.name||skuOf(line)||'Не привязанный товар'),qty,revenue,cost:qty*unitCost,deliveryExplicit:delivery,unknownCost:(!pid||!(unitCost>0))&&revenue>0})}continue}}
 const pending=orderRevenue>0?orderRevenue:Math.max(0,Number((group?.lines||[])[0]?.totalPrice)||0);if(pending>0){pendingOrders++;pendingRevenue+=pending;record(map,'__pending__:'+oid,{name:'Заказ '+String(order.code||oid||'Kaspi')+' · состав загружается',revenue:pending,deliveryExplicit:orderDelivery,unknownCost:true,unknownOrders:1})}}
 for(const r of(snapshot.returns||[])){const amount=Math.abs(Number(r.amount)||0);if(!amount)continue;addRow(map,'__return__:'+String(r.id||r.code||r.returnDate||''),{name:'Возврат Kaspi'+(r.code?' · '+String(r.code):''),qty:-1,revenue:-amount,cost:0,deliveryExplicit:0,unknownCost:true,unknownOrders:1,isReturn:true})}
 const ads=kaspiAdsBreakdown(days,range);let unmatchedAds=Math.max(0,Number(ads.unmatched)||0);for(const [pid,amount] of ads.byProduct){const p=prod(String(pid)),adAmount=Math.max(0,Number(amount)||0);if(!p){unmatchedAds+=adAmount;continue}const x=addRow(map,String(pid),{productId:String(pid),name:p.name||productNameById(pid,'Реклама Kaspi')});x.ads+=adAmount}if(unmatchedAds>0){const x=addRow(map,'__ads__',{name:'Реклама Kaspi без привязки'});x.ads+=unmatchedAds}
 const rows=[...map.entries()].map(([rowKey,x])=>{const pct=rateForName(x.name),commission=x.revenue*pct/100,kaspiPay=x.revenue*.0095,delivery=x.isReturn?0:(x.deliveryExplicit>0?x.deliveryExplicit:(x.revenue>0?Math.max(1,x.qty||x.unknownOrders||1)*57:0)),otherFees=x.isReturn?0:x.revenue*.0008,fees=commission+kaspiPay+delivery+otherFees,profit=x.revenue-x.cost-fees-x.ads;return{...x,rowKey,commissionPct:pct,commission,kaspiPay,delivery,otherFees,fees,profit}}).sort((a,b)=>b.revenue-a.revenue||b.profit-a.profit);
 const t=rows.reduce((a,x)=>{for(const k of['qty','revenue','cost','commission','kaspiPay','delivery','otherFees','fees','ads','profit'])a[k]+=Number(x[k]||0);if(x.unknownCost&&x.revenue!==0){a.unknownRevenue+=Math.abs(x.revenue);a.unknownOrders+=Math.max(1,Number(x.unknownOrders)||0)}return a},{qty:0,revenue:0,cost:0,commission:0,kaspiPay:0,delivery:0,otherFees:0,fees:0,ads:0,profit:0,unknownRevenue:0,unknownOrders:0});return{...t,rows,adsDateMissing:Number(ads.skippedLegacy)||0,unmatchedAdRows:ads.unmatchedRows||[],pendingOrders,pendingRevenue,totalOrders,source:snapshot.source,warnings:snapshot.warnings||[],...(buyouts?{buyouts:kaspiBuyoutRows(buyouts,map)}:{})}}
function reportProfitView(model){if(!(model?.unknownRevenue>0))return{value:Number(model?.profit)||0,estimated:true,missingCost:0,costRate:0};const rows=Array.isArray(model?.rows)?model.rows:[],knownRevenue=rows.reduce((n,x)=>n+(!x.unknownCost&&Number(x.revenue)>0?Number(x.revenue):0),0),knownCost=rows.reduce((n,x)=>n+(!x.unknownCost&&Number(x.revenue)>0?Math.max(0,Number(x.cost)||0):0),0),unresolvedRevenue=rows.reduce((n,x)=>n+(x.unknownCost&&Number(x.revenue)>0?Number(x.revenue):0),0),costRate=knownRevenue>0?Math.max(0,Math.min(1,knownCost/knownRevenue)):0,missingCost=unresolvedRevenue*costRate;return{value:(Number(model?.profit)||0)-missingCost,estimated:true,missingCost,costRate}}
function fallbackModel(days){const {start,end}=periodBounds(days),orders=[];for(const g of groupMarketplaceOrders(state.kaspiOrderFeed||[])){const ts=Number(g.creationDate)||0;if(ts<start||ts>=end||marketplaceLifecycleStage('Kaspi',g.status,g.state)==='cancelled')continue;const pending=(g.lines||[]).find(isPendingMarketplaceLine),total=(g.lines||[]).reduce((n,x)=>n+Math.max(0,Number(x.totalPrice)||qtyOf(x)*Number(x.unitPrice||0)),0);orders.push({id:g.orderId,code:g.code,status:g.status,state:g.state,creationDate:g.creationDate,totalPrice:pending?Math.max(total,Number(pending.totalPrice)||0):total,lines:(g.lines||[]).filter(x=>!isPendingMarketplaceLine(x))})}return buildModel({orders,returns:[],source:'server cache'},days)}
function renderKpis(model){reportConfidenceNote('Kaspi');const set=(id,value)=>{const el=document.getElementById(id);if(el)el.textContent=value},pv=reportProfitView(model);set('rRevenue',fmt(model.revenue));set('rCost',fmt(model.cost));set('rFees',fmt(model.fees));set('rAds',fmt(model.ads));set('rProfit',(pv.estimated?'≈ ':'')+fmt(pv.value));const box=document.getElementById('mpReport');if(box){const note=model.unknownRevenue>0?' · '+model.unknownOrders+' заказ(а) ждут состав':'',profit=(pv.estimated?'≈ ':'')+fmt(pv.value);box.innerHTML=`<div class="item row" role="button" tabindex="0" style="cursor:pointer" onclick="openStoreDetail('Kaspi',${reportPeriod})"><div class="grow"><b>Kaspi</b><div class="muted">${model.qty} шт. · продажи ${fmt(model.revenue)}${note}</div></div><div class="right"><div class="label">Прибыль</div><b>${profit}</b></div></div>`}}
function showLoading(market=reportMarket){document.getElementById('reportConfidence')?.remove();const set=id=>{const e=document.getElementById(id);if(e)e.textContent='Загрузка…'};for(const id of['rRevenue','rCost','rFees','rAds','rProfit'])set(id);const name=market==='WB'?'WB 1':market==='WB2'?'WB 2':market==='Ozon'?'Ozon':market==='all'?'всех магазинов':'Kaspi';const box=document.getElementById('mpReport');if(box)box.innerHTML='<div class="empty">Загружаю данные '+name+'…</div>'}
function reportQuery(market,days,range=null){const explicit=explicitRangeBounds(range);let q='?market='+encodeURIComponent(market)+'&days='+encodeURIComponent(explicit?0:days);if(explicit)q+='&from='+encodeURIComponent(explicit.start)+'&to='+encodeURIComponent(explicit.end);else if(Number(days)===0){const b=reportCustomBounds();q+='&from='+encodeURIComponent(b.start)+'&to='+encodeURIComponent(b.end)}return q}
function setReportChrome(){state.settings.reportMarket=reportMarket;const tabs=document.getElementById('reportMarketTabs');if(tabs&&!tabs.querySelector('[data-report-market="all"]'))tabs.insertAdjacentHTML('afterbegin','<button class="market-tab" data-report-market="all" onclick="setReportMarket(\'all\')">Все</button>');document.querySelectorAll('[data-report-market]').forEach(b=>b.classList.toggle('active',b.dataset.reportMarket===reportMarket));const title=document.getElementById('reportMarketTitle'),fees=document.getElementById('rFeesLabel'),ads=document.getElementById('rAdsLabel');if(title)title.textContent=reportMarket==='all'?'Магазины':reportMarket==='WB'?'WB 1':reportMarket==='WB2'?'WB 2':reportMarket==='Ozon'?'Ozon':'Kaspi';if(fees)fees.textContent=reportMarket==='all'?'Все расходы':'Расходы '+(reportMarket==='Kaspi'?'Kaspi':reportMarket==='Ozon'?'Ozon':'WB');if(ads)ads.textContent=reportMarket==='all'?'Вся реклама':'Реклама '+(reportMarket==='Kaspi'?'Kaspi':reportMarket==='Ozon'?'Ozon':'WB')}
window.setReportMarket=function(market){if(!REPORT_MARKETS.includes(market))return;reportMarket=market;state.settings.reportMarket=market;try{localStorage.setItem(REPORT_MARKET_UI_KEY,market)}catch(_){}if(typeof closeModal==='function')closeModal();renderReports()};
window.refreshWbFinance=async function(market,button){if(button){button.disabled=true;button.textContent='Обновляю данные WB…'}try{const response=await fetch(MILLIONER_API+'/api/wb-sync-now',{method:'POST',headers:{'Content-Type':'application/json',Accept:'application/json'},body:JSON.stringify({markets:[market]}),cache:'no-store'}),data=await response.json().catch(()=>({})),result=data?.results?.[market];if(!response.ok||!result?.ok||result?.financeError)throw new Error(result?.financeError||result?.error||data?.error||('HTTP '+response.status));wbModelCache.clear();wbFinanceReportCache.clear();for(const key of Object.keys(wbLiveOverviewCache))delete wbLiveOverviewCache[key];renderReports()}catch(e){alert('WB не обновил финансовый отчёт:\n'+String(e.message||e));renderReports()}finally{if(button){button.disabled=false;button.textContent='Обновить данные WB'}}};
function wbReportProductCost(x,pid,market,days,range=null){if(Object.prototype.hasOwnProperty.call(x,'realizedCostKzt')){const known=x.realizedCostKzt!==null&&x.realizedCostKzt!==undefined&&Number.isFinite(Number(x.realizedCostKzt));return{cost:known?Number(x.realizedCostKzt):0,known,estimated:Boolean(x.realizedCostEstimated)}}const qty=Number(x.qty)||0,cost=pid?wbRealizedFifoCost(pid,market,days,qty,range):0;return{cost,known:qty===0||Boolean(pid&&Number.isFinite(cost)&&Math.abs(cost)>0),estimated:false}}
function wbReportAmount(value){return new Intl.NumberFormat('ru-RU',{maximumFractionDigits:2}).format(Number(value)||0)+' ₸'}
function wbCostFromProducts(market,days,products,range=null){let cost=0,linked=0,total=0,estimated=false;for(const x of products){const qty=Number(x.qty)||0,units=Math.max(Math.abs(qty),(Number(x.saleQty)||0)+(Number(x.returnQty)||0));total+=units;const pid=wbLiveProductId(market,x),info=wbReportProductCost(x,pid,market,days,range);if(info.known)linked+=units;cost+=info.cost;estimated=estimated||info.estimated}return{cost,linked,total,costEstimated:estimated,complete:total===linked&&!estimated}}
function wbExpenseModel(summary,products,market,days,range=null){const financeAvailable=summary?.financeAvailable===true||Number(summary?.financeRowCount||0)>0,revenue=Number(summary.retailAmount)||0,forPay=Number(summary.forPay)||0,commission=revenue-forPay-(Number(summary.acquiring)||0),logistics=Number(summary.delivery)||0,storage=Number(summary.storage)||0,acceptance=Number(summary.acceptance)||0,deduction=Number(summary.deduction)||0,promotionDeduction=Number(summary.promotionDeduction)||0,penalty=Number(summary.penalty)||0,rebill=Number(summary.rebill)||0,acquiring=Number(summary.acquiring)||0,adjustment=Number(summary.additionalPayment)||0,ads=Number(summary.advertising)||0,costInfo=wbCostFromProducts(market,days,products,range),expenses=commission+logistics+storage+acceptance+deduction+penalty+rebill+acquiring,profit=financeAvailable?revenue+adjustment-expenses-ads-costInfo.cost:null;return{financeAvailable,revenue,forPay,commission,logistics,storage,acceptance,deduction,promotionDeduction,penalty,rebill,acquiring,adjustment,ads,expenses,profit,sync:summary.sync||null,lastSuccess:summary.lastSuccess||null,history:summary.history||null,...costInfo}}
function renderWbMain(model,market,days){const set=(id,value)=>{const e=document.getElementById(id);if(e)e.textContent=value};set('rRevenue',fmt(model.revenue));set('rCost',model.complete?fmt(model.cost):'≈ '+fmt(model.cost));set('rFees',fmt(model.expenses));set('rAds',fmt(model.ads));set('rProfit',(model.complete?'':'≈ ')+fmt(model.profit));const rows=[['Продажи',model.revenue],['Комиссия WB · без эквайринга',model.commission],['Логистика',model.logistics],['Хранение',model.storage],['Корректировки',model.adjustment],['Штрафы',model.penalty],['Удержания (без рекламы)',model.deduction],['Операции при приёмке',model.acceptance],['Эквайринг · уже в выплате',model.acquiring],['Перевыставленная логистика',model.rebill],['Реклама WB',model.ads]],box=document.getElementById('mpReport'),name=market==='WB'?'WB 1':'WB 2',syncError=model.sync&&Number(model.sync.financeOk)!==1?'<div class="link-note" style="border-color:#efb0b0;background:#fff4f4"><b>Финансовые данные WB не обновились.</b> '+esc(String(model.sync.error||'Проверьте, что API-ключ имеет доступ к категории «Финансы».'))+'</div>':'';if(box)box.innerHTML='<div class="item"><div class="row"><div class="grow"><b>Приход</b><div class="muted">Продажи и корректировки</div></div><b>'+fmt(model.revenue+model.adjustment)+'</b></div><div class="row" style="margin-top:10px"><div class="grow"><b>Расход</b><div class="muted">WB, реклама и себестоимость</div></div><b style="color:#b00000">−'+fmt(model.expenses+model.ads+model.cost)+'</b></div></div>'+syncError+'<button class="btn full" onclick="refreshWbFinance(\''+market+'\',this)">Обновить данные WB</button><div class="item" style="margin-top:8px"><b>Детализация</b>'+rows.map(x=>'<div class="row" style="margin-top:9px"><span class="grow muted">'+x[0]+'</span><b>'+fmt(x[1])+'</b></div>').join('')+'<div class="row" style="margin-top:11px;padding-top:10px;border-top:1px solid var(--line)"><span class="grow">Себестоимость</span><b>'+(model.complete?'':'≈ ')+fmt(model.cost)+'</b></div><div class="row" style="margin-top:9px"><span class="grow"><b>Чистая прибыль</b></span><b>'+(model.complete?'':'≈ ')+fmt(model.profit)+'</b></div></div><button class="btn dark full" onclick="openMarketplaceReport(\''+market+'\','+days+')">Товары и прибыль · '+name+'</button>'+(model.complete?'':'<div class="link-note">Часть себестоимости WB не подтверждена или рассчитана по закупкам. Известные суммы учтены, итог помечен знаком ≈.</div>')}
async function loadWbPeriod(market,start,end){
 const range={from:new Date(start+18000000).toISOString().slice(0,10),to:new Date(end-1+18000000).toISOString().slice(0,10)};
 const q=reportQuery(market,0,range);
 try{
  const [summary,details]=await Promise.all([apiJson(MILLIONER_API+'/api/wb-finance-summary'+q),apiJson(MILLIONER_API+'/api/wb-finance-products'+q)]);
  const products=Array.isArray(details.products)?details.products:[];
  return {market,...wbExpenseModel(summary,products,market,0,range),products,unmatchedAdvertising:Number(details.unmatchedAdvertising)||0};
 }catch(error){
  if(!/50[ \u00a0]?000|Слишком много/i.test(String(error.message||error))||end-start<=86400000)throw error;
  const middle=start+Math.floor((end-start)/86400000/2)*86400000;
  const left=await loadWbPeriod(market,start,middle),right=await loadWbPeriod(market,middle,end);
  const result={...right,products:[...left.products,...right.products],complete:left.complete&&right.complete,costEstimated:left.costEstimated||right.costEstimated,financeAvailable:left.financeAvailable||right.financeAvailable};
  for(const key of ['revenue','forPay','commission','logistics','storage','acceptance','deduction','promotionDeduction','penalty','rebill','acquiring','adjustment','ads','expenses','cost','linked','total','unmatchedAdvertising'])result[key]=Number(left[key]||0)+Number(right[key]||0);
  result.profit=result.financeAvailable?Number(left.profit||0)+Number(right.profit||0):null;
  return result;
 }
}
async function loadWbModel(market,days,{range=null}={}){
 const key=String(market)+':'+periodCacheKey(days,range),old=wbModelCache.get(key);
 if(old?.data&&Date.now()-old.at<120000)return old.data;
 if(old?.promise)return old.promise;
 const bounds=explicitRangeBounds(range)||periodBounds(days);
 const promise=loadWbPeriod(market,bounds.start,bounds.end).then(model=>{
  wbModelCache.set(key,{at:Date.now(),data:model});return model;
 }).catch(error=>{
  if(old?.data)wbModelCache.set(key,old);else wbModelCache.delete(key);
  throw error;
 });
 wbModelCache.set(key,{at:old?.at||Date.now(),data:old?.data,promise});return promise;
}

function businessWbFinanceStats(model){
 const products=Array.isArray(model?.products)?model.products:[],qty=products.reduce((sum,x)=>sum+Math.max(0,Number(x?.saleQty??x?.qty)||0),0),financeAvailable=Boolean(model?.financeAvailable),complete=financeAvailable&&Boolean(model?.complete),
   revenue=Number(model?.revenue)||0,cost=Number(model?.cost)||0,fees=Number(model?.expenses)||0,ads=Number(model?.ads)||0,
   profit=financeAvailable&&model?.profit!==null&&model?.profit!==undefined?Number(model.profit):null;
 return {qty,revenue,cost,fees,ads,profit,complete,financeAvailable,estimated:!complete,live:false};
}
function businessWbLiveStats(model,live,market,days){
 const rows=(live?.products||[]).filter(x=>Math.max(0,Number(x?.qty)||0)>0),rowQty=rows.reduce((sum,x)=>sum+Math.max(0,Number(x?.qty)||0),0),qty=Math.max(0,Number(live?.buyoutCount)||rowQty),
   revenue=Math.max(0,Number(live?.buyoutSum)||rows.reduce((sum,x)=>sum+Math.max(0,Number(x?.buyoutSum??x?.retailAmount)||0),0)),
   costInfo=typeof wbLiveRealizedCostSummary==='function'?wbLiveRealizedCostSummary(market,days,live):{cost:0,complete:false},
   cost=costInfo.complete||Number(costInfo.knownUnits)>0?(Number(costInfo.cost)||0):null,ads=Number(model?.ads)||0;
 // Historical unit profit is a forecast, not this day's confirmed WB settlement.
 // Without current financial expenses neither fees nor net profit is known.
 return {qty,revenue,cost,fees:null,ads,profit:null,complete:false,financeAvailable:false,estimated:true,live:true,awaitingFinance:true,costComplete:Boolean(costInfo.complete),costKnownUnits:Number(costInfo.knownUnits)||0,costTotalUnits:Number(costInfo.totalUnits)||0,costUnknownUnits:Number(costInfo.unknownUnits)||0};
}
function resolvedWbReportStats(model,live,market,days){const products=Array.isArray(model?.products)?model.products:[],qty=products.reduce((sum,x)=>sum+Math.max(0,Number(x?.saleQty??x?.qty)||0),0),financeAvailable=Boolean(model?.financeAvailable),finance={qty,revenue:Number(model?.revenue)||0,cost:financeAvailable?Number(model?.cost)||0:null,fees:financeAvailable?Number(model?.expenses)||0:null,ads:Number(model?.ads)||0,profit:financeAvailable&&model?.profit!==null&&model?.profit!==undefined?Number(model.profit):null,complete:financeAvailable&&Boolean(model?.complete),financeAvailable,estimated:!financeAvailable||!Boolean(model?.complete),live:false,useLive:false},liveRevenue=Math.max(0,Number(live?.buyoutSum)||0),liveQty=Math.max(0,Number(live?.buyoutCount)||0),liveReady=Boolean(live)&&(liveRevenue>0||liveQty>0||(Array.isArray(live?.products)&&live.products.some(x=>Math.max(0,Number(x?.qty)||0)>0))),useLive=liveReady&&(!(finance.revenue>0)||!finance.financeAvailable||liveRevenue>finance.revenue+1);if(useLive&&typeof businessWbLiveStats==='function')return {...businessWbLiveStats(model,live,market,days),useLive:true};return finance}
const businessMarketplaceSummaryCache=new Map();
window.loadBusinessMarketplaceSummary=async function(days=30,{force=false,range=null}={}){
 const explicit=explicitRangeBounds(range),raw=Math.round(Number(days)||30),n=explicit?0:(raw===-1?-1:Math.max(1,Math.min(3650,raw))),key=(explicit?'range:'+range.from+':'+range.to:String(n))+(window.unifiedWarehouseEnabled?':'+selectedStoreIds('reports').join(','):''),cached=businessMarketplaceSummaryCache.get(key);
 if(!force&&cached?.data&&Date.now()-Number(cached.at||0)<60000)return cached.data;
 if(!force&&cached?.promise)return cached.promise;
 const promise=(async()=>{
  const span=explicit?range:null,useLive=!explicit&&[-1,1].includes(n)&&typeof ensureWbLiveOverview==='function',
    [kaspiSnapshot,wb1,wb2,ozon,wb1Live,wb2Live]=await Promise.all([
      loadKaspiOrders(n,{force,range:span}),loadWbModel('WB',n,{range:span}),loadWbModel('WB2',n,{range:span}),loadOzonSummary(n,{range:span}),
      useLive?ensureWbLiveOverview('WB',n):Promise.resolve(null),
      useLive?ensureWbLiveOverview('WB2',n):Promise.resolve(null)
    ]),
    kaspi=buildModel(kaspiSnapshot,n,span),kaspiView=reportProfitView(kaspi),
    wbStats=(model,live,market)=>{const finance=businessWbFinanceStats(model),liveRevenue=Math.max(0,Number(live?.buyoutSum)||0),liveQty=Math.max(0,Number(live?.buyoutCount)||0),liveReady=live&&(liveRevenue>0||liveQty>0);if(liveReady&&(!(Number(finance.revenue)>0)||!finance.financeAvailable||liveRevenue>Number(finance.revenue)+1))return businessWbLiveStats(model,live,market,n);return finance},
    kaspiStats={qty:Math.max(0,Number(kaspi.qty)||0),revenue:Number(kaspi.revenue)||0,cost:Number(kaspi.cost)||0,fees:Number(kaspi.fees)||0,ads:Number(kaspi.ads)||0,profit:Number(kaspiView.value)||0,complete:!(Number(kaspi.unknownRevenue)>0),financeAvailable:true,estimated:Boolean(kaspiView.estimated),live:false},
    wb1Stats=wbStats(wb1,wb1Live,'WB'),wb2Stats=wbStats(wb2,wb2Live,'WB2'),
    ozonReady=!ozon?.missing,
    ozonStats={qty:Math.max(0,Number(ozon?.qty)||0),revenue:Number(ozon?.sales)||0,cost:ozonReady?Number(ozon?.cost)||0:null,fees:ozonReady?Number(ozon?.fees)||0:null,ads:Number(ozon?.ads)||0,profit:ozonReady?Number(ozon?.profit)||0:null,complete:ozonReady,financeAvailable:ozonReady,estimated:!ozonReady,live:false},
    sources=Object.fromEntries(Object.entries({Kaspi:kaspiStats,WB:wb1Stats,WB2:wb2Stats,Ozon:ozonStats,...(window.unifiedWarehouseEnabled&&selectedStoreIds('reports').includes('WB3')?{WB3:wbStats(await loadWbModel('WB3',n,{range:span}),useLive?await ensureWbLiveOverview('WB3',n):null,'WB3')}:{})}).filter(([m])=>!window.unifiedWarehouseEnabled||selectedStoreIds('reports').includes(m))),
    total={qty:0,revenue:0,cost:0,fees:0,ads:0,profit:0,complete:true,financeAvailable:true,estimated:false},
    knownCount={cost:0,fees:0,profit:0},sourceCount=Object.keys(sources).length,partial={cost:false,fees:false,profit:false};
  for(const x of Object.values(sources)){
    total.qty+=Number(x.qty)||0;total.revenue+=Number(x.revenue)||0;total.ads+=Number(x.ads)||0;
    for(const keyName of ['cost','fees','profit']){
      if(x[keyName]===null||x[keyName]===undefined||!Number.isFinite(Number(x[keyName])))partial[keyName]=true;
      else{total[keyName]+=Number(x[keyName])||0;knownCount[keyName]++}
    }
    if(x.costComplete===false)partial.cost=true;
    total.complete=total.complete&&Boolean(x.complete);total.financeAvailable=total.financeAvailable&&Boolean(x.financeAvailable);total.estimated=total.estimated||Boolean(x.estimated);
  }
  for(const keyName of ['cost','fees','profit']){
    if(knownCount[keyName]===0)total[keyName]=null;
    if(knownCount[keyName]<sourceCount)partial[keyName]=true;
  }
  const data={ok:true,days:n,...total,sources,partial,estimated:total.estimated||partial.cost||partial.fees||partial.profit||!total.complete||!total.financeAvailable,generatedAt:Date.now()};
  businessMarketplaceSummaryCache.set(key,{at:Date.now(),data});return data;
 })().catch(error=>{businessMarketplaceSummaryCache.delete(key);throw error});
 businessMarketplaceSummaryCache.set(key,{at:Date.now(),promise});
 return promise;
};
function reportYieldUi(){return typeof window.setTimeout==='function'?new Promise(resolve=>window.setTimeout(resolve,0)):Promise.resolve()}
function businessDailyTotal(sources){
 const total={qty:0,revenue:0,cost:0,fees:0,ads:0,profit:0,complete:true,financeAvailable:true,estimated:false},known={qty:0,revenue:0,ads:0,cost:0,fees:0,profit:0},partial={qty:false,revenue:false,ads:false,cost:false,fees:false,profit:false};
 for(const x of Object.values(sources)){for(const k of ['qty','revenue','ads']){if(x[k]===null||x[k]===undefined||!Number.isFinite(Number(x[k])))partial[k]=true;else{total[k]+=Number(x[k]);known[k]++}}for(const k of ['cost','fees','profit']){if(x[k]===null||x[k]===undefined||!Number.isFinite(Number(x[k])))partial[k]=true;else{total[k]+=Number(x[k]);known[k]++}}total.complete=total.complete&&Boolean(x.complete);total.financeAvailable=total.financeAvailable&&Boolean(x.financeAvailable);total.estimated=total.estimated||Boolean(x.estimated)}
 for(const k of ['qty','revenue','ads','cost','fees','profit'])if(!known[k])total[k]=null;
 return {...total,sources,partial,estimated:total.estimated||Object.values(partial).some(Boolean)};
}
function businessUnknownSource(){return{qty:null,revenue:null,cost:null,fees:null,ads:null,profit:null,complete:false,financeAvailable:false,estimated:true}}
window.loadBusinessMarketplaceDaily=async function(range,{force=false,work=null,market='all',includeProducts=false}={}){
 work?.assert();
 const bounds=explicitRangeBounds(range);if(!bounds||bounds.end-bounds.start>64*86400000)throw Error('Некорректный дневной диапазон');
 const days=[];for(let t=bounds.start;t<bounds.end;t+=86400000)days.push(new Date(t+18000000).toISOString().slice(0,10));
 const query='&daily=1',today=Date.parse(new Date(Date.now()+18000000).toISOString().slice(0,10)+'T00:00:00+05:00');
 const included=m=>(market==='all'||market===m)&&(!window.unifiedWarehouseEnabled||selectedStoreIds('reports').includes(m)),missingMarkets=[],starts=typeof state!=='undefined'?state?.settings?.reportStoreStarts||{}:{};
 const opening=m=>/^\d{4}-\d{2}-\d{2}$/.test(starts[m]||'')?Date.parse(starts[m]+'T00:00:00+05:00'):0,active=m=>{const start=Math.max(bounds.start,opening(m)||0);return start<bounds.end?{from:new Date(start+18000000).toISOString().slice(0,10),to:range.to}:null},zero=()=>({qty:0,revenue:0,cost:0,fees:0,ads:0,profit:0,complete:true,financeAvailable:true,estimated:false,beforeOpening:true});
 const read=async(m,fn,fallback)=>{if(!included(m)||!active(m))return fallback;try{return await fn()}catch(error){if(market!=='all')throw error;missingMarkets.push(m);return fallback}};
 const liveTasks=[];for(const market of ['WB','WB2','WB3'].filter(included))for(const offset of [0,-1])if(today+offset*86400000>=bounds.start&&today+offset*86400000<bounds.end&&typeof ensureWbLiveOverview==='function')liveTasks.push(Promise.resolve(ensureWbLiveOverview(market,offset===0?1:-1)).then(data=>[market+':'+new Date(today+offset*86400000+18000000).toISOString().slice(0,10),data]));
 const [kaspi,wb1,wb2,ozon,livePairs,wb3]=await Promise.all([
  read('Kaspi',()=>loadKaspiOrders(0,{force,range:active('Kaspi')}),{orders:[],returns:[]}),
  read('WB',()=>apiJson(MILLIONER_API+'/api/wb-finance-products'+reportQuery('WB',0,active('WB'))+query),{daily:[]}),
  read('WB2',()=>apiJson(MILLIONER_API+'/api/wb-finance-products'+reportQuery('WB2',0,active('WB2'))+query),{daily:[]}),
  read('Ozon',()=>window.loadOzonBusinessDaily(active('Ozon'),work,{includeProducts}),[]),Promise.all(liveTasks),
  window.unifiedWarehouseEnabled?read('WB3',()=>apiJson(MILLIONER_API+'/api/wb-finance-products'+reportQuery('WB3',0,active('WB3'))+query),{daily:[]}):Promise.resolve({daily:[]})
 ]),live=new Map(livePairs),wb=[wb1,wb2,wb3];
 work?.assert();
 const kaspiIncompleteDays=new Set(kaspi.historyIncompleteDays || (kaspi.historyIncomplete ? days : []));
 await reportYieldUi();const prepared={groups:localOrderGroups(),saved:savedSalesMap()},completed=new Map(),returned=new Map(),out=[];
 for(const [rows,key,target]of [[kaspi.orders,'completionDate',completed],[kaspi.returns||[],'returnDate',returned]])for(const row of rows){if(!Number.isFinite(Number(row[key])))continue;const day=new Date(Number(row[key])+18000000).toISOString().slice(0,10),list=target.get(day)||[];list.push(row);target.set(day,list)}
 for(const day of days){await reportYieldUi();work?.assert();const dayMissing=missingMarkets.filter(m=>!opening(m)||Date.parse(day+'T00:00:00+05:00')>=opening(m));if(included('Kaspi')&&kaspiIncompleteDays.has(day)&&!dayMissing.includes('Kaspi'))dayMissing.push('Kaspi');const start=Date.parse(day+'T00:00:00+05:00'),span={from:day,to:day},snapshot={...kaspi,orders:completed.get(day)||[],returns:returned.get(day)||[]},model=buildModel(snapshot,0,span,prepared),view=reportProfitView(model),ks={qty:Math.max(0,Number(model.qty)||0),revenue:Number(model.revenue)||0,cost:Number(model.cost)||0,fees:Number(model.fees)||0,ads:Number(model.ads)||0,profit:Number(view.value)||0,complete:!(Number(model.unknownRevenue)>0),financeAvailable:true,estimated:Boolean(view.estimated)};
  const sources={},productWb={},productLive=[];
  if(included('Kaspi')){
   sources.Kaspi=ks;
   if(dayMissing.includes('Kaspi'))sources.Kaspi=snapshot.orders.length||snapshot.returns.length
    ? {...ks,complete:false,estimated:true} : businessUnknownSource();
  }
  for(let i=0;i<(window.unifiedWarehouseEnabled?3:2);i++){const market=['WB','WB2','WB3'][i];if(!included(market))continue;const entry=wb[i].daily?.find(x=>x.day===day);if(!entry){sources[market]=businessUnknownSource();if(!dayMissing.includes(market))dayMissing.push(market);continue;}const m={market,...wbExpenseModel(entry.summary,entry.products,market,0,span),products:entry.products};sources[market]=resolvedWbReportStats(m,live.get(market+':'+day),market,start===today?1:start===today-86400000?-1:0);if(includeProducts){productWb[market]=m;const item=live.get(market+':'+day);if(item)productLive.push([market,item])}}
  let o=null;if(included('Ozon')){o=ozon.find(x=>x.day===day);if(o){const x=o.summary,known=o.covered&&!x?.missing;sources.Ozon={qty:Math.max(0,Number(x?.qty)||0),revenue:Number(x?.sales)||0,cost:known?Number(x?.cost)||0:null,fees:known?Number(x?.fees)||0:null,ads:Number(x?.ads)||0,profit:known?Number(x?.profit)||0:null,complete:known,financeAvailable:known,estimated:!known};}else{sources.Ozon=businessUnknownSource();if(!dayMissing.includes('Ozon'))dayMissing.push('Ozon')}}
  for(const m of ['Kaspi','WB','WB2','WB3','Ozon'].filter(included))if(opening(m)&&start<opening(m)){sources[m]=zero();const at=dayMissing.indexOf(m);if(at>=0)dayMissing.splice(at,1)}
  const item={day,summary:{...businessDailyTotal(sources),missingMarkets:[...new Set(dayMissing)],partialOzonHistory:included('Ozon')&&!(opening('Ozon')&&start<opening('Ozon'))&&!o?.covered,generatedAt:Date.now()}};
  if(includeProducts){
   const activeDay=m=>included(m)&&!(opening(m)&&start<opening(m));
   const ks=activeDay('Kaspi')?{...snapshot,historyIncomplete:dayMissing.includes('Kaspi')}:null;
   const stats=buildProductStatsFromModels({days:0,range:span,report:true,kaspiSnapshot:ks,preparedKaspi:ks?model:null,wb1:activeDay('WB')?productWb.WB:null,wb2:activeDay('WB2')?productWb.WB2:null,wb3:activeDay('WB3')?productWb.WB3:null,ozon:activeDay('Ozon')&&o?{...(o.productSummary||o.summary),products:o.products||[],financeIncomplete:!o.covered||o.summary.financeIncomplete}:null,livePairs:productLive.filter(([m])=>activeDay(m)),sparse:true});
   item.productRows=[...stats].map(([productId,x])=>[productId,x.sources]);item.productCoverage=stats.coverage;
   for(const m of ['Kaspi','WB','WB2','WB3','Ozon'].filter(included))if(!activeDay(m))item.productCoverage[m]='ready';
  }
  out.push(item);
 }return out;
};
const productPeriodStatsCache=new Map(),productPeriodStatsJobs=new Map();
function buildProductStatsFromModels({days,range,report,kaspiSnapshot,preparedKaspi=null,wb1,wb2,wb3,ozon,livePairs=[],sparse=false}){
   const totals=new Map(sparse?[]:(state.products||[]).map(p=>[String(p.id),{qty:0,profit:0,ads:0,sources:{}}])),
     add=(pid,qty,profit,source,ads=0)=>{pid=String(pid||'');qty=Math.max(0,Number(qty)||0);if(!pid)return;const row=totals.get(pid)||{qty:0,profit:0,ads:0,sources:{}};const profitValue=Number(profit)||0,adValue=Math.max(0,Number(ads)||0);row.qty+=qty;row.profit+=profitValue;row.ads+=adValue;if(source){const part=row.sources[source]||{qty:0,profit:0,ads:0};part.qty+=qty;part.profit+=profitValue;part.ads+=adValue;row.sources[source]=part}totals.set(pid,row)},
     addWbEconomics=(pid,source,metrics)=>{pid=String(pid||'');const row=totals.get(pid),part=row?.sources?.[source];if(!row||!part)return;part.deliveryTotal=Math.max(0,Number(part.deliveryTotal)||0)+Math.max(0,Number(metrics?.deliveryTotal)||0);part.commissionPctWeighted=(Number(part.commissionPctWeighted)||0)+(Number(metrics?.commissionPctWeighted)||0);part.commissionPctWeight=Math.max(0,Number(part.commissionPctWeight)||0)+Math.max(0,Number(metrics?.commissionPctWeight)||0)},
     kaspi=preparedKaspi??(kaspiSnapshot?buildModel(kaspiSnapshot,days,range):null);
   const record=(pid,market,amounts)=>{
    if(!report)return;
    const part=totals.get(String(pid))?.sources[market];if(!part)return;
    const detail=part.detail ||= {revenue:0,cost:0,fees:0,fbo:0,profitKnown:true,estimated:false,adsKnown:true};
    for(const k of ['revenue','cost','fees','fbo'])detail[k]=detail[k]==null||amounts[k]==null?null:detail[k]+amounts[k];
    detail.profitKnown=detail.profitKnown&&amounts.profitKnown;
    detail.estimated=detail.estimated||amounts.estimated;
    detail.adsKnown=detail.adsKnown&&amounts.adsKnown!==false;
   };
   const kaspiKnown=(kaspi?.rows||[]).filter(x=>x.productId);
   // Product-level economics must only use advertising that is explicitly linked to that product.
   // Unmatched marketplace advertising remains in marketplace totals instead of being spread across unrelated SKUs.
   for(const x of kaspiKnown){
    add(x.productId,x.qty,Number(x.profit)||0,'Kaspi',Math.max(0,Number(x.ads)||0));
    record(x.productId,'Kaspi',{revenue:x.revenue,cost:x.unknownCost?null:x.cost,fees:x.fees,fbo:0,profitKnown:!x.unknownCost,estimated:true});
   }
   for(const model of [wb1,wb2,wb3].filter(Boolean)){
     const linked=model.products.map(x=>({x,pid:wbLiveProductId(model.market,x)})).filter(v=>v.pid);
    for(const v of linked){
     const {x,pid}=v,netQty=Number(x.qty)||0,saleQty=Math.max(0,Number(x.saleQty??netQty)||0),info=wbReportProductCost(x,pid,model.market,days,range);
     const net=Number(x.netBeforeCost)||0,revenue=Number(x.retailAmount)||0,productAds=Math.max(0,Number(x.advertising)||0);
     add(v.pid,saleQty,net-info.cost,model.market,productAds);
     record(pid,model.market,{revenue,cost:info.known?info.cost:null,fees:revenue-net-productAds,fbo:0,
       profitKnown:info.known&&model.financeAvailable,estimated:info.estimated});
     const deliveryTotal=Math.max(0,Number(x.delivery||0)+Number(x.rebill||0));
     addWbEconomics(pid,model.market,{deliveryTotal,commissionPctWeighted:Number(x.commissionPctWeighted)||0,commissionPctWeight:Math.max(0,Number(x.commissionPctWeight)||0)});
    }
   }
   for(const x of ozon?.products||[]){
    const pid=String(x?.productId||''),qty=Math.max(0,Number(report?(x?.saleQty??x?.qty):x?.qty)||0);if(!pid||report&&ozon.mixedCurrency)continue;
    const cost=Number(x.cost)||0,costKnown=!Number(x.qty)||!!cost;
    add(pid,qty,Number(x?.profit)||0,'Ozon',Math.max(0,Number(x.ads)||0));
    record(pid,'Ozon',{revenue:x.sales,cost:costKnown?cost:null,fees:x.fees,fbo:Number(x.fbo)||0,
      profitKnown:costKnown,adsKnown:x.adsKnown!==false,estimated:costKnown&&x.adsKnown===false||!!cost});
   }
   const awaitingFinance=new Set();
   for(const [market,live] of livePairs){
    const byProduct=new Map();
    for(const x of live?.products||[]){
     const pid=wbLiveProductId(market,x),qty=Number(x.qty)||0;
     if(pid&&qty>0)byProduct.set(String(pid),(byProduct.get(String(pid))||0)+qty);
    }
    for(const [pid,qty] of byProduct){
     const added=qty-(totals.get(pid)?.sources[market]?.qty||0);
     if(added<=0)continue;
     awaitingFinance.add(market);add(pid,added,0,market);
     record(pid,market,{revenue:null,cost:null,fees:null,fbo:null,adsKnown:false,profitKnown:false,estimated:true});
    }
   }
   const result=new Map([...totals].map(([pid,x])=>{for(const part of Object.values(x.sources||{})){if(part.deliveryTotal!==undefined||part.commissionPctWeight!==undefined){part.avgDelivery=Number(part.qty)>0?Number(part.deliveryTotal||0)/Number(part.qty):null;part.commissionPct=Number(part.commissionPctWeight)>0?Number(part.commissionPctWeighted||0)/Number(part.commissionPctWeight):null}}return[pid,{qty:x.qty,profit:x.profit,ads:x.ads,unitProfit:x.qty?x.profit/x.qty:0,sources:x.sources}]}));
   if(report)result.coverage={
    Kaspi:kaspiSnapshot?(kaspiSnapshot.historyIncomplete||kaspi?.pendingOrders||kaspi?.adsDateMissing||kaspi?.rows.some(r=>!r.productId&&(r.revenue||r.ads||r.isReturn))?'partial':'ready'):'missing',
    WB:awaitingFinance.has('WB')?'partial':wb1?.financeAvailable?'ready':'missing',
    WB2:awaitingFinance.has('WB2')?'partial':wb2?.financeAvailable?'ready':'missing',
    WB3:awaitingFinance.has('WB3')?'partial':wb3?.financeAvailable?'ready':'missing',
    Ozon:!ozon||ozon.missing||ozon.mixedCurrency?'missing':ozon.financeIncomplete||ozon.adsPending||ozon.unallocatedAds||ozon.unallocatedFbo?'partial':'ready',
   };
 return result;
}

window.refreshProductPeriodStats=function(spec={days:30,key:'30'},{force=false}={}){
 const days=Number(spec?.days)===-1?-1:Math.max(0,Number(spec?.days)||0),range=spec?.range||null;
 const report=Boolean(spec?.report),key=(report?'report:':'')+String(spec?.key||periodCacheKey(days,range));
 if(!force){const cached=productPeriodStatsCache.get(key);if(cached?.data&&Date.now()-cached.at<60000)return Promise.resolve(cached.data);if(productPeriodStatsJobs.has(key))return productPeriodStatsJobs.get(key)}
 const job=(async()=>{
  try{
   const wbStores=window.WB3_ONLY?['WB']:window.unifiedWarehouseEnabled?['WB','WB2','WB3']:['WB','WB2'];
   const liveRequest=report&&!range&&[-1,1].includes(days)
    ? Promise.all(wbStores.map(async market=>[market,await ensureWbLiveOverview(market,days).catch(()=>null)]))
    : Promise.resolve([]);
   const requests=[window.WB3_ONLY?Promise.resolve({orders:[],returns:[]}):loadKaspiOrders(days,{force:force&&!report,range}),loadWbModel('WB',days,{range}),window.WB3_ONLY?Promise.resolve({market:'WB2',products:[]}):loadWbModel('WB2',days,{range}),window.WB3_ONLY?Promise.resolve({products:[]}):loadOzonSummary(days,{range}),window.unifiedWarehouseEnabled?loadWbModel('WB3',days,{range}):Promise.resolve(null)];
   const [kaspiSnapshot,wb1,wb2,ozon,wb3]=report
    ? (await Promise.allSettled(requests)).map(r=>r.status==='fulfilled'?r.value:null)
    : await Promise.all(requests);
   if(!report&&ozon?.missing)throw new Error('Ozon finance is not ready for the selected product period');
   if(!report&&window.WB3_ONLY&&!wb1?.financeAvailable)return null; // Missing WB finance is unknown, not zero sales/profit.
   const result=buildProductStatsFromModels({days,range,report,kaspiSnapshot,wb1,wb2,wb3,ozon,livePairs:await liveRequest});
   productPeriodStatsCache.set(key,{at:Date.now(),data:result});
   if(productPeriodStatsCache.size>24)productPeriodStatsCache.delete(productPeriodStatsCache.keys().next().value);
   if(!report&&!range&&days===30)window.allMarketUnitProfit30=result;
   return result;
  }catch(e){console.warn('Product period stats',e);return null}
  finally{productPeriodStatsJobs.delete(key)}
 })();
 productPeriodStatsJobs.set(key,job);return job;
};
window.refreshAllMarketUnitProfit=function(){return window.refreshProductPeriodStats({days:30,key:'30'}).then(map=>{if(map instanceof Map)window.allMarketUnitProfit30=map;return map})};
function wbFinanceAvailabilityNote(model,view,now=Date.now()){
 if(!view?.awaitingFinance&&model?.financeAvailable)return '';
 const sync=model?.sync,failed=Boolean(sync)&&Number(sync.financeOk)!==1,error=String(sync?.error||''),date=Number(model?.history?.lastOperationAt),retry=Number(sync?.retryAt),format=(stamp,time=false)=>new Intl.DateTimeFormat('ru-RU',{timeZone:'Asia/Almaty',day:'2-digit',month:'2-digit',...(time?{hour:'2-digit',minute:'2-digit'}:{})}).format(new Date(stamp));
 let text='Чистая прибыль ожидает финансовые расходы WB за выбранный период.';
 if(Number.isFinite(date)&&date>0)text+=' Последняя дата в загруженной детализации: '+format(date)+'.';
 if(failed){text+=/Finance report HTTP 429/i.test(error)?' WB ограничил загрузку финансового отчёта.':/Finance report HTTP (401|403)/i.test(error)?' Проверьте доступ API-ключа WB к финансовым отчётам.':' Последняя загрузка финансового отчёта не удалась.';if(Number.isFinite(retry)&&retry>now)text+=' Следующая попытка не раньше '+format(retry,true)+' по Алматы.';}
 if(view?.costComplete===false&&view.costUnknownUnits>0)text+=' Также неизвестна себестоимость '+Number(view.costUnknownUnits)+' шт.';
 return '<div class="link-note" data-wb-finance-status style="margin-bottom:8px">'+esc(text)+'</div>';
}
function wbLiveCostCoverageNote(view,market,days){if(!view?.useLive||view.costComplete!==false||!(view.costTotalUnits>0))return '';return '<div class="link-note" style="margin-bottom:8px">Себестоимость: '+Number(view.costKnownUnits||0)+' из '+Number(view.costTotalUnits||0)+' шт. '+(Number(view.costKnownUnits)>0?'Показана известная часть.':'Нужны привязки или цены закупок.')+' <button type="button" class="btn" style="padding:3px 7px;font-size:11px" onclick="openWbLiveCostDetails(\''+market+'\','+Number(days)+')">Разобрать</button></div>'}
let wbLiveCostDetailSeq=0;
function wbLiveCostRowHtml(row,market,days){const reason=row.reason==='link_missing'?'Не привязан к товару склада':row.reason==='cost_missing'?'В сохранённых продажах и текущих партиях нет себестоимости':row.reason==='breakdown_missing'?'WB не передал полный состав выкупов':'FIFO продажи / оценка по текущим партиям';return '<div class="item" style="margin-top:8px"><b>'+esc(row.name)+'</b><div class="muted">'+Math.abs(Number(row.qty)||0)+' шт.'+(row.sku?' · '+esc(row.sku):'')+'</div><div class="row" style="margin-top:6px"><span class="grow muted">'+esc(reason)+'</span><b>'+(row.cost===null?'—':'≈ '+fmt(row.cost))+'</b></div>'+(row.productId?'<button type="button" class="btn full" style="margin-top:7px" data-product="'+esc(row.productId)+'" onclick="openProduct(this.dataset.product,\''+market+'\','+Number(days)+')">Открыть товар</button>':row.reason==='link_missing'&&row.sku?'<button type="button" class="btn full" style="margin-top:7px" data-sku="'+esc(row.sku)+'" data-name="'+esc(row.name)+'" onclick="openMarketplaceLink(\''+market+'\',this.dataset.sku,\'\',\'\',this.dataset.name)">Привязать товар</button>':'')+'</div>'}
window.openWbLiveCostDetails=async function(market,days=reportPeriod){if(!['WB','WB2','WB3'].includes(market))return;const seq=++wbLiveCostDetailSeq,title=market==='WB2'?'WB 2':'WB 1';showSheet('<div id="wbLiveCostDetails"><h3>Себестоимость · '+title+'</h3><div class="empty">Загружаю состав выкупов…</div></div>');try{const live=await ensureWbLiveOverview(market,Number(days)),info=wbLiveRealizedCostSummary(market,Number(days),live),root=document.getElementById('wbLiveCostDetails');if(seq!==wbLiveCostDetailSeq||!root)return;const rows=info.rows||[],missing=rows.filter(x=>x.cost===null),known=rows.filter(x=>x.cost!==null);root.innerHTML='<h3>Себестоимость · '+title+'</h3><div class="item"><div class="label">Известная '+(info.complete?'себестоимость':'часть себестоимости')+'</div><div class="num">'+(info.knownUnits>0?'≈ '+fmt(info.cost):'—')+'</div><div class="muted" style="margin-top:6px">'+info.knownUnits+' из '+info.totalUnits+' шт. · без себестоимости '+info.unknownUnits+' шт.</div></div>'+(missing.length?'<h3 style="margin-top:14px">Не хватает данных</h3>'+missing.map(x=>wbLiveCostRowHtml(x,market,days)).join(''):'')+(known.length?'<details style="margin-top:12px"><summary>Рассчитанные товары · '+known.length+'</summary>'+known.map(x=>wbLiveCostRowHtml(x,market,days)).join('')+'</details>':'')+'<button type="button" class="btn full" style="margin-top:12px" onclick="openStoreDetail(\''+market+'\','+Number(days)+')">Назад к отчёту</button>'}catch(error){const root=document.getElementById('wbLiveCostDetails');if(seq===wbLiveCostDetailSeq&&root)root.innerHTML='<h3>Себестоимость · '+title+'</h3><div class="empty">Не удалось загрузить состав: '+esc(error.message||error)+'</div>'}};
function renderWbCompact(model,market,days,live=null){reportConfidenceNote(market,[model]);const set=(id,value)=>{const e=document.getElementById(id);if(e)e.textContent=value},name=market==='WB'?'WB 1':'WB 2',view=resolvedWbReportStats(model,live,market,days),known=v=>v!==null&&v!==undefined&&Number.isFinite(Number(v)),expense=known(view.cost)&&known(view.fees)?Number(view.cost)+Number(view.fees)+Number(view.ads||0):null,prefix=view.useLive||view.estimated?'≈ ':'',waiting=!model.financeAvailable&&!view.useLive;set('rRevenue',waiting?'—':prefix+fmt(view.revenue));set('rCost',known(view.cost)?prefix+fmt(view.cost):'—');set('rFees',known(view.fees)?prefix+fmt(view.fees):'—');set('rAds',fmt(view.ads));set('rProfit',known(view.profit)?prefix+fmt(view.profit):'—');const box=document.getElementById('mpReport');if(box)box.innerHTML=(typeof wbFinanceAvailabilityNote==='function'?wbFinanceAvailabilityNote(model,view):'')+(typeof wbLiveCostCoverageNote==='function'?wbLiveCostCoverageNote(view,market,days):'')+'<div class="item row" role="button" tabindex="0" style="cursor:pointer" onclick="openStoreDetail(\''+market+'\','+days+')"><div class="grow"><b>'+name+'</b><div class="muted">'+(view.useLive?'Фактические выкупы ≈ '+fmt(view.revenue)+' · '+Number(view.qty||0)+' шт. · расход '+(expense===null?'—':'≈ '+fmt(expense)):(waiting?'Финансовый отчёт WB ожидается · реклама '+fmt(model.ads):'Приход '+fmt(model.revenue+model.adjustment)+' · расход '+fmt(model.expenses+model.ads+model.cost)))+' · нажмите для детализации</div></div><b>'+(known(view.profit)?prefix+fmt(view.profit):'—')+'</b></div>'}
window.openWbExpenseDetails=async function(market,days=reportPeriod){return openStoreDetail(market,days);
  const name=market==='WB'?'WB 1':'WB 2';
  showSheet('<h3>'+name+'</h3><div class="empty">Загружаю детализацию…</div>');
  try{
    const model=await loadWbModel(market,days),waiting=!model.financeAvailable;
    const financeRows=[['Продажи',model.revenue],['Комиссия WB · без эквайринга',model.commission],['Логистика',model.logistics],['Хранение',model.storage],['Корректировки',model.adjustment],['Штрафы',model.penalty],['Удержания (без рекламы)',model.deduction],['Приёмка',model.acceptance],['Эквайринг · уже в выплате',model.acquiring],['Перевыставленная логистика',model.rebill],['Себестоимость',model.cost]];
    const body=financeRows.map(x=>'<div class="row" style="margin-top:7px"><span class="grow muted">'+x[0]+'</span><b>'+(waiting?'—':fmt(x[1]))+'</b></div>').join('')+'<div class="row" style="margin-top:7px"><span class="grow muted">Реклама WB</span><b>'+fmt(model.ads)+'</b></div>';
    const productRows=waiting?'<tr><td colspan="9">Финансовая детализация WB ещё не загружена</td></tr>':model.products.filter(x=>Number(x.qty||0)!==0||Number(x.retailAmount||0)!==0||Number(x.advertising||0)>0).map((x,i)=>{const pid=wbLiveProductId(market,x),qty=Number(x.qty)||0,costInfo=wbReportProductCost(x,pid,market,days),cost=costInfo.cost,ads=Number(x.advertising)||0,profit=Number(x.netBeforeCost||0)-cost,expense=Number(x.wbExpenses)||0,title=pid?productNameById(pid,x.title||x.vendorCode):String(x.title||x.vendorCode||('WB '+x.nmId)),avgDelivery=x.avgDelivery!==null&&x.avgDelivery!==undefined&&Number.isFinite(Number(x.avgDelivery))?fmt(Number(x.avgDelivery))+'/шт.':'—',commissionPct=x.avgCommissionPct!==null&&x.avgCommissionPct!==undefined&&Number.isFinite(Number(x.avgCommissionPct))?Number(x.avgCommissionPct).toLocaleString('ru-RU',{maximumFractionDigits:1})+'%':'—';return'<tr><td><b>'+(i+1)+'. '+esc(title)+'</b><div class="muted">'+esc(String(x.vendorCode||x.nmId||''))+'</div></td><td>'+qty+' шт.</td><td>'+fmt(x.retailAmount)+'</td><td>'+avgDelivery+'</td><td>'+commissionPct+'</td><td>'+(pid?fmt(cost):'—')+'</td><td>'+fmt(expense)+'</td><td>'+fmt(ads)+'</td><td><b>'+(pid?fmt(profit):'—')+'</b></td></tr>'}).join('')||'<tr><td colspan="9">За период товаров нет</td></tr>';
    const table='<div class="kaspi-audit-scroll" style="margin-top:10px"><table class="kaspi-audit-table" style="min-width:1050px"><thead><tr><th>Товар</th><th>Кол.</th><th>Продажи</th><th>Логистика / шт.</th><th>Комиссия</th><th>Себестоимость</th><th>Расходы WB</th><th>Реклама</th><th>Прибыль</th></tr></thead><tbody>'+productRows+'</tbody></table></div>';
    const promotionWarning=!waiting&&model.sync&&Number(model.sync.promotionOk)!==1?'<div class="link-note" style="border-color:#efb0b0;background:#fff4f4"><b>Расходы рекламы WB не обновились.</b> Последние сохранённые суммы остаются в отчёте.</div>':'',warning=waiting?'<div class="link-note"><b>Финансовый отчёт WB ожидается.</b> Нули вместо продаж и расходов не подставляются.</div>':promotionWarning+(model.unmatchedAdvertising>0?'<div class="link-note">Реклама на '+fmt(model.unmatchedAdvertising)+' пока без однозначной привязки к товару. Она учтена в общей прибыли, но не распределена по товарам наугад.</div>':'');
    showSheet('<h3>'+name+' · доходы и расходы</h3>'+warning+'<div class="item"><div class="row"><div class="grow"><div class="label">Приход</div><div class="num">'+(waiting?'—':fmt(model.revenue+model.adjustment))+'</div></div><div class="right"><div class="label">Расход</div><div class="num">'+(waiting?'—':fmt(model.expenses+model.ads+model.cost))+'</div></div></div></div><div class="item" style="margin-top:8px;padding:11px"><b>Детализация</b>'+body+'<div class="row" style="margin-top:9px;padding-top:8px;border-top:1px solid var(--line)"><span class="grow"><b>Чистая прибыль</b></span><b>'+(waiting?'—':(model.complete?'':'≈ ')+fmt(model.profit))+'</b></div></div><h3 style="margin:14px 0 4px">Товары</h3>'+table+'<button class="btn full" onclick="refreshWbFinance(\''+market+'\',this)">Обновить данные WB</button>');
  }catch(e){showSheet('<h3>'+name+'</h3><div class="empty">Не удалось загрузить детализацию: '+esc(String(e.message||e))+'</div>')}
}
async function loadWbMain(market,days,seq){showLoading(market);try{const liveTask=[-1,1].includes(Number(days))&&typeof ensureWbLiveOverview==='function'?ensureWbLiveOverview(market,Number(days)).catch(()=>null):Promise.resolve(null),[model,live]=await Promise.all([loadWbModel(market,days),liveTask]);if(seq!==renderSeq)return;renderWbCompact(model,market,days,live)}catch(e){if(seq!==renderSeq)return;console.warn('WB finance report',market,e);for(const id of['rRevenue','rCost','rFees','rAds','rProfit']){const el=document.getElementById(id);if(el)el.textContent='—'}const box=document.getElementById('mpReport');if(box)box.innerHTML='<div class="empty">Не удалось загрузить отчёт '+(market==='WB'?'WB 1':'WB 2')+'.</div>'}}
function warmKaspi(days){const key=cacheKey(days),snap=orderCache.get(key);if(!snap?.data||Date.now()-snap.at>=120000)return null;const built=kaspiBuiltCache.get(key);if(built&&built.at===snap.at)return built.data;const model=buildModel(snap.data,days);kaspiBuiltCache.set(key,{at:snap.at,data:model});return model}
function warmWb(market,days){const old=wbModelCache.get(String(market)+':'+cacheKey(days));return old?.data&&Date.now()-old.at<120000?old.data:null}
function storeTitle(market){if(market==='WB3')return 'WB3';return market==='WB'?'WB 1':market==='WB2'?'WB 2':market==='Ozon'?'Ozon':'Kaspi'}
function detailPeriodHtml(market,days){const chip=(d,label)=>'<button class="chip '+(Number(days)===d?'active':'')+'" onclick="openStoreDetail(\''+market+'\','+d+')">'+label+'</button>';return '<div class="period wb-detail-period" style="margin-top:0;flex-wrap:wrap">'+chip(1,'Сегодня')+chip(-1,'Вчера')+chip(7,'7 дней')+chip(30,'30 дней')+'<button class="chip '+(Number(days)===0?'active':'')+'" onclick="openStoreCustomPeriod(\''+market+'\')">Свой период</button></div>'}
function reportAdsLooseKaspi(model){return (model?.rows||[]).reduce((n,x)=>n+(String(x.name||'')==='Реклама Kaspi без привязки'?Number(x.ads)||0:0),0)}
function reportAdsPeriodLabel(days){const n=Number(days);if(n===0&&reportCustomFrom&&reportCustomTo)return reportCustomFrom===reportCustomTo?reportCustomFrom:reportCustomFrom+' — '+reportCustomTo;if(n===-1)return 'вчера';if(n===1)return 'сегодня';if(n===7)return '7 дней';if(n===30)return '30 дней';return (Number.isFinite(n)?n:reportPeriod)+' дн.'}
window.openReportAdsPanel=async function(market){const named=['Kaspi','WB','WB2','WB3','Ozon'].includes(market),days=named?Number(marketplaceReportContext?.days??reportPeriod):Number(reportPeriod),which=named?market:(reportMarket||'all');if(!marketplaceReportContext)marketplaceReportContext={market:named?market:'Kaspi',days};marketplaceReportContext.days=days;if(named)marketplaceReportContext.market=market;const title='Реклама · '+reportAdsPeriodLabel(days);showSheet('<h3>'+esc(title)+'</h3><div class="empty">Считаю рекламу…</div>');try{const shops=which==='all'?['Kaspi','WB','WB2','WB3','Ozon']:[which],blocks=[];for(const shop of shops){if(shop==='Kaspi'){const model=warmKaspi(days)||buildModel(await loadKaspiOrders(days),days),total=Number(model.ads)||0,loose=reportAdsLooseKaspi(model);blocks.push({name:'Kaspi',total:fmt(total),note:loose>0?'Есть реклама Kaspi без товара. '+fmt(loose)+' не попали в карточки.':'Расхождений нет: реклама попала в карточки.'})}else if((shop==='WB'||shop==='WB2'||shop==='WB3')){const model=warmWb(shop,days)||await loadWbModel(shop,days),loose=Number(model.unmatchedAdvertising)||0,waiting=!model.financeAvailable;blocks.push({name:shop==='WB'?'WB 1':'WB 2',total:fmt(model.ads),note:waiting?'Финансовый отчёт ещё не готов. Реклама показана отдельно.':(loose>0?'Расхождение: '+fmt(loose)+' в кампаниях на несколько товаров и не разложено по карточкам.':'Расхождений по товарам нет.')})}else{const summary=await loadOzonSummary(days),ads=Number(summary?.ads)||0,loose=Number(summary?.unallocatedAds)||0,over=Math.max(0,Number(summary?.performanceAdsOver)||0),pending=Boolean(summary?.adsPending);blocks.push({name:'Ozon',total:fmt(ads),note:pending?'Разбивка по SKU ещё загружается.':(summary?.adsError?String(summary.adsError):(loose>0.5?'Без привязки '+fmt(loose)+'. ':'Расхождений по SKU нет. ')+(over>0.5?'Performance выше финансов на '+fmt(over)+'.':''))})}}const body=blocks.map(b=>'<div class="item" style="margin-top:8px"><div class="row"><div class="grow"><b>'+esc(b.name)+'</b><div class="muted" style="margin-top:4px">'+esc(b.note)+'</div></div><b>'+b.total+'</b></div></div>').join(''),back=named?'<button type="button" class="btn" onclick="openStoreDetail(\''+which+'\','+days+')">Назад</button>':'';const audit=shops.some(shop=>shop==='WB'||shop==='WB2')?'<button type="button" class="btn dark" onclick="openReportAdsLinkAudit()">Разобрать</button>':'';showSheet('<h3>'+esc(title)+'</h3>'+body+(audit||back?'<div class="integration-actions" style="margin-top:10px">'+audit+back+'</div>':''))}catch(e){showSheet('<h3>'+esc(title)+'</h3><div class="empty">Не удалось посчитать рекламу: '+esc(String(e.message||e))+'</div>')}};
function paintStoreSheet(market,days,view){const sortable=market==='Kaspi'&&(view.products||[]).some(x=>Object.prototype.hasOwnProperty.call(x,'profitValue'))&&typeof storeProfitSortControls==='function';const lines=(view.lines||[]).map(x=>'<div class="row" style="margin-top:7px'+(x.action?';cursor:pointer':'')+'"'+(x.action?' role="button" tabindex="0" onclick="'+x.action+'"':'')+'><span class="grow muted">'+esc(x.label)+'</span><b>'+x.text+'</b></div>').join('');const cards=view.products&&view.products.length?view.products.map((x,i)=>{const numeric=x.profitValue!==null&&x.profitValue!==undefined&&Number.isFinite(Number(x.profitValue)),unit=numeric&&Number(x.qty)>0?Number(x.profitValue)/Number(x.qty):null,sortAttrs=sortable?' data-profit-row="'+i+'" data-product-name="'+esc(x.name)+'" data-total-profit="'+(numeric?Number(x.profitValue):'')+'" data-unit-profit="'+(unit===null?'':unit)+'"':'';const content='<div class="'+(market==='Kaspi'?'report-product-head':'row')+'"><div class="grow"><b>'+(sortable?'<span data-profit-rank>'+(i+1)+'. </span>':(i+1)+'. ')+esc(x.name)+'</b>'+(x.sub?'<div class="muted">'+esc(x.sub)+'</div>':'')+'<div class="muted">'+Number(x.qty||0)+' шт. · продажи '+x.sales+'</div></div><div class="right"><div class="label">'+esc(x.profitLabel||'Прибыль')+'</div><b>'+x.profit+'</b>'+(sortable?'<div class="muted">Прибыль / шт.: '+(unit===null?'—':'≈ '+money(unit))+'</div>':'')+'</div></div><div class="row" style="margin-top:6px"><span class="grow muted">Себестоимость</span><b>'+x.cost+'</b></div><div class="row" style="margin-top:4px"><span class="grow muted">'+esc(x.feesLabel||'Расходы')+'</span><b>'+x.fees+'</b></div>'+(x.feesNote?'<div class="muted" style="margin-top:4px">'+esc(x.feesNote)+'</div>':'')+(x.fbo!==undefined&&x.fbo!==null?'<div class="row" style="margin-top:4px"><span class="grow muted">FBO / кросс-докинг</span><b>'+x.fbo+'</b></div>':'')+'<div class="row" style="margin-top:4px"><span class="grow muted">Реклама</span><b>'+x.ads+'</b></div>';if(!x.breakdown)return '<div'+sortAttrs+' class="item" style="margin-top:8px'+(x.action?';cursor:pointer':'')+'"'+(x.action?' role="button" tabindex="0" onclick="'+esc(x.action)+'" onkeydown="'+esc("if(event.key==='Enter'||event.key===' '){event.preventDefault();"+x.action+"}")+'"':'')+'>'+content+'</div>';if(market==='Kaspi'&&x.productKey!==undefined)return '<details'+sortAttrs+' class="item" data-kaspi-period-breakdown data-product-key="'+esc(encodeURIComponent(String(x.productKey)))+'" ontoggle="loadKaspiProductBuyouts(this)" style="margin-top:8px"><summary class="report-disclosure-summary" style="cursor:pointer;list-style:none">'+content+'<div class="report-disclosure-toggle">По заказам <span class="arrow">▾</span></div></summary><div class="report-disclosure-body" data-kaspi-order-list><div class="muted">Загружаю заказы этого товара…</div></div></details>';const rows=x.breakdown.map(r=>'<div class="row" style="margin-top:7px"><span class="grow muted">'+esc(r.label)+'</span><b>'+esc(r.text)+'</b></div>').join('');return '<details'+sortAttrs+' class="item" '+(market==='Kaspi'?'data-kaspi-period-breakdown':'data-wb-period-breakdown')+' style="margin-top:8px"><summary class="report-disclosure-summary" style="cursor:pointer;list-style:none">'+content+'<div class="report-disclosure-toggle">Расчёт прибыли <span class="arrow">▾</span></div></summary><div class="report-disclosure-body"><b>За выбранный период</b>'+rows+'<div class="row" style="margin-top:10px;padding-top:8px;border-top:1px solid var(--line)"><span class="grow"><b>Прибыль за период</b></span><b>'+x.profit+'</b></div>'+(x.action?'<button type="button" class="btn full" style="margin-top:10px" onclick="'+esc(x.action)+'">По ШК</button>':'')+'</div></details>'}).join(''):'<div class="empty">'+esc(view.emptyText||'За период товаров нет')+'</div>';const custom=Number(days)===0&&typeof reportCustomRangeHtml==='function'?reportCustomRangeHtml():'';const goods='<h3 style="margin:14px 0 4px">Товары</h3>'+(sortable?storeProfitSortControls():'')+'<div'+(sortable?' data-report-profit-products':'')+'>'+cards+'</div>';showSheet('<div data-report-sheet><h3>'+esc(storeTitle(market))+'</h3>'+detailPeriodHtml(market,days)+custom+(view.note||'')+'<div class="item"><div class="row"><div class="grow"><div class="label">Приход</div><div class="num">'+view.incomeText+'</div></div><div class="right"><div class="label">Расход</div><div class="num">'+view.expenseText+'</div></div></div></div><div class="item" style="margin-top:8px;padding:11px"><b>Детализация</b>'+lines+'<div class="row" style="margin-top:9px;padding-top:8px;border-top:1px solid var(--line)"><span class="grow"><b>Чистая прибыль</b></span><b>'+view.profitText+'</b></div></div>'+(view.goodsHeader||'')+goods+(view.footer||'')+'</div>');if(sortable&&typeof sortStoreProfitRows==='function')sortStoreProfitRows()}
function kaspiBuyoutCard(order,breakdown=false){
 const expenses=breakdown===true?['commission','delivery','kaspiPay','otherFees'].map(key=>(order.lines||[]).reduce((sum,line)=>sum+(Number(line[key])||0),0)):null;
 const profit=order.unknownCost?'—':'≈ '+money(order.profit),date=order.at?new Intl.DateTimeFormat('ru-RU',{timeZone:'Asia/Almaty',day:'2-digit',month:'2-digit',year:'numeric'}).format(order.at):'Дата выкупа неизвестна';
 return '<div class="item" data-kaspi-buyout style="margin-top:8px;background:#fff"><div class="report-product-head"><div class="grow"><b>Заказ '+esc(order.code)+'</b><div class="muted">'+esc(date)+' · '+order.qty+' шт.</div></div><div class="right"><div class="label">До рекламы</div><b>'+profit+'</b></div></div><div class="row" style="margin-top:6px"><span class="grow muted">Продажи</span><b>'+money(order.revenue)+'</b></div><div class="row" style="margin-top:4px"><span class="grow muted">Себестоимость</span><b>'+(order.unknownCost?'—':money(order.cost))+'</b></div><div class="row" style="margin-top:4px"><span class="grow muted">Расходы Kaspi</span><b>≈ '+money(order.fees)+'</b></div>'+(expenses?'<details style="margin-top:5px"><summary class="muted">Расходы по операции</summary>'+['Комиссия','Логистика','Эквайринг','Прочие расходы'].map((label,i)=>'<div class="row"><span class="grow muted">'+label+'</span><b>≈ '+money(expenses[i])+'</b></div>').join('')+'</details>':'')+(order.unknownCost?'<div class="muted" style="margin-top:6px">Не хватает состава или себестоимости</div>':'')+'</div>';
}
function kaspiBuyoutsByProduct(model){const index=new Map();for(const order of model.buyouts||[]){const groups=new Map();for(const line of order.lines){const group=groups.get(line.key)||{...order,lines:[],qty:0,revenue:0,cost:0,fees:0,profit:0,unknownCost:false};group.lines.push(line);for(const key of ['qty','revenue','cost','fees','profit'])group[key]+=Number(line[key])||0;group.unknownCost=group.unknownCost||Boolean(line.unknownCost);groups.set(line.key,group)}for(const [key,group] of groups){const list=index.get(key)||[];list.push(group);index.set(key,list)}}return index}
window.loadKaspiProductBuyouts=async function(details,page=1){
 if(!details?.open)return;const context=window.__kaspiProductReport,body=details.querySelector('[data-kaspi-order-list]');if(!context||!body)return;
 const key=decodeURIComponent(details.dataset.productKey),active=()=>window.__kaspiProductReport===context&&details.isConnected&&details.open&&document.getElementById('modal')?.classList.contains('open');
 try{
  if(!context.promise)context.promise=loadKaspiOrders(context.days,{range:context.range}).then(snapshot=>kaspiBuyoutsByProduct(buildModel(snapshot,context.days,context.range,null,true))).catch(error=>{context.promise=null;throw error});
  const index=await context.promise;if(!active())return;const orders=index.get(key)||[],size=15,pages=Math.max(1,Math.ceil(orders.length/size)),current=Math.max(1,Math.min(pages,Math.floor(Number(page)||1))),pager=pages>1?'<div class="integration-actions" style="margin-top:10px"><button type="button" class="btn" '+(current===1?'disabled':'')+' onclick="loadKaspiProductBuyouts(this.closest(\'details\'),'+(current-1)+')">←</button><span>'+current+' / '+pages+'</span><button type="button" class="btn" '+(current===pages?'disabled':'')+' onclick="loadKaspiProductBuyouts(this.closest(\'details\'),'+(current+1)+')">→</button></div>':'';
  body.innerHTML='<b>Выкупы этого товара · '+orders.length+'</b>'+(orders.length?'<div class="muted" style="margin-top:6px">Прибыль по товару в каждом заказе — до рекламы. Реклама за период уже учтена в прибыли карточки товара.</div>'+orders.slice((current-1)*size,current*size).map(kaspiBuyoutCard).join(''):'<div class="muted" style="margin-top:6px">Отдельных завершённых выкупов в загруженной истории нет. Возвраты и реклама учитываются отдельно в итогах товара.</div>')+pager;
 }catch(error){if(active())body.innerHTML='<div class="muted">Не удалось загрузить заказы: '+esc(error.message||error)+'</div><button type="button" class="btn" onclick="loadKaspiProductBuyouts(this.closest(\'details\'))">Повторить</button>'}
};
function paintKaspiSheet(model,days){window.__kaspiProductReport={model,days,range:Number(days)===0&&typeof reportCustomFrom==='string'&&typeof reportCustomTo==='string'?{from:reportCustomFrom,to:reportCustomTo}:null,promise:null};const pv=reportProfitView(model),income=Number(model.revenue)||0,expense=(Number(model.cost)||0)+(Number(model.fees)||0)+(Number(model.ads)||0),products=(model.rows||[]).map(x=>{const unknown=x.unknownCost&&x.revenue>0,signed=v=>(Number(v)>0?'+ ':'')+money(v),approx=v=>'≈ '+signed(v);return{profitValue:unknown?null:x.profit!==null&&x.profit!==undefined&&Number.isFinite(Number(x.profit))?Number(x.profit):null,productKey:x.rowKey,name:x.name,sub:unknown?'себестоимость пока неизвестна':'',qty:Number(x.qty||0),sales:money(x.revenue),cost:unknown?'—':money(x.cost),fees:'≈ '+money(x.fees),ads:money(x.ads),profit:unknown?'—':'≈ '+money(x.profit),profitLabel:'Прибыль за период',feesLabel:'Расходы Kaspi',breakdown:[{label:'Выручка',text:signed(Number(x.revenue)||0)},{label:'Себестоимость',text:unknown?'—':signed(-Number(x.cost||0))},{label:'Комиссия Kaspi',text:approx(-Number(x.commission||0))},{label:'Kaspi Pay · эквайринг',text:approx(-Number(x.kaspiPay||0))},{label:'Логистика',text:Number(x.deliveryExplicit)>0?signed(-Number(x.delivery||0)):Number(x.delivery)?approx(-Number(x.delivery)):signed(0)},{label:'Сервисные удержания',text:approx(-Number(x.otherFees||0))},{label:'Реклама',text:signed(-Number(x.ads||0))}]}});paintStoreSheet('Kaspi',days,{incomeText:fmt(income),expenseText:fmt(expense),lines:[{label:'Продажи',text:fmt(model.revenue)},{label:'Расходы Kaspi',text:fmt(model.fees)},{label:'Реклама Kaspi',text:fmt(model.ads),action:"openReportAdsPanel('Kaspi')"},{label:'Себестоимость',text:fmt(model.cost)}],profitText:(pv.estimated?'≈ ':'')+fmt(pv.value),products,emptyText:'За выбранный период продаж нет',note:(model.adsDateMissing?'<div class="link-note">В старом импорте Kaspi есть только общая реклама за несколько дней. Для выбранного дня её точная сумма неизвестна и не включена в расчёт. Нужен файл Kaspi с разбивкой по датам.</div>':'')+'<div class="muted" style="margin:8px 0">Комиссия и сервисные удержания Kaspi — по расчётным ставкам. Прибыль ориентировочная.</div>'+(model.unknownRevenue>0?'<div class="link-note"><b>Выручка уже точная.</b> '+model.unknownOrders+' заказ(а) на '+fmt(model.unknownRevenue)+' без подтверждённой себестоимости, поэтому прибыль помечена знаком ≈.</div>':''),footer:'<div class="item" style="margin-top:10px"><b>Реклама Kaspi</b><div class="muted" style="margin-top:4px">За выбранный период: '+fmt(model.ads)+'</div><div class="integration-actions"><button class="btn dark" onclick="openKaspiAdsImport()">Загрузить рекламу</button><button class="btn" onclick="showKaspiAdsBreakdown('+days+')">Расходы</button><button class="btn" onclick="showKaspiAdsHistory()">История</button></div></div>'})}
function paintWbLiveSheet(model,market,days,live,view){
 const known=value=>value!==null&&value!==undefined&&Number.isFinite(Number(value)),byProduct=new Map(),usedAds=new Set();
 for(const row of model.products||[]){const pid=String(row.productId||'');if(pid)byProduct.set(pid,(byProduct.get(pid)||0)+(Number(row.advertising)||0))}
 const raw=(live?.products||[]).filter(x=>(Number(x.qty)||0)!==0),seen=new Set(raw.map(x=>wbLiveProductId(market,x)));
 for(const row of model.products||[])if(row.productId&&!seen.has(row.productId)&&Number(row.advertising)>0){raw.push({...row,qty:0,buyoutSum:0});seen.add(row.productId)}
 const products=raw.map(x=>{const pid=wbLiveProductId(market,x),qty=Number(x.qty)||0,cost=pid&&qty?wbRealizedFifoCost(pid,market,days,qty):0,costKnown=qty===0||Boolean(pid&&Number.isFinite(cost)&&Math.abs(cost)>0),name=pid?productNameById(pid,x.title||x.vendorCode):String(x.title||x.vendorCode||('WB '+x.nmId)),ads=pid&&!usedAds.has(pid)?byProduct.get(pid)||0:0;if(pid)usedAds.add(pid);return{action:typeof wbReportProductAuditAction==='function'?wbReportProductAuditAction(market,days,{...x,productId:pid,name}):'',name,sub:String(x.vendorCode||x.nmId||''),qty,sales:known(x.buyoutSum)&&(qty===0||Number(x.buyoutSum)!==0)?'≈ '+fmt(Number(x.buyoutSum)):'—',cost:costKnown?'≈ '+fmt(cost):'—',fees:'—',ads:fmt(ads),profit:'—'}});
 paintStoreSheet(market,days,{incomeText:'≈ '+fmt(view.revenue),expenseText:'—',lines:[{label:'Оперативные выкупы',text:'≈ '+fmt(view.revenue)},{label:'Расходы WB',text:'—'},{label:'Себестоимость',text:known(view.cost)?'≈ '+fmt(view.cost):'—'},{label:'Реклама WB',text:fmt(view.ads),action:"openReportAdsPanel('"+market+"')"}],profitText:'—',products,emptyText:'Состав выкупов WB ещё загружается',note:wbFinanceAvailabilityNote(model,view)+wbLiveCostCoverageNote(view,market,days),footer:'<button class="btn full" onclick="refreshWbFinance(\''+market+'\',this)">Обновить данные WB</button>'});
}
function paintWbSheet(model,market,days){const waiting=!model.financeAvailable,dash=v=>waiting?'—':fmt(v),approx=!model.complete,products=waiting?[]:(model.products||[]).filter(x=>Number(x.qty||0)!==0||Number(x.retailAmount||0)!==0||Number(x.advertising||0)>0).map(x=>{const pid=wbLiveProductId(market,x),qty=Number(x.qty)||0,costInfo=wbReportProductCost(x,pid,market,days),cost=costInfo.cost,format=Object.prototype.hasOwnProperty.call(x,'realizedCostKzt')?wbReportAmount:fmt,ads=Number(x.advertising)||0,profit=Number(x.netBeforeCost||0)-cost,signed=v=>(Number(v)>0?'+ ':'')+format(v);return {action:typeof wbReportProductAuditAction==='function'?wbReportProductAuditAction(market,days,{...x,productId:pid,name:pid?productNameById(pid,x.title||x.vendorCode):String(x.title||x.vendorCode||('WB '+x.nmId))}):'',name:pid?productNameById(pid,x.title||x.vendorCode):String(x.title||x.vendorCode||('WB '+x.nmId)),sub:String(x.vendorCode||x.nmId||''),qty,sales:fmt(x.retailAmount),cost:costInfo.known?(costInfo.estimated?'≈ ':'')+format(cost):'—',fees:format(Number(x.wbExpenses)||0),ads:format(ads),profit:costInfo.known?(costInfo.estimated?'≈ ':'')+format(profit):'—',breakdown:[{label:'Выручка',text:signed(Number(x.retailAmount)||0)},{label:'Комиссия WB · с НДС',text:x.forPay===null||x.forPay===undefined?'—':signed(-(Number(x.retailAmount||0)-Number(x.forPay||0)-Number(x.acquiring||0)))},{label:'Эквайринг',text:signed(-Number(x.acquiring||0))},{label:'Логистика',text:signed(-Number(x.delivery||0))},...[['Перевыставленная логистика','rebill'],['Хранение','storage'],['Приёмка','acceptance'],['Штрафы','penalty'],['Удержания · без рекламы','deduction']].filter(([,key])=>Number(x[key])).map(([label,key])=>({label,text:signed(-Number(x[key]))})),...(Number(x.additionalPayment)?[{label:'Доплаты WB',text:signed(Number(x.additionalPayment))}]:[]),{label:'Себестоимость',text:costInfo.known?(costInfo.estimated?'≈ ':'')+signed(-cost):'—'},{label:'Реклама',text:signed(-ads)}],profitLabel:'Прибыль за период',feesLabel:'Расходы за период',feesNote:Array.isArray(x.otherUnits)&&x.otherUnits.length&&x.otherUnitExpenses!==null?'В т. ч. по другим ШК: '+wbReportAmount(x.otherUnitExpenses)+' · '+x.otherUnits.length+' ШК':''}});const warn=waiting?'<div class="link-note"><b>Финансовый отчёт WB ожидается.</b> Нули вместо продаж и расходов не подставляются.</div>':((model.sync&&Number(model.sync.promotionOk)!==1?'<div class="link-note" style="border-color:#efb0b0;background:#fff4f4"><b>Расходы рекламы WB не обновились.</b> Последние сохранённые суммы остаются в отчёте.</div>':'')+(model.unmatchedAdvertising>0?'<div class="link-note">Реклама на '+fmt(model.unmatchedAdvertising)+' пока без однозначной привязки к товару. Она учтена в общей прибыли, но не распределена по товарам наугад.</div>':'')+(model.complete?'':'<div class="link-note">Часть себестоимости WB не подтверждена или рассчитана по закупкам. Известные суммы учтены, итог помечен знаком ≈.</div>'));paintStoreSheet(market,days,{incomeText:waiting?'—':fmt(model.revenue+model.adjustment),expenseText:waiting?'—':fmt(model.expenses+model.ads+model.cost),lines:[{label:'Продажи',text:dash(model.revenue)},{label:'Комиссия WB · без эквайринга',text:dash(model.commission)},{label:'Логистика',text:dash(model.logistics)},{label:'Хранение',text:dash(model.storage)},{label:'Корректировки',text:dash(model.adjustment)},{label:'Штрафы',text:dash(model.penalty)},{label:'Удержания (без рекламы)',text:dash(model.deduction)},{label:'Приёмка',text:dash(model.acceptance)},{label:'Эквайринг · уже в выплате',text:dash(model.acquiring)},{label:'Перевыставленная логистика',text:dash(model.rebill)},{label:'Себестоимость',text:waiting?'—':(approx?'≈ ':'')+fmt(model.cost)},...(Number(model.promotionDeduction)>0?[{label:'Списание WB Продвижение · для сверки',text:fmt(model.promotionDeduction)}]:[]),{label:'Реклама WB',text:fmt(model.ads),action:"openReportAdsPanel('"+market+"')"}],profitText:waiting?'—':(approx?'≈ ':'')+fmt(model.profit),products,emptyText:waiting?'Финансовая детализация WB ещё не загружена':'За период товаров нет',note:wbFinanceAvailabilityNote(model,{awaitingFinance:waiting})+warn+(Number(model.promotionDeduction)>0?'<div class="muted">В прибыли учтён расход рекламных кампаний за период. Списание WB Продвижение показано для сверки и повторно не вычитается.</div>':''),footer:'<button class="btn full" onclick="refreshWbFinance(\''+market+'\',this)">Обновить данные WB</button>'})}
function paintOzonSheet(summary,days){const empty=!summary||summary.empty,sales=Number(summary?.sales)||0,cost=Number(summary?.cost)||0,fbo=Math.max(0,Number(summary?.fbo)||0),fees=Number(summary?.platformFees??Math.max(0,(Number(summary?.fees)||0)-fbo))||0,ads=Number(summary?.ads)||0,adsUnavailable=Boolean(summary?.adsError),adsCell=summary?.adsPending?'загрузка…':(adsUnavailable?(summary?.adsLimited?'лимит Ozon':'недоступно'):null),products=empty?[]:(summary.products||[]).map(x=>({name:x.name||'Товар',sub:'',qty:Number(x.qty||0),sales:fmt(x.sales),cost:fmt(x.cost),fees:fmt(x.fees),fbo:fmt(x.fbo),ads:x.adsKnown===true?fmt(x.ads):(x.adsKnown===false?(adsCell||(!summary?.adsConfigured?'не подключена':'нет разбивки')):(adsCell||fmt(x.ads))),profit:fmt(x.profit),profitLabel:x.adsKnown===false?'До рекламы':'Прибыль'})),loose=Number(summary?.unallocatedAds)||0,over=Math.max(0,Number(summary?.performanceAdsOver)||0),skuAds=Math.max(0,Number(summary?.performanceAdsTotal)||0),looseFbo=Math.max(0,Number(summary?.unallocatedFbo)||0),adPeriod=summary?.adsFrom&&summary?.adsTo?String(summary.adsFrom)+' — '+String(summary.adsTo):'',retryText=summary?.adsRetryAt?new Date(Number(summary.adsRetryAt)).toLocaleString('ru-RU',{timeZone:'Asia/Almaty'})+' по Алматы':'',note=empty?'<div class="link-note">За выбранный период финансовых операций Ozon нет. Сервер хранит их примерно за 30 дней.</div>':(summary?.adsPending?'<div class="link-note">Реклама по дням: готово '+Number(summary.adsCoveredDays||0)+' из '+Number(summary.adsTotalDays||0)+' дней. Карточки обновятся автоматически.</div>':(adsUnavailable?'<div class="link-note">'+esc(String(summary.adsError||'Реклама по SKU недоступна'))+(retryText?' · повтор после '+esc(retryText):'')+'. Общая реклама '+fmt(ads)+' уже учтена в чистой прибыли.</div>':(summary?.adSource==='performance'?'<div class="link-note">Реклама по SKU: '+fmt(skuAds)+(adPeriod?' · период '+esc(adPeriod):'')+(loose>0.5?' · без привязки '+fmt(loose):'')+(over>0.5?' · Performance выше финансов Ozon на '+fmt(over):'')+'</div>':(loose>0.5?'<div class="link-note">Реклама на '+fmt(loose)+' пока не разложена по SKU. Сумма уже вычтена из общей прибыли.</div>':''))))+(looseFbo>0.5?'<div class="link-note">Кросс-докинг на '+fmt(looseFbo)+' учтён в общей прибыли, но пока не привязан к товару: Ozon не вернул достаточно данных по поставке/SKU.</div>':'');paintStoreSheet('Ozon',days,{incomeText:empty?'—':fmt(sales),expenseText:empty?'—':fmt(cost+fees+fbo+ads),lines:empty?[]:[{label:'Продажи',text:fmt(sales)},{label:'Расходы Ozon',text:fmt(fees)},{label:'Реклама Ozon',text:fmt(ads),action:"openReportAdsPanel('Ozon')"},{label:'Себестоимость',text:fmt(cost)},{label:'FBO / кросс-докинг',text:fmt(fbo)}],profitText:empty?'—':fmt(summary.profit),products,emptyText:empty?'нет операций':'За период товаров нет',note:(summary?.adsStale?'<div class="link-note">Показана сохранённая разбивка рекламы'+(summary.adsUpdatedAt?' · '+esc(new Date(summary.adsUpdatedAt).toLocaleString('ru-RU')):'')+'.</div>':'')+note,footer:'<div class="row" style="gap:8px;margin-top:10px"><button class="btn dark grow" onclick="openOzonProductProfit()">По товарам</button></div><button class="btn full" style="margin-top:8px" onclick="openOzonFinanceDetails()">Все операции Ozon</button>'})}
function paintOzonMain(summary){reportConfidenceNote('Ozon');const empty=!summary||summary.empty,set=(id,v)=>{const e=document.getElementById(id);if(e)e.textContent=v};set('rRevenue',empty?'—':fmt(summary.sales));set('rCost',empty?'—':fmt(summary.cost));set('rFees',empty?'—':fmt(summary.fees));set('rAds',empty?'—':fmt(summary.ads));set('rProfit',empty?'—':fmt(summary.profit));const box=document.getElementById('mpReport');if(box)box.innerHTML='<div class="item row" role="button" tabindex="0" style="cursor:pointer" onclick="openStoreDetail(\'Ozon\','+reportPeriod+')"><div class="grow"><b>Ozon</b><div class="muted">'+(empty?'нет операций за период':'приход '+fmt(summary.sales)+' · расход '+fmt((summary.cost||0)+(summary.fees||0)+(summary.ads||0)))+' · нажмите для детализации</div></div><b>'+(empty?'—':fmt(summary.profit))+'</b></div>'}
async function loadOzonSummary(days,{range=null}={}){if(Number(days)===0&&!range&&reportCustomFrom&&reportCustomTo)range={from:String(reportCustomFrom),to:String(reportCustomTo)};const key=periodCacheKey(days,range),old=ozonSummaryCache.get(key);if(old?.data&&Date.now()-old.at<120000)return old.data;if(old?.promise)return old.promise;const promise=(async()=>{let fn=typeof ozonStoreDetail==='function'?ozonStoreDetail:(typeof summarizeOzonReport==='function'?summarizeOzonReport:null);for(let i=0;!fn&&i<25;i++){await new Promise(r=>setTimeout(r,40));fn=typeof ozonStoreDetail==='function'?ozonStoreDetail:(typeof summarizeOzonReport==='function'?summarizeOzonReport:null)}if(!fn){ozonSummaryCache.delete(key);return {sales:0,cost:0,fees:0,ads:0,profit:0,qty:0,empty:true,products:[],missing:true}}const data=await fn(days,range);ozonSummaryCache.set(key,{at:Date.now(),data});return data})().catch(e=>{ozonSummaryCache.delete(key);throw e});ozonSummaryCache.set(key,{at:Date.now(),promise});return promise}
async function loadOzonMain(days,seq){try{const summary=await loadOzonSummary(days);if(seq!==renderSeq)return;paintOzonMain(summary)}catch(e){if(seq!==renderSeq)return;console.warn('Ozon report',e);for(const id of ['rRevenue','rCost','rFees','rAds','rProfit']){const el=document.getElementById(id);if(el)el.textContent='—'}const box=document.getElementById('mpReport');if(box)box.innerHTML='<div class="empty">Не удалось загрузить отчёт Ozon.</div>'}}
window.isOzonAdsRangeActive=function(days,range){if(window.activeProductSalesReport?.(days,range))return true;const match=(d,r)=>Number(d)===Number(days)&&(!range&&!r||range&&r&&range.from===r.from&&range.to===r.to);return ['all','Ozon'].includes(reportMarket)&&match(reportPeriod,Number(reportPeriod)===0?{from:reportCustomFrom,to:reportCustomTo}:null)||document.getElementById('modal')?.classList.contains('open')&&marketplaceReportContext?.market==='Ozon'&&match(marketplaceReportContext.days,marketplaceReportContext.range)};
window.onOzonSummary=function(days,summary,range=null){if(!summary)return;const key=periodCacheKey(days,range);ozonSummaryCache.set(key,{at:Date.now(),data:summary});window.refreshProductSalesReport?.(days,range);const sameRange=range?Number(reportPeriod)===0&&String(reportCustomFrom||'')===String(range.from||'')&&String(reportCustomTo||'')===String(range.to||''):Number(reportPeriod)===Number(days);if(sameRange&&reportMarket==='Ozon')paintOzonMain(summary);if(sameRange&&reportMarket==='all'){const ks=warmKaspi(days),wb1=warmWb('WB',days),wb2=warmWb('WB2',days);if(ks&&wb1&&wb2)paintCombined(days,ks,wb1,wb2,summary,false);}const modal=document.getElementById('modal'),sheet=document.getElementById('sheet'),html=String(sheet?.innerHTML||'');if(modal?.classList.contains('open')&&html.includes('Реклама Ozon')&&marketplaceReportContext?.market==='Ozon'&&Number(marketplaceReportContext.days)===Number(days)&&(!range||marketplaceReportContext.range?.from===range.from&&marketplaceReportContext.range?.to===range.to)){const scroll=sheet?.scrollTop||0;paintOzonSheet(summary,days);requestAnimationFrame(()=>{const next=document.getElementById('sheet');if(next)next.scrollTop=scroll;});}else if(sameRange&&modal?.classList.contains('open')&&html.includes('Ozon FBO · прибыль по товарам')&&typeof openOzonProductProfit==='function'){const scroll=sheet?.scrollTop||0;openOzonProductProfit();requestAnimationFrame(()=>{const next=document.getElementById('sheet');if(next)next.scrollTop=scroll;});}};
let storeDetailSeq=0;
window.openStoreCustomPeriod=function(market){if(typeof reportCustomBounds==='function')reportCustomBounds();showSheet('<h3>Свой период · '+esc(storeTitle(market))+'</h3><div class="two"><div class="field"><label>Дата с</label><input id="storeDetailFrom" type="date" value="'+esc(reportCustomFrom)+'"></div><div class="field"><label>Дата по</label><input id="storeDetailTo" type="date" value="'+esc(reportCustomTo)+'"></div></div><button class="btn dark full" onclick="applyStoreCustomPeriod(\''+market+'\')">Показать отчёт</button>')};
window.applyStoreCustomPeriod=function(market){const from=String(document.getElementById('storeDetailFrom')?.value||''),to=String(document.getElementById('storeDetailTo')?.value||'');if(!reportDateTimestamp(from)||!reportDateTimestamp(to)||reportDateTimestamp(from)>reportDateTimestamp(to))return alert('Проверьте даты периода.');reportCustomFrom=from;reportCustomTo=to;reportPeriodPreset=0;reportPeriod=0;state.settings.reportPeriodPreset=0;state.settings.reportPeriod=0;state.settings.reportCustomFrom=from;state.settings.reportCustomTo=to;state.settings.reportPeriodUpdatedAt=Date.now();rememberReportPeriodUiPreference();if(document.querySelector('#reports.view.active'))renderReports();openStoreDetail(market,0)};
window.openStoreDetail=async function(market,days){days=days===undefined||days===null?reportPeriod:Number(days);if(!['Kaspi','WB','WB2','WB3','Ozon'].includes(market))return;marketplaceReportContext={market,days};marketplaceReportContext.range=Number(days)===0?{from:reportCustomFrom,to:reportCustomTo}:null;const seq=++storeDetailSeq,title=storeTitle(market);try{if(market==='Kaspi'){const cached=warmKaspi(days);if(cached){paintKaspiSheet(cached,days);return}showSheet('<h3>'+esc(title)+'</h3>'+detailPeriodHtml(market,days)+'<div class="empty">Загружаю детализацию…</div>');const model=buildModel(await loadKaspiOrders(days),days);if(seq!==storeDetailSeq)return;paintKaspiSheet(model,days);return}if((market==='WB'||market==='WB2'||market==='WB3')){const daily=[-1,1].includes(Number(days)),cached=warmWb(market,days);if(cached&&!daily){paintWbSheet(cached,market,days);return}showSheet('<h3>'+esc(title)+'</h3>'+detailPeriodHtml(market,days)+'<div class="empty">Загружаю детализацию…</div>');const [model,live]=await Promise.all([loadWbModel(market,days),daily&&typeof ensureWbLiveOverview==='function'?ensureWbLiveOverview(market,days).catch(()=>null):Promise.resolve(null)]);if(seq!==storeDetailSeq)return;const view=resolvedWbReportStats(model,live,market,days);if(view.useLive)paintWbLiveSheet(model,market,days,live,view);else paintWbSheet(model,market,days);return}const key=cacheKey(days),cached=ozonSummaryCache.get(key);if(cached?.data&&Date.now()-cached.at<120000){paintOzonSheet(cached.data,days);return}showSheet('<h3>'+esc(title)+'</h3>'+detailPeriodHtml(market,days)+'<div class="empty">Загружаю детализацию…</div>');const summary=await loadOzonSummary(days);if(seq!==storeDetailSeq)return;paintOzonSheet(summary,days)}catch(e){if(seq!==storeDetailSeq)return;showSheet('<h3>'+esc(title)+'</h3>'+detailPeriodHtml(market,days)+'<div class="empty">Не удалось загрузить детализацию: '+esc(String(e.message||e))+'</div>')}};
function paintCombined(days,ks,wb1,wb2,ozon,ozonPending,wb1Live=null,wb2Live=null){reportConfidenceNote('all',[wb1,wb2]);const kp=reportProfitView(ks),w1=resolvedWbReportStats(wb1,wb1Live,'WB',days),w2=resolvedWbReportStats(wb2,wb2Live,'WB2',days),known=v=>v!==null&&v!==undefined&&Number.isFinite(Number(v)),expense=v=>known(v.cost)&&known(v.fees)?Number(v.cost)+Number(v.fees)+Number(v.ads||0):null,tot={revenue:Number(ks.revenue)||0,cost:Number(ks.cost)||0,fees:Number(ks.fees)||0,ads:Number(ks.ads)||0,profit:Number(kp.value)||0};for(const w of[w1,w2]){tot.revenue+=Number(w.revenue)||0;tot.cost+=known(w.cost)?Number(w.cost):0;tot.fees+=known(w.fees)?Number(w.fees):0;tot.ads+=Number(w.ads)||0;if(known(w.profit))tot.profit+=Number(w.profit)}if(!ozonPending&&ozon&&Number.isFinite(ozon.sales)){tot.revenue+=Number(ozon.sales)||0;tot.cost+=Number(ozon.cost)||0;tot.fees+=Number(ozon.fees)||0;tot.ads+=Number(ozon.ads)||0;if(Number.isFinite(Number(ozon.profit)))tot.profit+=Number(ozon.profit)||0}const set=(id,v)=>{const e=document.getElementById(id);if(e)e.textContent=fmt(v)};set('rRevenue',tot.revenue);set('rCost',tot.cost);set('rFees',tot.fees);for(const id of ['rRevenue','rCost','rFees']){const el=document.getElementById(id);if(el)el.textContent='≈ '+el.textContent}set('rAds',tot.ads);const wbProfitKnown=known(w1.profit)&&known(w2.profit);document.getElementById('rProfit').textContent=wbProfitKnown?'≈ '+fmt(tot.profit):'—';const row=(name,sub,value,action)=>'<div class="item row" role="button" tabindex="0" style="cursor:pointer" onclick="'+action+'"><div class="grow"><b>'+name+'</b><div class="muted">'+sub+'</div></div><b>'+(value===null?'—':'≈ '+fmt(value))+'</b></div>',wbSub=(view,model)=>view.useLive?'выкупы ≈ '+fmt(view.revenue)+' · '+Number(view.qty||0)+' шт. · расход '+(expense(view)===null?'—':'≈ '+fmt(expense(view))):!view.financeAvailable?'данные продаж WB ожидаются · реклама '+fmt(model.ads):'приход '+fmt(model.revenue+model.adjustment)+' · расход '+fmt(model.expenses+model.ads+model.cost),ozonSub=ozonPending?'загружаю…':!ozon?'не удалось загрузить':ozon.empty?'нет операций за период':'приход '+fmt(ozon.sales)+' · расход '+fmt((ozon.cost||0)+(ozon.fees||0)+(ozon.ads||0)),ozonValue=ozonPending?null:(ozon&&Number.isFinite(ozon.profit)?ozon.profit:null),box=document.getElementById('mpReport');if(box)box.innerHTML=row('Kaspi',ks.qty+' шт. · нажмите для детализации',kp.value,"openStoreDetail('Kaspi',"+days+")")+row('WB 1',wbSub(w1,wb1),known(w1.profit)?w1.profit:null,"openStoreDetail('WB',"+days+")")+row('WB 2',wbSub(w2,wb2),known(w2.profit)?w2.profit:null,"openStoreDetail('WB2',"+days+")")+row('Ozon',ozonSub,ozonValue,"openStoreDetail('Ozon',"+days+")")}
async function loadAllReports(days,seq){showLoading();try{const ozonTask=typeof loadOzonSummary==='function'?loadOzonSummary(days).catch(()=>null):(typeof summarizeOzonReport==='function'?summarizeOzonReport(days).catch(()=>null):Promise.resolve(null)),liveTask=[-1,1].includes(Number(days))&&typeof ensureWbLiveOverview==='function'?Promise.all([ensureWbLiveOverview('WB',Number(days)).catch(()=>null),ensureWbLiveOverview('WB2',Number(days)).catch(()=>null)]):Promise.resolve([null,null]);const [ks,wb1,wb2,ozon,live]=await Promise.all([loadKaspiOrders(days).then(s=>buildModel(s,days)),loadWbModel('WB',days),loadWbModel('WB2',days),ozonTask,liveTask]);if(seq!==renderSeq)return;if(ozon&&typeof ozonSummaryCache!=='undefined'&&ozonSummaryCache&&typeof cacheKey==='function')ozonSummaryCache.set(cacheKey(days),{at:Date.now(),data:ozon});paintCombined(days,ks,wb1,wb2,ozon,false,live?.[0]||null,live?.[1]||null)}catch(e){if(seq!==renderSeq)return;const box=document.getElementById('mpReport');if(box)box.innerHTML='<div class="empty">Не удалось загрузить общий отчёт: '+esc(String(e.message||e))+'</div>'}}
const productReportStores=[['Kaspi','kaspi'],['WB','wb'],['WB2','wb2'],['WB3','wb3'],['Ozon','ozon']];
const productReportAllTime=-2;
const productReportPeriods=[[1,'Сегодня'],[-1,'Вчера'],[7,'7 дней'],[30,'30 дней'],[180,'Полгода'],[365,'Год'],[productReportAllTime,'Всё время'],[0,'Свой период']];
const productReportSigns=[['all','Все'],['plus','В плюс'],['minus','В минус']];
let productReportSession=null;
function productReportStoreList(){
 return window.WB3_ONLY?[['WB','wb']]:productReportStores.filter(([market])=>market!=='WB3'||window.unifiedWarehouseEnabled);
}
function productReportStoreName(market){return window.WB3_ONLY&&market==='WB'?'WB3':storeTitle(market);}
function activeProductReport(days,range){
 const current=productReportSession;
 const reports=document.getElementById('reports');
 return !!current&&current.root===document.getElementById('productReportPage')&&!current.root.hidden&&reports?.classList.contains('active')&&reports.dataset.reportMode==='products'
  &&current.days===Number(days)&&periodCacheKey(days,current.range)===periodCacheKey(days,range);
}
function productReportMoney(value,estimated=false){
 return value==null||!Number.isFinite(Number(value))?'—':(estimated?'≈ ':'')+wbReportAmount(value);
}
function productReportBounds(days,range){
 if(range)return explicitRangeBounds(range);
 const day=86400000,today=Math.floor((Date.now()+18000000)/day)*day-18000000;
 if(Number(days)===productReportAllTime)return {start:Date.parse('2025-01-01T00:00:00+05:00'),end:today+day};
 return Number(days)===-1?{start:today-day,end:today}:{start:today-(Math.max(1,Number(days)||1)-1)*day,end:today+day};
}
// Prepared product days are already summed by Railway. The last exact selection
// is kept in this browser session, so a reload can show it before refreshing.
const preparedProductReportCache=new Map(),PREPARED_PRODUCT_REPORT_KEY='milioner_prepared_product_report_v2';
function preparedProductReportKey(s){const b=productReportBounds(s.days,s.range);return JSON.stringify([s.days===productReportAllTime?'all':b.start,b.end,productReportStoreList().map(x=>x[0])])}
function readPreparedProductReportLocal(key){
 if(preparedProductReportCache.has(key))return preparedProductReportCache.get(key);
 try{const saved=JSON.parse(sessionStorage.getItem(PREPARED_PRODUCT_REPORT_KEY)||'null');return saved?.key===key&&Array.isArray(saved.stores)?saved.stores:null}catch{return null}
}
function storePreparedProductReportLocal(key,stores){
 // A failed store request must not erase previously displayed saved figures.
 preparedProductReportCache.set(key,stores);while(preparedProductReportCache.size>5)preparedProductReportCache.delete(preparedProductReportCache.keys().next().value);
 try{sessionStorage.setItem(PREPARED_PRODUCT_REPORT_KEY,JSON.stringify({key,stores}))}catch{}
}
function hydratePreparedProductReport(stores){
 const metrics=new Map(),coverage={};
 for(const store of stores){
  const market=store.market;coverage[market]=store.coverage;
  for(const row of store.rows||[]){
   if(!row.buyouts)continue;
   const id=String(row.productId),part=metrics.get(id)||{sources:{}};
   part.sources[market]=row.buyouts;metrics.set(id,part);
  }
 }
 metrics.coverage=coverage;
 return metrics;
}
function applyPreparedProductReport(s,stores){
 s.metrics=hydratePreparedProductReport(stores);s.preparedStores=stores;
}
async function loadPreparedProductReport(s,force=false){
 const serial=++s.serial,key=preparedProductReportKey(s),{start,end}=productReportBounds(s.days,s.range);
 const old=readPreparedProductReportLocal(key);
 s.loading=true;s.preparedStores=null;s.metrics=null;
 if(old)applyPreparedProductReport(s,old);paintProductReport();
 const query=(s.days===productReportAllTime?'?allTime=1':'?from='+start)+'&to='+end+'&market=',url=MILLIONER_API+'/api/product-report-prepared'+query;
 const requests=[apiJson(url+(window.WB3_ONLY?'WB':'all'))];if(window.unifiedWarehouseEnabled)requests.push(apiJson(url+'WB3'));
 const settled=await Promise.allSettled(requests);
 if(productReportSession!==s||s.serial!==serial||preparedProductReportKey(s)!==key)return;
 const incoming=settled.filter(r=>r.status==='fulfilled'&&r.value?.ok!==false&&r.value).flatMap(r=>Array.isArray(r.value.stores)?r.value.stores:[r.value]);
 const byMarket=new Map((old||[]).map(store=>[store.market,store]));for(const store of incoming)if(store.market&&Array.isArray(store.rows))byMarket.set(store.market,store);
 const stores=[...byMarket.values()];
 s.loading=false;s.loadedAt=Date.now();
 if(stores.length){applyPreparedProductReport(s,stores);storePreparedProductReportLocal(key,stores)}
 paintProductReport();
}
function productReportQtyText(qty){return qty==null?'—':qty+' шт.'}
function productReportProduct(item,metric,coverage,stores){
 const parts=stores.map(([market,field])=>{
  const values=metric?.sources?.[market],linked=!!values||Boolean(item[field])||Boolean(item[field+'Aliases']?.length);
  return {market,values,linked,coverage:coverage[market]||'missing'};
 });
 const available=parts.filter(part=>part.values?.detail?.profitKnown);
 const partial=parts.some(part=>part.linked&&(part.coverage!=='ready'||part.values&&!part.values.detail?.profitKnown||part.values?.detail?.estimated));
 const hasActivity=parts.some(({values})=>values&&(values.qty||values.ads||values.profit||values.detail?.revenue||values.detail?.fees||values.detail?.fbo));
 const knownQty=parts.filter(part=>part.values?.qty>0||part.coverage==='ready'&&part.linked);
 const qty=knownQty.length?knownQty.reduce((n,part)=>n+(part.values?.qty||0),0):null;
 const profit=available.length?available.reduce((n,part)=>n+part.values.profit,0):metric&&knownQty.length&&!hasActivity&&!partial?0:null;
 return {item,parts,qty,profit,partial,hasActivity};
}
function productReportCard(row,opened,rank){
 const {item,parts}=row,marketNames=parts.filter(part=>part.linked).map(part=>productReportStoreName(part.market)).join(' · ');
 const tone=row.profit<0?'color:#a12639':row.profit>0?'color:#166744':'';
 const labels=[['Выручка','revenue'],['Себестоимость','cost'],['Расходы','fees'],['FBO / кросс-докинг','fbo']];
 return '<details class="item product-report-card" data-product-report-item="'+esc(item.id)+'"'+(opened.has(String(item.id))?' open':'')+'>'
  +'<summary class="row" style="cursor:pointer;list-style:none"><span class="product-report-rank" aria-label="Позиция '+rank+'">'+rank+'.</span><span class="grow" style="min-width:0;overflow-wrap:anywhere"><b>'+esc(item.name)+'</b>'
  +(marketNames?'<span class="muted" style="display:block">'+esc(marketNames)+'</span>':'')+'</span>'
  +'<span style="flex:none;text-align:right"><b style="'+tone+'">'+productReportMoney(row.profit,row.partial)+'</b><span class="muted" style="display:block">'+productReportQtyText(row.qty)+'</span></span><span aria-hidden="true">⌄</span></summary>'
  +parts.map(({market,values,linked,coverage})=>{
   const d=values?.detail,profit=d?.profitKnown?values.profit:null;
   const status=!linked?'Нет привязки':coverage==='missing'?'Данные за период недоступны':!values?(coverage==='partial'?'Данные за период неполные':'Без операций'):!d?.profitKnown?(d?.cost==null&&d?.revenue!=null?'Нет себестоимости':'Прибыль пока неизвестна'):!d.adsKnown?'Прибыль до неучтённой рекламы':'';
   return '<div style="border-top:1px solid #eee;margin-top:8px;padding-top:6px"><div class="row"><b class="grow">'+esc(productReportStoreName(market))+'</b>'
    +'<span>'+(values&&coverage!=='missing'?values.qty+' шт.':linked&&coverage==='ready'?'0 шт.':'—')+'</span><b>'+productReportMoney(profit,d?.estimated||coverage==='partial')+'</b></div>'
    +(d?'<div class="muted" style="line-height:1.5">'+labels.filter(([,key])=>key!=='fbo'||d.fbo).map(([label,key])=>label+' '+productReportMoney(d[key])).concat('Реклама '+productReportMoney(d.adsKnown?values.ads:null)).join(' · ')+'</div>':'')
    +(status?'<div class="muted">'+status+'</div>':'')
    +(linked&&['Kaspi','WB','WB2'].includes(market)?'<button type="button" class="btn" style="margin-top:6px" data-product-report-audit="'+market+'" data-product-id="'+esc(item.id)+'">Детализация операций</button>':'')+'</div>';
  }).join('')+'</details>';
}
function kaspiProductAuditRange(s){
 const bounds=productReportBounds(s.days,s.range),store=s.preparedStores?.find(x=>x.market==='Kaspi');
 const start=s.days===productReportAllTime&&Number(store?.from)>0?Number(store.from):bounds.start;
 const date=t=>new Date(t+18000000).toISOString().slice(0,10);
 return {from:date(start),to:date(bounds.end-1)};
}
async function collectKaspiProductAudit(snapshot,range,productId,active=()=>true){
 const id=String(productId),bounds=explicitRangeBounds(range),opening=state.settings?.reportStoreStarts?.Kaspi;
 const grouped=new Map(),prepared={groups:localOrderGroups(),saved:savedSalesMap()};
 for(const order of snapshot.orders||[]){
  const at=Number(order.completionDate);
  if(!(at>=bounds.start&&at<bounds.end))continue;
  const day=new Date(at+18000000).toISOString().slice(0,10);
  if(opening&&day<opening)continue;
  const list=grouped.get(day)||[];list.push(order);grouped.set(day,list);
 }
 const orders=[],totals={qty:0,revenue:0,cost:0,fees:0,ads:0,profit:0,commission:0,kaspiPay:0,delivery:0,otherFees:0,unknownCost:false};
 for(let at=bounds.start;at<bounds.end;at+=86400000){
  if(!active())return null;
  const day=new Date(at+18000000).toISOString().slice(0,10);
  if(opening&&day<opening)continue;
  // Use the same daily calculation as the prepared report, including the
  // seller-delivery pool and cost snapshots. Only this product is displayed.
  const dailyOrders=grouped.get(day)||[];
  const model=buildModel({orders:dailyOrders,returns:[]},0,{from:day,to:day},prepared,true);
  const row=model.rows.find(x=>String(x.productId)===id);
  if(row){
   for(const key of ['qty','revenue','cost','fees','ads','profit','commission','kaspiPay','delivery','otherFees'])totals[key]+=Number(row[key])||0;
   totals.unknownCost=totals.unknownCost||Boolean(row.unknownCost);
  }
  orders.push(...(kaspiBuyoutsByProduct(model).get(id)||[]));
  if((at-bounds.start)/86400000%8===0)await reportYieldUi();
 }
 orders.sort((a,b)=>b.at-a.at||String(a.code).localeCompare(String(b.code)));
 return {orders,totals,historyIncomplete:Boolean(snapshot.historyIncomplete),unlinkedReturns:(snapshot.returns||[]).length};
}
let kaspiProductAuditSession=null;
function paintKaspiProductAudit(session,page=1){
 const root=document.getElementById('kaspiProductAudit');if(!root||kaspiProductAuditSession!==session)return;
 const {item,range,result,expected}=session,body=root.querySelector('[data-kaspi-audit-body]');
 if(!result||!body)return;
 const {orders,totals}=result,d=expected?.detail;
 const known=(v)=>v!=null&&Number.isFinite(Number(v)),amount=(v,approx=false)=>known(v)?(approx?'≈ ':'')+money(v):'—';
 const diff=(a,b)=>known(a)&&known(b)&&Math.abs(Number(a)-Number(b))>.011;
 const mismatch=expected&&(diff(totals.qty,expected.qty)||diff(totals.revenue,d?.revenue)||diff(totals.fees,d?.fees)||diff(totals.ads,expected.ads)||diff(totals.unknownCost?null:totals.cost,d?.cost)||diff(totals.unknownCost?null:totals.profit,d?.profitKnown?expected.profit:null));
 const lines=[['Продано',totals.qty+' шт.'],['Выручка',amount(totals.revenue)],['Себестоимость',amount(totals.unknownCost?null:totals.cost)],['Комиссия Kaspi',amount(totals.commission,true)],['Логистика',amount(totals.delivery,true)],['Эквайринг',amount(totals.kaspiPay,true)],['Прочие расходы',amount(totals.otherFees,true)],['Реклама',amount(totals.ads)],['Прибыль',amount(totals.unknownCost?null:totals.profit,true)]];
 const size=30,pages=Math.max(1,Math.ceil(orders.length/size)),current=Math.max(1,Math.min(pages,Number(page)||1));
 body.innerHTML=(result.historyIncomplete?'<div class="link-note">История Kaspi неполная. Показаны доступные продажи.</div>':'')
  +(mismatch?'<div class="link-note">Детализация по текущим операциям отличается от сохранённой сводки: '+esc(String(expected.qty??'—'))+' шт. · '+amount(d?.profitKnown?expected.profit:null,true)+'. Дневные отчёты обновляются на сервере.</div>':'')
  +'<div class="item">'+lines.map(([label,value])=>'<div class="row" style="margin:4px 0"><span class="grow muted">'+esc(label)+'</span><b>'+esc(value)+'</b></div>').join('')+'</div>'
  +'<div class="muted" style="margin-top:8px">Расходы по расчётным ставкам. Прибыль каждой продажи до рекламы; реклама учтена один раз в итоге.</div>'
  +(result.unlinkedReturns?'<div class="muted">Возвраты без состава не распределены по товарам.</div>':'')
  +'<b style="display:block;margin-top:10px">Продажи · '+orders.length+'</b>'
  +(orders.length?orders.slice((current-1)*size,current*size).map(order=>kaspiBuyoutCard(order,true)).join(''):'<div class="empty">Нет завершённых продаж в доступной истории.</div>')
  +(pages>1?'<div class="row" style="margin-top:8px"><button class="btn grow" data-kaspi-audit-page="'+(current-1)+'" '+(current===1?'disabled':'')+'>←</button><span>'+current+' / '+pages+'</span><button class="btn grow" data-kaspi-audit-page="'+(current+1)+'" '+(current===pages?'disabled':'')+'>→</button></div>':'');
}
async function openKaspiProductAudit(item,s,backToReport){
 const range=kaspiProductAuditRange(s),session={item,range,expected:s.metrics?.get(String(item.id))?.sources?.Kaspi,backToReport};
 kaspiProductAuditSession=session;
 showSheet('<div id="kaspiProductAudit" data-report-sheet><h3>'+esc(item.name)+'</h3><div class="muted">Kaspi · '+esc(range.from.split('-').reverse().join('.'))+' — '+esc(range.to.split('-').reverse().join('.'))+'</div><div data-kaspi-audit-body><div class="empty">Загружаю продажи…</div></div><button type="button" class="btn full" style="margin-top:12px" data-kaspi-audit-back>Назад к отчёту</button></div>');
 const root=document.getElementById('kaspiProductAudit'),active=()=>kaspiProductAuditSession===session&&root?.isConnected&&document.getElementById('modal')?.classList.contains('open');
 if(!root)return;
 root.addEventListener('click',event=>{const b=event.target.closest('button');if(!b)return;if(b.hasAttribute('data-kaspi-audit-back'))backToReport();else if(b.dataset.kaspiAuditPage)paintKaspiProductAudit(session,Number(b.dataset.kaspiAuditPage));else if(b.hasAttribute('data-kaspi-audit-retry'))openKaspiProductAudit(item,s,backToReport)});
 try{
  const snapshot=await loadKaspiOrders(0,{range});
  if(!active())return;
  session.result=await collectKaspiProductAudit(snapshot,range,item.id,active);
  if(active()&&session.result)paintKaspiProductAudit(session);
 }catch(error){if(active())root.querySelector('[data-kaspi-audit-body]').innerHTML='<div class="empty">Не удалось загрузить продажи: '+esc(String(error.message||error))+' <button type="button" class="btn" data-kaspi-audit-retry>Повторить</button></div>'}
}
function paintProductReport(){
 const s=productReportSession;
 if(!s)return;
 const node=s.root.querySelector('[data-product-report-results]');
 if(!s.metrics){node.innerHTML=s.loading?'<div class="empty" role="status">Загружаю продажи и прибыль…</div>':'<div class="empty">Отчёт недоступен. <button type="button" class="btn" data-product-report-retry>Повторить</button></div>';return;}
 const coverage=s.metrics?.coverage||{},stores=productReportStoreList(),needle=normalizeName(s.query);
 const rows=(state.products||[]).filter(item=>!needle||productSearchHaystack(item).includes(needle))
  .map(item=>productReportProduct(item,s.metrics?.get(String(item.id)),coverage,stores))
  .filter(row=>(needle||row.hasActivity)&&(s.sign==='all'||(s.sign==='plus'?row.profit>0:row.profit<0)));
 rows.sort((a,b)=>{
  const av=s.sort==='qty'?a.qty:a.profit,bv=s.sort==='qty'?b.qty:b.profit;
  if(av==null||bv==null){if(av!==bv)return av==null?1:-1;}
  return (s.direction==='ascending'?1:-1)*(av-bv)||a.item.name.localeCompare(b.item.name,'ru');
 });
 const incomplete=stores.filter(([market])=>coverage[market]!=='ready').map(([market])=>productReportStoreName(market));
 const unavailable=stores.every(([market])=>!coverage[market]||coverage[market]==='missing');
 const bounds=productReportBounds(s.days,s.range),defaultDays=(bounds.end-bounds.start)/86400000,allTime=s.days===productReportAllTime,savedStores=s.preparedStores||[];
 const total=allTime?stores.reduce((n,[market])=>n+(Number(savedStores.find(x=>x.market===market)?.totalDays)||defaultDays),0):stores.length*defaultDays,saved=savedStores.reduce((n,x)=>n+(Number(x.days)||0),0);
 const earliest=allTime?Math.min(...savedStores.map(x=>Number(x.from)).filter(t=>t>0)):Infinity;
 const historyNote=Number.isFinite(earliest)?' · история с '+new Date(earliest+18000000).toISOString().slice(0,10).split('-').reverse().join('.'):'';
 const preparedNote=window.PRODUCT_REPORT_PREPARED&&s.preparedStores?'<div class="muted" style="margin:6px 0">Дневные отчёты: '+saved+' / '+total+(saved<total?' · история готовится на сервере':' · сохранено')+historyNote+'</div>':'';
 node.innerHTML=preparedNote+(incomplete.length?'<div class="link-note">Данные неполные · '+esc(incomplete.join(', '))+'. Итоги по доступным операциям.</div>':'')
  +(unavailable&&!rows.length?(window.PRODUCT_REPORT_PREPARED?'<div class="empty">Склад готовит дневные отчёты. <button class="btn" type="button" data-product-report-retry>Обновить</button></div>':'<div class="empty">Продажи за период пока недоступны. <button class="btn" type="button" data-product-report-retry>Повторить</button></div>'):rows.length?'<div class="list" style="margin-top:8px">'+rows.map((row,i)=>productReportCard(row,s.opened,i+1)).join('')+'</div>':'<div class="empty">По этим условиям товаров нет</div>');
}
async function loadProductReport(force=false){
 const s=productReportSession;if(!s)return;
 if(window.PRODUCT_REPORT_PREPARED)return loadPreparedProductReport(s,force);
 const serial=++s.serial,days=s.days,range=s.range;
 s.loading=true;if(!force)s.metrics=null;paintProductReport();
 let metrics=null;try{metrics=await window.refreshProductPeriodStats({days,range,report:true},{force})}catch(error){console.warn('Product report',error)}
 if(productReportSession!==s||serial!==s.serial)return;
 s.loading=false;s.metrics=metrics;s.loadedAt=Date.now();paintProductReport();
}
function openProductSalesReport(refresh=false){
 const root=document.getElementById('productReportPage');
 if(!root)return;
 if(productReportSession?.root===root){
  const s=productReportSession;
  for(const button of root.querySelectorAll('[data-product-report-days]'))button.classList.toggle('active',Number(button.dataset.productReportDays)===s.days);
  if(refresh&&!s.loading&&Date.now()-(s.loadedAt||0)>=60000)loadProductReport(true);
  return;
 }
 const periods=productReportPeriods.filter(([days])=>days!==productReportAllTime||window.PRODUCT_REPORT_PREPARED);
 const selected=periods.some(([days])=>days===Number(reportPeriod))?Number(reportPeriod):30;
 const bounds=selected===productReportAllTime?productReportBounds(selected,null):periodBounds(selected);
 const asDate=t=>new Date(t+18000000).toISOString().slice(0,10);
 const initial={from:asDate(bounds.start),to:asDate(bounds.end-1)};
 root.innerHTML='<div class="period product-report-period">'+periods.map(([days,label])=>'<button type="button" class="chip'+(days===selected?' active':'')+'" data-product-report-days="'+days+'">'+label+'</button>').join('')+'</div>'
  +'<form data-product-report-range'+(selected===0?'':' hidden')+'><div class="product-report-dates">'
  +'<label class="field">С <input name="from" type="date" required value="'+initial.from+'"></label><label class="field">По <input name="to" type="date" required value="'+initial.to+'"></label><button class="btn" type="submit">Показать</button></div></form>'
  +'<div class="field"><input type="search" data-product-report-search aria-label="Поиск товара" placeholder="Название или артикул"></div>'
  +'<div class="product-report-filters"><button type="button" class="market-tab active" data-product-report-sign aria-label="Фильтр прибыли: Все. Нажмите для переключения">Все</button>'
  +'<select data-product-report-sort aria-label="Сортировка"><option value="profit">Прибыль</option><option value="qty">Продано</option></select>'
  +'<button type="button" class="btn product-report-direction" data-product-report-direction aria-label="От большего к меньшему. Нажмите для переключения">↓</button></div>'
  +'<div data-product-report-results></div>';
 const form=root.querySelector('[data-product-report-range]');
 const s={root,days:selected,range:selected===0?initial:null,query:'',sign:'all',sort:'profit',direction:'descending',opened:new Set(),serial:0};
 productReportSession=s;
 function changePeriod(days,range){
  s.days=days;s.range=range;
  for(const button of root.querySelectorAll('[data-product-report-days]'))button.classList.toggle('active',Number(button.dataset.productReportDays)===days);
  loadProductReport();
 }
 root.addEventListener('click',event=>{
  const b=event.target.closest('button');if(!b)return;
  const auditMarket=b.dataset.productReportAudit;
  if(auditMarket){
   const item=(state.products||[]).find(p=>String(p.id)===b.dataset.productId);
   if(!item)return;
   const backToReport=()=>{
    closeModal();
    if(!s.metrics&&!s.loading)loadProductReport();
    root.querySelectorAll('[data-product-report-item]').forEach(card=>{if(card.dataset.productReportItem===String(item.id))card.scrollIntoView?.({block:'nearest'});});
   };
   if(auditMarket==='Kaspi')openKaspiProductAudit(item,s,backToReport);
   else if(typeof window.openWbOperationAudit==='function'){
    const bounds=s.range?{start:Date.parse(s.range.from+'T00:00:00+05:00'),end:Date.parse(s.range.to+'T00:00:00+05:00')+86400000}:null;
    window.openWbOperationAudit(auditMarket,s.days===productReportAllTime?'all':s.days,bounds,{product:'p:'+item.id,item,mode:'operations',productOnly:true,backToReport});
   }
   return;
  }
  const {productReportDays:period}=b.dataset;
  if(period!==undefined){form.hidden=Number(period)!==0;if(form.hidden)changePeriod(Number(period),null);else form.elements.from.focus();}
  if(b.hasAttribute('data-product-report-sign')){
   const [sign,label]=productReportSigns[(productReportSigns.findIndex(([id])=>id===s.sign)+1)%productReportSigns.length];
   s.sign=sign;b.textContent=label;b.setAttribute('aria-label','Фильтр прибыли: '+label+'. Нажмите для переключения');paintProductReport();
  }
  if(b.hasAttribute('data-product-report-direction')){
   s.direction=s.direction==='ascending'?'descending':'ascending';b.textContent=s.direction==='ascending'?'↑':'↓';
   b.setAttribute('aria-label',(s.direction==='ascending'?'От меньшего к большему':'От большего к меньшему')+'. Нажмите для переключения');paintProductReport();
  }
  if(b.hasAttribute('data-product-report-retry'))loadProductReport(true);
 });
 root.addEventListener('submit',event=>{
  if(event.target!==form)return;
  event.preventDefault();const from=form.elements.from,to=form.elements.to;
  to.setCustomValidity(from.value>to.value?'Дата окончания раньше начала.':'');if(to.reportValidity())changePeriod(0,{from:from.value,to:to.value});
 });
 root.addEventListener('input',event=>{
  if(event.target.form===form)form.elements.to.setCustomValidity('');
  if(event.target.matches('[data-product-report-search]')){s.query=event.target.value;paintProductReport();}
 });
 root.addEventListener('change',event=>{
  if(event.target.matches('[data-product-report-sort]')){s.sort=event.target.value;paintProductReport();}
 });
 root.addEventListener('toggle',event=>{
  const id=event.target.dataset?.productReportItem;
  if(id&&root.contains(event.target)){if(event.target.open)s.opened.add(id);else s.opened.delete(id);}
 },true);
 loadProductReport();
}
window.activeProductSalesReport=activeProductReport;
window.refreshProductSalesReport=(days,range)=>{
 if(!window.PRODUCT_REPORT_PREPARED&&activeProductReport(days,range))loadProductReport(true);
};
window.ensureProductSalesReport=openProductSalesReport;

const selectedReportViews=new Map();
async function renderSelectedReports(){
 const seq=++renderSeq,ids=selectedStoreIds('reports'),days=reportPeriod;
 reportMarket=ids.length===1?ids[0]:'all';state.settings.reportMarket=reportMarket;
 cleanReportsDom();renderReportCustomRange();paintStoreSelection('reports',document.getElementById('reportMarketTabs'));
 document.getElementById('reportMarketTitle').textContent=ids.map(storeTitle).join(' + ');
 if(!ids.length){for(const id of ['rRevenue','rCost','rFees','rAds','rProfit']){const el=document.getElementById(id);if(el)el.textContent='—'}document.getElementById('mpReport').innerHTML='<div class="empty">Выберите магазины</div>';return}
 const viewKey=ids.join(',')+':'+periodCacheKey(days),savedView=selectedReportViews.get(viewKey);
 if(savedView){for(const [id,value]of Object.entries(savedView.kpis)){const el=document.getElementById(id);if(el)el.textContent=value}const box=document.getElementById('mpReport');if(box)box.innerHTML=savedView.html}
 else showLoading(reportMarket);
 const settled=await Promise.allSettled(ids.map(async market=>{
  if(market==='Kaspi'){let model=warmKaspi(days);if(!model){await loadKaspiOrders(days);model=warmKaspi(days)}return {market,model,view:{...model,profit:reportProfitView(model).value}}}
  if(market==='Ozon'){const model=await loadOzonSummary(days);return {market,model,view:{...model,revenue:model.sales,profit:model.missing?null:model.profit}}}
  const model=await loadWbModel(market,days),live=[-1,1].includes(Number(days))&&typeof ensureWbLiveOverview==='function'?await ensureWbLiveOverview(market,days).catch(()=>null):null;
  return {market,model,view:resolvedWbReportStats(model,live,market,days)};
 }));
 if(seq!==renderSeq)return;
 const rows=settled.map((r,i)=>r.status==='fulfilled'?r.value:{market:ids[i],error:String(r.reason?.message||r.reason)}),known=v=>v!=null&&Number.isFinite(Number(v));
 for(const [id,key]of [['rRevenue','revenue'],['rCost','cost'],['rFees','fees'],['rAds','ads'],['rProfit','profit']]){const values=rows.map(r=>r.view?.[key]),good=values.filter(known),partial=good.length<rows.length,el=document.getElementById(id);if(el)el.textContent=good.length?(partial?'≈ ':'')+fmt(good.reduce((n,v)=>n+Number(v),0)):'—';}
 document.getElementById('reportMarketTitle').textContent=ids.map(storeTitle).join(' + ');
 const box=document.getElementById('mpReport');if(box)box.innerHTML=rows.map(r=>'<div class="item row" '+(!r.error?'role="button" tabindex="0" onclick="openStoreDetail(\''+r.market+'\','+days+')"':'')+'><div class="grow"><b>'+esc(storeTitle(r.market))+'</b><div class="muted">'+(r.error?esc('Не удалось загрузить: '+r.error):!known(r.view.profit)?'Данные расходов и прибыли ожидаются':Number(r.view.qty||0)+' шт.')+'</div></div><b>'+(known(r.view?.profit)?fmt(r.view.profit):'—')+'</b></div>').join('');
 if(rows.every(r=>!r.error)){
  const kpis={};for(const id of ['rRevenue','rCost','rFees','rAds','rProfit'])kpis[id]=document.getElementById(id)?.textContent||'';
  selectedReportViews.set(viewKey,{kpis,html:box?.innerHTML||''});
  if(selectedReportViews.size>30)selectedReportViews.delete(selectedReportViews.keys().next().value);
 }else if(savedView){
  for(const [id,value]of Object.entries(savedView.kpis)){const el=document.getElementById(id);if(el)el.textContent=value}
  if(box)box.innerHTML=savedView.html+'<div class="link-note">Показан сохранённый отчёт. Обновление временно недоступно.</div>';
 }
 paintStoreSelection('reports',document.getElementById('reportMarketTabs'));
}
window.renderSelectedStoreReports=()=>renderReports();
renderReports=function(){if(window.unifiedWarehouseEnabled){renderSelectedReports();return}const seq=++renderSeq;showLoading(reportMarket);cleanReportsDom();renderReportCustomRange();document.querySelectorAll('[data-report-period]').forEach(b=>b.classList.toggle('active',Number(b.dataset.reportPeriod)===reportPeriodPreset));setReportChrome();const days=reportPeriod;if(reportMarket==='all'){const ks=warmKaspi(days),wb1=warmWb('WB',days),wb2=warmWb('WB2',days),oz=ozonSummaryCache.get(cacheKey(days)),ozFresh=oz?.data&&Date.now()-oz.at<120000?oz.data:null;if(ks&&wb1&&wb2&&![-1,1].includes(Number(days))){paintCombined(days,ks,wb1,wb2,ozFresh,!ozFresh);if(!ozFresh)loadOzonSummary(days).then(o=>{if(seq===renderSeq&&reportMarket==='all')paintCombined(days,ks,wb1,wb2,o,false)}).catch(()=>{if(seq===renderSeq&&reportMarket==='all')paintCombined(days,ks,wb1,wb2,null,false)});return}const start=()=>{if(seq===renderSeq)loadAllReports(days,seq)};if(typeof summarizeOzonReport==='function'||typeof ozonStoreDetail==='function')start();else{let n=0;const wait=()=>{if(seq!==renderSeq)return;if(typeof summarizeOzonReport==='function'||typeof ozonStoreDetail==='function'||n++>25)start();else setTimeout(wait,40)};setTimeout(wait,40)}return}if(reportMarket==='Ozon'){const oz=ozonSummaryCache.get(cacheKey(days));if(oz?.data&&Date.now()-oz.at<120000){paintOzonMain(oz.data);return}loadOzonMain(days,seq);return}if((reportMarket==='WB'||reportMarket==='WB2'||reportMarket==='WB3')){const model=warmWb(reportMarket,days);if(model&&![-1,1].includes(Number(days))){renderWbCompact(model,reportMarket,days);return}loadWbMain(reportMarket,days,seq);return}const kaspi=warmKaspi(days);if(kaspi){renderKpis(kaspi);return}loadKaspiOrders(days).then(s=>{if(seq!==renderSeq)return;renderKpis(warmKaspi(days)||buildModel(s,days))}).catch(e=>{if(seq!==renderSeq)return;console.warn('Kaspi report orders',e);for(const id of['rRevenue','rCost','rFees','rAds','rProfit']){const el=document.getElementById(id);if(el)el.textContent='—'}const box=document.getElementById('mpReport');if(box)box.innerHTML='<div class="empty">Не удалось загрузить выкупы Kaspi. Нажмите обновить.</div>'})};
marketplaceProductStats=function(market,days=reportPeriod){if(market!=='Kaspi')return baseStats(market,days);const cached=orderCache.get(cacheKey(days))?.data;return cached?buildModel(cached,days).rows:baseStats(market,days)};
function renderSheetModel(model,days){const custom=Number(days)===0?reportCustomRangeHtml():'';const buttons='<div class="period" style="margin-top:0"><button class="chip '+(days===1?'active':'')+'" onclick="setMarketplaceReportPeriod(1)">Сегодня</button><button class="chip '+(days===-1?'active':'')+'" onclick="setMarketplaceReportPeriod(-1)">Вчера</button><button class="chip '+(days===7?'active':'')+'" onclick="setMarketplaceReportPeriod(7)">7 дней</button><button class="chip '+(days===30?'active':'')+'" onclick="setMarketplaceReportPeriod(30)">30 дней</button><button class="chip '+(![-1,1,7,30].includes(days)?'active':'')+'" onclick="setMarketplaceReportPeriod(0)">Свой период</button></div>',card=(l,v)=>'<div class="card"><div class="label">'+l+'</div><div class="num">'+v+'</div></div>',pv=reportProfitView(model),profitText=(pv.estimated?'≈ ':'')+money(pv.value),summary='<div class="cards">'+card('Продажи',money(model.revenue))+card('Себестоимость',money(model.cost))+card('Расходы Kaspi',money(model.fees))+card('Реклама',money(model.ads))+card('Прибыль',profitText)+'</div>',ads='<div class="item" style="margin-top:10px"><b>Реклама Kaspi</b><div class="muted" style="margin-top:4px">За выбранный период: '+money(model.ads)+'</div><div class="integration-actions"><button class="btn dark" onclick="openKaspiAdsImport()">Загрузить рекламу</button><button class="btn" onclick="showKaspiAdsBreakdown('+days+')">Расходы</button><button class="btn" onclick="showKaspiAdsHistory()">История</button></div></div>',body=model.rows.length?model.rows.map((x,i)=>'<tr><td><b>'+(sortable?'<span data-profit-rank>'+(i+1)+'. </span>':(i+1)+'. ')+esc(x.name)+'</b>'+(x.unknownCost&&x.revenue>0?'<div class="muted">себестоимость пока неизвестна</div>':'')+'</td><td>'+Number(x.qty||0)+' шт.</td><td>'+money(x.revenue)+'</td><td>'+(x.unknownCost&&x.revenue>0?'—':money(x.cost))+'</td><td>'+money(x.fees)+'</td><td>'+money(x.ads)+'</td><td><b>'+(x.unknownCost&&x.revenue>0?'—':money(x.profit))+'</b></td></tr>').join(''):'<tr><td colspan="7">За выбранный период продаж нет</td></tr>',table='<div class="kaspi-audit-scroll" style="margin-top:12px"><table class="kaspi-audit-table" style="min-width:850px"><thead><tr><th>Товар</th><th>Кол.</th><th>Продажи</th><th>Себестоимость</th><th>Расходы Kaspi</th><th>Реклама</th><th>Прибыль</th></tr></thead><tbody>'+body+'</tbody></table></div>',warn=model.unknownRevenue>0?'<div class="link-note"><b>Выручка уже точная.</b> '+model.unknownOrders+' заказ(а) на '+money(model.unknownRevenue)+' без подтверждённой себестоимости, поэтому прибыль помечена знаком ≈ и оценена по средней доле себестоимости уже известных заказов. После загрузки состава она уточнится.</div>':'',note='<div class="link-note">Выручка берётся из общей суммы каждого заказа Kaspi (totalPrice), поэтому не теряется, даже если состав заказа ещё догружается. Отменённые заказы не учитываются. Реклама находится внутри этого раздела.</div>';showSheet('<h3>Продажи Kaspi</h3>'+buttons+custom+summary+warn+ads+table+note)}
renderMarketplaceReportSheet=function(){const market=marketplaceReportContext?.market,raw=Number(marketplaceReportContext?.days),days=raw===0?0:(raw===-1?-1:Math.max(1,raw||1));if(market==='Kaspi'||(market==='WB'||market==='WB2'||market==='WB3')||market==='Ozon')return openStoreDetail(market,days);return baseSheet()};
function reportDetailPeriodButtons(market,days){const call=d=>market==='Kaspi'?'setMarketplaceReportPeriod('+d+')':'openWbExpenseDetails(\''+market+'\','+d+')';return'<div class="period" style="margin-top:0"><button class="chip '+(days===1?'active':'')+'" onclick="'+call(1)+'">Сегодня</button><button class="chip '+(days===-1?'active':'')+'" onclick="'+call(-1)+'">Вчера</button><button class="chip '+(days===7?'active':'')+'" onclick="'+call(7)+'">7 дней</button><button class="chip '+(days===30?'active':'')+'" onclick="'+call(30)+'">30 дней</button><button class="chip '+(days===0?'active':'')+'" onclick="'+(market==='Kaspi'?'setMarketplaceReportPeriod(0)':'openWbCustomPeriod(\''+market+'\')')+'">Свой период</button></div>'}
window.openWbCustomPeriod=function(market){reportCustomBounds();showSheet('<h3>Свой период · '+(market==='WB'?'WB 1':'WB 2')+'</h3><div class="two"><div class="field"><label>Дата с</label><input id="wbDetailFrom" type="date" value="'+esc(reportCustomFrom)+'"></div><div class="field"><label>Дата по</label><input id="wbDetailTo" type="date" value="'+esc(reportCustomTo)+'"></div></div><button class="btn dark full" onclick="applyWbCustomPeriod(\''+market+'\')">Показать отчёт</button>')};
window.applyWbCustomPeriod=function(market){const from=String(document.getElementById('wbDetailFrom')?.value||''),to=String(document.getElementById('wbDetailTo')?.value||'');if(!reportDateTimestamp(from)||!reportDateTimestamp(to)||reportDateTimestamp(from)>reportDateTimestamp(to))return alert('Проверьте даты периода.');reportCustomFrom=from;reportCustomTo=to;reportPeriodPreset=0;reportPeriod=0;state.settings.reportPeriodPreset=0;state.settings.reportPeriod=0;state.settings.reportCustomFrom=from;state.settings.reportCustomTo=to;state.settings.reportPeriodUpdatedAt=Date.now();rememberReportPeriodUiPreference();openStoreDetail(market,0)};
const baseOpenWbExpenseDetails=window.openWbExpenseDetails;window.openWbExpenseDetails=async function(market,days=reportPeriod){await baseOpenWbExpenseDetails(market,days);const sheet=document.getElementById('sheet'),heading=sheet?.querySelector('h3');if(heading&&!sheet.querySelector('.wb-detail-period')){const wrap=document.createElement('div');wrap.className='wb-detail-period';wrap.innerHTML=reportDetailPeriodButtons(market,Number(days));heading.after(wrap)}};
const baseRenderSheetModel=renderSheetModel;renderSheetModel=function(model,days){baseRenderSheetModel(model,days);const sheet=document.getElementById('sheet'),cards=sheet?.querySelector('.cards');if(!sheet||!cards)return;const pv=reportProfitView(model),income=Number(model.revenue)||0,expense=(Number(model.cost)||0)+(Number(model.fees)||0)+(Number(model.ads)||0);cards.outerHTML='<div class="item"><div class="row"><div class="grow"><div class="label">Приход</div><div class="num">'+money(income)+'</div></div><div class="right"><div class="label">Расход</div><div class="num">'+money(expense)+'</div></div></div></div><div class="item" style="margin-top:8px;padding:11px"><b>Детализация</b><div class="row" style="margin-top:7px"><span class="grow muted">Продажи</span><b>'+money(model.revenue)+'</b></div><div class="row" style="margin-top:7px"><span class="grow muted">Расходы Kaspi</span><b>'+money(model.fees)+'</b></div><div class="row" style="margin-top:7px"><span class="grow muted">Реклама Kaspi</span><b>'+money(model.ads)+'</b></div><div class="row" style="margin-top:7px"><span class="grow muted">Себестоимость FIFO</span><b>'+money(model.cost)+'</b></div><div class="row" style="margin-top:9px;padding-top:8px;border-top:1px solid var(--line)"><span class="grow"><b>Чистая прибыль</b></span><b>'+(pv.estimated?'≈ ':'')+money(pv.value)+'</b></div></div>';const tableHeading=document.createElement('h3');tableHeading.textContent='Товары';tableHeading.style.cssText='margin:14px 0 4px';const table=sheet.querySelector('.kaspi-audit-scroll');if(table&&!table.previousElementSibling?.matches('h3'))table.before(tableHeading)};
const oldSync=typeof syncNow==='function'?syncNow:null;if(oldSync){syncNow=async function(){const r=await oldSync.apply(this,arguments);orderCache.clear();if(document.querySelector('#reports.view.active'))renderReports();return r}}
cleanReportsDom();if(document.querySelector('#reports.view.active'))renderReports();
if(Array.isArray(state.kaspiPayImports))delete state.kaspiPayImports;
})();

