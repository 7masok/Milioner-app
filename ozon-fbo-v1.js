(()=>{
let data=null,loading=false,loadedAt=0,message='',pollTimer=null,loadPromise=null;
let headerData=null,headerAt=0,headerError='',headerPromise=null;
const historyRequests=new Map();
let fboByKey=new Map(),fboStockRows=[],fboTotal=0,ozonReportActive=String(state?.settings?.reportMarket||'')==='Ozon';
const baseRenderOrders=renderMarketplaceOrders;
const baseTransition=applyMarketplaceTransitions;
const baseProductCard=productCard;
const baseRenderProducts=renderProducts;
const baseSetReportMarket=window.setReportMarket;
const baseRenderReports=window.renderReports;
const money=(value,currency)=>{
 const code=String(currency||'').toUpperCase();
 if(/^[A-Z]{3}$/.test(code))return new Intl.NumberFormat('ru-RU',{style:'currency',currency:code,maximumFractionDigits:2}).format(Number(value)||0);
 return Number(value||0).toLocaleString('ru-RU',{minimumFractionDigits:2,maximumFractionDigits:2});
};
function rebuildFboMap(){
 const next=new Map(),stockRows=[];let total=0;
 for(const account of data?.accounts||[])for(const row of account.stocks?.rows||[]){
  const qty=(row.stocks||[]).filter(s=>String(s.type||'').toLowerCase()==='fbo').reduce((n,s)=>n+Math.max(0,Number(s.present)||0),0);
  total+=qty;
  const keys=[row.offer_id,row.product_id,...(row.stocks||[]).map(s=>s.sku)].map(x=>String(x||'').trim()).filter(Boolean);
  const rowKeys=new Set(keys);
  if(qty&&rowKeys.size)stockRows.push({qty,keys:[...rowKeys]});
  for(const key of rowKeys)next.set(key,(next.get(key)||0)+qty);
 }
 fboByKey=next;fboStockRows=stockRows;fboTotal=total;
}
function productOzonKeys(p){return [...new Set([p?.ozon,...(Array.isArray(p?.ozonAliases)?p.ozonAliases:[])].map(x=>String(x||'').trim()).filter(Boolean))];};
function ozonFboQtyForProduct(p){return productOzonKeys(p).reduce((n,key)=>n+(fboByKey.get(key)||0),0);}
window.ozonFboQtyForProduct=ozonFboQtyForProduct;
window.ozonFboDataReady=()=>Boolean(data);
window.ozonFboOrderHistoryCovers=bounds=>Boolean(data?.accounts)&&data.accounts.every(account=>Array.isArray(account.postings?.rows)&&Date.parse(account.postings.from)<=bounds.start&&Date.parse(account.postings.to)>=bounds.end);
window.ozonFboRequestOrderHistory=async bounds=>{
 const from=Number(bounds?.start);if(!Number.isFinite(from))return false;
 if(historyRequests.has(from)&&Date.now()-historyRequests.get(from).at<60000)return true;
 const response=await fetch(MILLIONER_API+'/api/ozon-order-history',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({from}),signal:AbortSignal.timeout(20000)});
 if(!response.ok)throw Error('Не удалось запросить историю Ozon');
 const result=await response.json();if(result.ok!==true)throw Error('Не удалось запросить историю Ozon');
 if(result.pending===true){historyRequests.set(from,{at:Date.now(),bounds});clearTimeout(pollTimer);pollTimer=setTimeout(()=>load(true),5000)}
 return result.pending===true;
};
window.ozonFboFinanceHistoryCovers=bounds=>Boolean(data?.accounts)&&data.accounts.every(account=>Array.isArray(account.finance?.rows)&&Date.parse(account.finance.from)<=bounds.start&&Date.parse(account.finance.to)>=Math.min(bounds.end,Date.now()));
window.ozonFboOrderRepairAt=bounds=>Math.max(0,...(data?.accounts||[]).flatMap(a=>Object.entries({...a.postings?.reconciliation?.repairedDays,...a.postings?.reconciliation?.recalculatedDays}).filter(([day])=>{const t=Date.parse(day+'T00:00:00+05:00');return t>=bounds.start&&t<bounds.end}).map(([,at])=>Number(at)||0)));
window.ozonFboOrderGapCount=()=>data?.accounts?.reduce((n,a)=>n+(Number(a.postings?.reconciliation?.pending)||0),0)||0;
function productFboSummaryTotal(){
 if(!specificProductWarehouseSelected())return fboTotal;
 const keys=new Set((state.products||[]).filter(productMatchesSummaryInventory).flatMap(productOzonKeys));
 return fboStockRows.reduce((total,row)=>total+(row.keys.some(key=>keys.has(key))?row.qty:0),0);
}
function updateFboMetric(){const el=document.getElementById('productFboQty');if(el)el.textContent=data?productFboSummaryTotal().toLocaleString('ru-RU')+' шт.':'—';}
function populateOzonOrderFeed(){
 if(!data?.accounts)return;
 const feed=Array.isArray(state.ozonOrderFeed)?state.ozonOrderFeed:(state.ozonOrderFeed=[]);
 const ozonKeys=new Map();
 for(const account of data.accounts){
  for(const posting of account.postings?.rows||[]){
   const postingNumber=String(posting.posting_number||'').trim();
   if(!postingNumber)continue;
   for(let lineIdx=0;lineIdx<(posting.products||[]).length;lineIdx++){
    const product=posting.products[lineIdx];
    const offerId=String(product.offer_id||'').trim();
    const sku=String(product.sku||'').trim()||offerId;
    const creationDate=Date.parse(posting.created_at||posting.in_process_at||'')||0;
    const deliveredDate=Date.parse(posting.delivered_date||'')||0;
    const entryId=postingNumber+'_'+sku+'_'+lineIdx;
    const code=postingNumber;
    const orderId=postingNumber;
    const productName=String(product.name||product.offer_id||'').trim();
    const qty=Math.max(0,Number(product.quantity)||0);
    const unitPrice=Number(product.price)||0;
    const totalPrice=unitPrice*qty;
    const status=String(posting.status||'').toLowerCase()||'new';
    const line={
     market:'Ozon',
     orderId,
     code,
     entryId,
     sku,
     offerId,
     productName,
     qty,
     unitPrice,
     totalPrice,
     creationDate,
     deliveredDate,
     fulfillment:String(posting.fulfillment||'FBO'),
     status,
     productId:null
    };
    const key=entryId;
    ozonKeys.set(key,line);
   }
  }
 }
 const existingByKey=new Map();let kept=0;
 for(const line of feed){if(!ozonKeys.has(line.entryId))continue;feed[kept++]=line;if(!existingByKey.has(line.entryId))existingByKey.set(line.entryId,line)}
 feed.length=kept;
 for(const [key,newLine] of ozonKeys){const existing=existingByKey.get(key);if(existing){Object.assign(existing,newLine);}else{feed.push(newLine);}}
}
function resolveOzonProductIds(){
 const feed=state.ozonOrderFeed||[];
 if(!feed.length)return;
 const owners=new Map(),offers=new Map();
 for(const product of state.products||[]){
  if(!product.id||product.kind==='variant-group')continue;
  for(const key of productOzonKeys(product)){
   if(!owners.has(key))owners.set(key,product.id);
   else if(owners.get(key)!==product.id)owners.set(key,null);
  }
 }
 for(const account of data?.accounts||[]){
  for(const stock of account.stocks?.rows||[]){
   const offer=String(stock.offer_id||'').trim();
   if(!offer)continue;
   const keys=[stock.product_id,...(stock.stocks||[]).map(item=>item.sku)];
   for(const value of keys){
    const key=String(value||'').trim();
    if(!key)continue;
    if(!offers.has(key))offers.set(key,offer);
    else if(offers.get(key)!==offer)offers.set(key,null);
   }
  }
 }
 for(const line of feed){
  const sku=String(line.sku||'').trim();
  const offer=String(line.offerId||'').trim()||offers.get(sku);
  line.productId=(owners.has(sku)?owners.get(sku):owners.get(offer))??null;
 }
}
function updateOzonHeaderIndicator(){
 const syncEl=document.querySelector('.sync');
 if(!syncEl)return;
 const dot=document.getElementById('dotOzonTop');
 if(!dot)return;
 const statusEl=document.getElementById('ozonTopStatus');
 if(!statusEl)return;
 const useHeader=headerAt>loadedAt,shown=useHeader?headerData:data,error=useHeader?headerError:message;
 let status='',text='';
 if(!shown){
  status=error?'bad':'warn';
  text=error?'ошибка':'подключение...';
 }else if(loading){
  status='warn';text='обновление…';
 }else if(!shown.configured){
  status='off';
  text='не подключён';
 }else if(error){
  status='bad';
  text='ошибка';
 }else if(shown.syncing){
  status='warn';
  text='синхронизация...';
 }else if(shown.configured&&(shown.accounts||[]).length>0){
  status='';
  text='работает';
 }else{
  status='warn';
  text='ожидает данные';
 }
 dot.className='dot '+status;
 statusEl.textContent=text;
}
function ensureOzonHeaderIndicator(){
 const syncEl=document.querySelector('.sync');
 if(!syncEl)return;
 if(document.getElementById('dotOzonTop')){updateOzonHeaderIndicator();return;}
 syncEl.insertAdjacentHTML('beforeend',' · <span id="dotOzonTop" class="dot warn"></span>Ozon: <span id="ozonTopStatus">подключение...</span>');
 updateOzonHeaderIndicator();
}
function load(force=false){
 if(loadPromise)return loadPromise;if(!force&&data&&Date.now()-loadedAt<60000)return Promise.resolve(data);
 loadPromise=(async()=>{
 loading=true;
 updateOzonHeaderIndicator();
 try{
  const priorCoverage=JSON.stringify((data?.accounts||[]).map(a=>[a.account,a.postings?.from,a.postings?.to,a.postings?.rows?.length,a.postings?.reconciliation?.recovered]));
  const response=await fetch(MILLIONER_API+'/api/ozon-fbo?compact=1'+(data?.revision?'&revision='+encodeURIComponent(data.revision):''),{cache:'no-store',signal:AbortSignal.timeout(20000)});
  const payload=await response.json();if(!response.ok||payload?.ok===false)throw Error(payload?.error||'HTTP '+response.status);
  if(payload.unchanged){
   if(!data||payload.revision!==data.revision)throw Error('Неподтверждённая версия Ozon');
   data={...data,configured:payload.configured,syncing:payload.syncing};
   loadedAt=Date.now();message='';
  }else{
  data=payload;
  loadedAt=Date.now();
  message='';
  rebuildFboMap();
  populateOzonOrderFeed();
  resolveOzonProductIds();
  updateFboMetric();
  if(priorCoverage!==JSON.stringify((data?.accounts||[]).map(a=>[a.account,a.postings?.from,a.postings?.to,a.postings?.rows?.length,a.postings?.reconciliation?.recovered]))&&document.getElementById('reports')?.classList.contains('active'))setTimeout(()=>window.renderBusinessDashboard?.(false),0);
  if(document.getElementById('products')?.classList.contains('active')){if(typeof invalidateProductRenderStats==='function')invalidateProductRenderStats();baseRenderProducts(false);}
  }
 }
 catch(e){
  message='Не удалось загрузить Ozon: '+String(e.message||e);
 }
 finally{
  loading=false;
  updateOzonHeaderIndicator();
 }
 for(const [from,request] of historyRequests)if(window.ozonFboOrderHistoryCovers(request.bounds))historyRequests.delete(from);
 if(data?.syncing||(data?.configured&&!data.accounts.length)||historyRequests.size){
  clearTimeout(pollTimer);
  pollTimer=setTimeout(()=>load(true),30000);
 }
 return data;
 })().finally(()=>{loadPromise=null});
 return loadPromise;
}
window.ozonFboPaintStatus=updateOzonHeaderIndicator;
window.ozonFboSnapshot=()=>data?{payload:data,loadedAt}:null;
window.ozonFboRefreshStatus=async({force=false}={})=>{await load(force);updateOzonHeaderIndicator();return force&&message?null:data;};
window.ozonFboRefreshHeader=async()=>{
 if(loadPromise){await loadPromise;return data;}
 if(data&&Date.now()-loadedAt<60000){updateOzonHeaderIndicator();return data;}
 if(headerPromise)return headerPromise;
 if(headerAt&&Date.now()-headerAt<60000){updateOzonHeaderIndicator();return headerData;}
 headerPromise=(async()=>{
  try{
   const response=await fetch(MILLIONER_API+'/api/ozon-fbo?status=1',{cache:'no-store',signal:AbortSignal.timeout(10000)});
   const payload=await response.json();if(!response.ok||payload?.ok===false)throw Error('HTTP '+response.status);
   headerData=payload;headerError='';
  }catch(e){headerError=String(e.message||e);}
  finally{headerAt=Date.now();updateOzonHeaderIndicator();}
  return headerData;
 })().finally(()=>{headerPromise=null});
 return headerPromise;
};
window.ozonFboSync=async()=>{
 try{
  const response=await fetch(MILLIONER_API+'/api/ozon-sync-now',{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'});
  if(!response.ok)throw new Error('HTTP '+response.status);
  if(data)data.syncing=true;
  updateOzonHeaderIndicator();
  clearTimeout(pollTimer);
  pollTimer=setTimeout(()=>load(true),3000);
 }
 catch(e){
  message=String(e.message||e);
  updateOzonHeaderIndicator();
 }
};
renderMarketplaceOrders=function(){
 if(selectedOrderMarket!=='Ozon'){
  resolveOzonProductIds();
  return baseRenderOrders();
 }
 const target=document.getElementById('kaspiOrderList');
 if(!target)return;
 if(data&&(data.accounts||[]).length>0){
  populateOzonOrderFeed();
  resolveOzonProductIds();
  return baseRenderOrders();
 }
 target.innerHTML='<div class="empty">Загружаю Ozon...</div>';
 load().then(()=>{
  if(selectedOrderMarket==='Ozon'){
   if(message){
    target.innerHTML='<div class="empty">'+esc(message)+'</div>';
   }else{
    populateOzonOrderFeed();
    resolveOzonProductIds();
    baseRenderOrders();
   }
  }
 });
};
applyMarketplaceTransitions=function(market,feed){if(String(market).startsWith('Ozon'))return {reservedCount:0,soldCount:0,cancelledCount:0};return baseTransition(market,feed);};
productCard=function(...args){
 const p=args[0],inventory=args[5]||null;let html=baseProductCard(...args),keys=productOzonKeys(p);if(!keys.length)return html;
 const qty=data?Math.max(0,Number(inventory?.fbo??ozonFboQtyForProduct(p))||0):null,line='<span style="color:#1c62bb;font-weight:700">FBO Ozon: '+(qty===null?'—':qty+' шт.')+'</span>';
 return html.replace('<div class="product-stock-secondary">','<div class="product-stock-secondary">'+line);
};
renderProducts=function(rebuildStats=false){
 baseRenderProducts(rebuildStats);updateFboMetric();
 if((!data||Date.now()-loadedAt>=60000)&&!loading)load().catch(error=>console.warn('Ozon product refresh',error));
};
function reportBounds(days){const raw=Number(days);if(raw===0)return reportCustomBounds();const d=new Date();d.setHours(0,0,0,0);const today=d.getTime();if(raw===-1)return{start:today-86400000,end:today};const n=Math.max(1,raw||1);return{start:today-(n-1)*86400000,end:today+86400000};}
function financeModel(days){
 const {start,end}=reportBounds(days),rows=[];
 for(const a of data?.accounts||[])for(const r of a.finance?.rows||[]){const t=Date.parse(r.operation_date||'');if(t>=start&&t<end)rows.push({...r,_account:a.label||a.account||'Ozon'});}
 const groups=new Map();
 for(const r of rows){const c=String(r.currency_code||r.currency||'').toUpperCase()||'—';let g=groups.get(c);if(!g){g={currency:c,sales:0,commission:0,delivery:0,services:0,other:0,net:0,rows:[]};groups.set(c,g);}const a=Number(r.amount)||0,name=String(r.operation_type_name||'').toLowerCase();g.net+=a;g.rows.push(r);if(Number(r.accruals_for_sale)||name==='продажа')g.sales+=Number(r.accruals_for_sale)||a;else if(Number(r.sale_commission)||name.includes('комисс'))g.commission+=Number(r.sale_commission)||a;else if(name.includes('достав')||name.includes('логист'))g.delivery+=a;else if(name.includes('услуг')||name.includes('хран')||name.includes('приём')||name.includes('эквайр'))g.services+=a;else g.other+=a;}
 return{rows,groups:[...groups.values()]};
}
function multiMoney(groups,key){return groups.length?groups.map(g=>g.currency==='—'?Number(g[key]||0).toLocaleString('ru-RU',{maximumFractionDigits:2}):money(g[key],g.currency)).join(' + '):'—';}
async function renderOzonReport(){
 ozonReportActive=true;state.settings.reportMarket='Ozon';
 document.querySelectorAll('[data-report-market]').forEach(b=>b.classList.toggle('active',b.dataset.reportMarket==='Ozon'));
 const title=document.getElementById('reportMarketTitle');if(title)title.textContent='Ozon FBO';
 const feesLabel=document.getElementById('rFeesLabel');if(feesLabel)feesLabel.textContent='Расходы Ozon';
 const adsLabel=document.getElementById('rAdsLabel');if(adsLabel)adsLabel.textContent='Реклама';
 const box=document.getElementById('mpReport');if(box)box.innerHTML='<div class="empty">Загружаю финансы Ozon…</div>';
 await load();const model=financeModel(reportPeriod),g=model.groups;
 const set=(id,v)=>{const e=document.getElementById(id);if(e)e.textContent=v;};
 set('rRevenue',multiMoney(g,'sales'));set('rCost','—');set('rFees',multiMoney(g,'commission'));set('rAds','—');set('rProfit','не считается');
 if(!box)return;
 if(!model.rows.length){box.innerHTML='<div class="empty">За выбранный период финансовых операций Ozon нет.</div><div class="link-note">Сервер хранит финансовые данные Ozon за последние 30 дней.</div>';return;}
 const cards=g.map(x=>'<div class="item" style="margin-bottom:8px"><div class="row"><div class="grow"><b>'+esc(x.currency==='—'?'Валюта не указана':x.currency)+'</b><div class="muted">Начисления после операций Ozon, до себестоимости и расходов бизнеса</div></div><b>'+ (x.currency==='—'?Number(x.net).toLocaleString('ru-RU',{maximumFractionDigits:2}):money(x.net,x.currency))+'</b></div><div class="row" style="margin-top:8px"><span class="grow muted">Продажи</span><b>'+ (x.currency==='—'?Number(x.sales).toLocaleString('ru-RU',{maximumFractionDigits:2}):money(x.sales,x.currency))+'</b></div><div class="row" style="margin-top:6px"><span class="grow muted">Комиссия Ozon</span><b>'+ (x.currency==='—'?Number(x.commission).toLocaleString('ru-RU',{maximumFractionDigits:2}):money(x.commission,x.currency))+'</b></div><div class="row" style="margin-top:6px"><span class="grow muted">Доставка</span><b>'+ (x.currency==='—'?Number(x.delivery).toLocaleString('ru-RU',{maximumFractionDigits:2}):money(x.delivery,x.currency))+'</b></div><div class="row" style="margin-top:6px"><span class="grow muted">Услуги</span><b>'+ (x.currency==='—'?Number(x.services).toLocaleString('ru-RU',{maximumFractionDigits:2}):money(x.services,x.currency))+'</b></div></div>').join('');
 box.innerHTML=cards+'<button class="btn dark full" onclick="openOzonFinanceDetails()">Все операции Ozon</button><div class="link-note"><b>Это не чистая прибыль.</b> Здесь показаны финансовые начисления Ozon. Себестоимость товара, налоги и прочие расходы бизнеса не вычитаются. Данные Ozon сейчас хранятся за последние 30 дней.</div>';
}
window.openOzonFinanceDetails=async()=>{await load();const model=financeModel(reportPeriod);const rows=model.rows.slice().sort((a,b)=>Date.parse(b.operation_date||'')-Date.parse(a.operation_date||''));const body=rows.length?rows.map(r=>'<div class="item" style="margin-top:8px"><div class="row"><div class="grow"><b>'+esc(r.operation_type_name||'Операция Ozon')+'</b><div class="muted">'+new Date(r.operation_date).toLocaleDateString('ru-RU')+(r.posting?.posting_number?' · заказ '+esc(r.posting.posting_number):'')+(r._account?' · '+esc(r._account):'')+'</div></div><b>'+money(r.amount,r.currency_code||r.currency)+'</b></div></div>').join(''):'<div class="empty">Операций нет</div>';showSheet('<h3>Ozon FBO · финансовые операции</h3>'+body+'<div class="link-note">Суммы показаны в валюте, которую вернул Ozon. Это не расчёт чистой прибыли.</div>');};
window.setReportMarket=function(market){ozonReportActive=market==='Ozon';return baseSetReportMarket?.(market);};
window.renderReports=function(){return baseRenderReports?.();};
function ensureReportTab(){const tabs=document.getElementById('reportMarketTabs');if(tabs&&!tabs.querySelector('[data-report-market="Ozon"]'))tabs.insertAdjacentHTML('beforeend','<button class="market-tab" data-report-market="Ozon" onclick="setReportMarket(\'Ozon\')">Ozon</button>');}
const baseAttachMarketplaceSku=attachMarketplaceSku;
attachMarketplaceSku=function(p,market,sku,feedKey=''){
 const saved=baseAttachMarketplaceSku(p,market,sku,feedKey);
 if(saved===false||market!=='Ozon')return saved;
 const bound=String(sku||'').trim();
 const line=(state.ozonOrderFeed||[]).find(row=>String(row.sku||'').trim()===bound);
 const offer=String(line?.offerId||'').trim();
 if(offer&&offer!==bound)baseAttachMarketplaceSku(p,'Ozon',offer,'');
 return saved;
};
ensureReportTab();
ensureOzonHeaderIndicator();
setInterval(()=>{if(document.getElementById('home')?.classList.contains('active')&&selectedOrderMarket==='Ozon')load(true);},60000);
})();
