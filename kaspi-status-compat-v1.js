(function(){
'use strict';
// Compatibility override removed: the built-in Kaspi lifecycle mapping is authoritative.
// ACCEPTED_BY_MERCHANT + KASPI_DELIVERY is still packing/new, not courier hand-off.

// Ozon FBO data is loaded from its own server cache, while cloud-sync replaces the
// warehouse state object from /api/warehouse-state. Preserve the already loaded
// Ozon order feed across that replacement so the shared marketplace order UI can
// render it and keep product-link controls available.
try{
  if(typeof applyWarehouseSnapshot==='function'){
    const baseApplyWarehouseSnapshot=applyWarehouseSnapshot;
    applyWarehouseSnapshot=function(remote){
      const ozonFeed=Array.isArray(state?.ozonOrderFeed)?state.ozonOrderFeed:null;
      const result=baseApplyWarehouseSnapshot(remote);
      if(ozonFeed)state.ozonOrderFeed=ozonFeed;
      return result;
    };
  }
}catch(error){
  console.warn('Ozon feed snapshot compatibility hook failed',error);
}

// Movement history is an audit trail. Do not trim it in the browser.
try{
  if(typeof log==='function'){
    log=function(type,pid,qty,extra=''){
      const movement={id:id(),date:Date.now(),type,productId:pid,qty,extra};
      const p=prod(pid);if(p&&!isBundleProduct(p))captureMovementBalance(movement,p.stock);
      if(!Array.isArray(state.movements))state.movements=[];
      state.movements.unshift(movement);
      return movement;
    };
  }
}catch(error){
  console.warn('Movement history log compatibility hook failed',error);
}

// Only the visible movement list is filtered/paginated; the underlying history stays intact.
const MOVEMENT_PERIOD_KEY='millioner_movement_period_v1';
let movementHistoryDays=(()=>{try{const v=Number(localStorage.getItem(MOVEMENT_PERIOD_KEY));return [0,7,30,60,180].includes(v)?v:60}catch{return 60}})();
function ensureMovementPeriodControls(){
  const section=document.getElementById('movement');
  if(!section||document.getElementById('movementPeriod'))return;
  const toolbar=section.querySelector('.toolbar');
  if(!toolbar)return;
  const wrap=document.createElement('div');
  wrap.id='movementPeriod';
  wrap.className='period';
  wrap.style.margin='0 0 10px';
  wrap.innerHTML=[
    [7,'7 дней'],[30,'30 дней'],[60,'60 дней'],[180,'6 месяцев'],[0,'Всё время']
  ].map(([days,label])=>`<button type="button" class="chip" data-movement-period="${days}" onclick="setMovementHistoryPeriod(${days})">${label}</button>`).join('');
  toolbar.parentNode.insertBefore(wrap,toolbar);
}
function paintMovementPeriodControls(){
  ensureMovementPeriodControls();
  document.querySelectorAll('[data-movement-period]').forEach(button=>button.classList.toggle('active',Number(button.dataset.movementPeriod)===movementHistoryDays));
}
window.setMovementHistoryPeriod=function(days){
  const value=Number(days);
  movementHistoryDays=[0,7,30,60,180].includes(value)?value:60;
  try{localStorage.setItem(MOVEMENT_PERIOD_KEY,String(movementHistoryDays))}catch{}
  try{movementPage=1}catch{}
  renderMovement();
};

try{
  if(typeof renderMovement==='function'){
    renderMovement=function(){
      paintMovementPeriodControls();
      const t=document.getElementById('moveType')?.value||'all';
      const q=(document.getElementById('moveQ')?.value||'').toLowerCase();
      const cutoff=movementHistoryDays>0?Date.now()-movementHistoryDays*86400000:0;
      const a=(Array.isArray(state.movements)?state.movements:[]).filter(m=>
        (!cutoff||Number(m?.date||0)>=cutoff)&&movementMatches(m,t,q)
      ).sort((a,b)=>Number(b.date)-Number(a.date));
      const list=document.getElementById('movementList'),pager=document.getElementById('movementPager');
      if(!list)return;
      if(!a.length){movementPage=1;list.innerHTML='<div class="empty">Нет операций за выбранный период</div>';if(pager)pager.innerHTML='';return}
      const totalPages=Math.max(1,Math.ceil(a.length/MOVEMENT_PAGE_SIZE));
      movementPage=Math.min(Math.max(1,movementPage),totalPages);
      const rows=a.slice((movementPage-1)*MOVEMENT_PAGE_SIZE,movementPage*MOVEMENT_PAGE_SIZE);
      list.innerHTML='<table><tr><th>Дата</th><th>Операция</th><th>Товар</th><th>Кол.</th><th></th></tr>'+rows.map(m=>`<tr><td>${new Date(m.date).toLocaleDateString('ru-RU')}</td><td>${esc(movementLabel(m))}${movementReturnDetails(m)}</td><td>${esc(productNameById(m.productId,'—'))}</td><td>${Number(m.qty)>0?'+':''}${Number(m.qty)||0}${movementBalanceHtml(m)}</td><td>${movementIsStockAdjustment(m)?`<button type="button" class="btn" aria-label="Редактировать операцию" onclick="openMovementEdit('${encodeURIComponent(String(m.id))}')">✎</button>`:''}</td></tr>`).join('')+'</table>';
      if(pager)pager.innerHTML=totalPages>1?`<div class="item" style="padding:10px;margin-top:8px"><div class="row" style="justify-content:space-between"><button class="btn" ${movementPage<=1?'disabled':''} onclick="setMovementPage(${movementPage-1})">← Назад</button><div class="muted" style="text-align:center">Страница ${movementPage} из ${totalPages}<br>${a.length} операций</div><button class="btn" ${movementPage>=totalPages?'disabled':''} onclick="setMovementPage(${movementPage+1})">Вперёд →</button></div></div>`:'';
    };
  }
}catch(error){
  console.warn('Movement period compatibility hook failed',error);
}

function initMovementHistoryUi(){paintMovementPeriodControls();}
if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',initMovementHistoryUi,{once:true});else initMovementHistoryUi();

// Ozon profitability report. Finance rows are attributed to linked warehouse products.
// FBO inbound/cross-docking comes from actual Ozon finance accruals and is tied back
// to cross-dock supply/order identifiers and bundle SKU composition.
try{
  let ozonProfitData=null,ozonProfitLoadedAt=0;
  const baseOzonSetReportMarket=window.setReportMarket;
  const baseOzonRenderReports=window.renderReports;
  const ozonMoney=(value,currency='KZT')=>new Intl.NumberFormat('ru-RU',{style:'currency',currency:String(currency||'KZT').toUpperCase(),maximumFractionDigits:2}).format(Number(value)||0);
  const ozonNum=value=>Number(value)||0;
  const ozonKeys=p=>[...new Set([p?.ozon,...(Array.isArray(p?.ozonAliases)?p.ozonAliases:[])].map(x=>String(x||'').trim()).filter(Boolean))];
  const ozonAdName=name=>/реклам|продвиж|трафарет|вывод в топ|оплат[аы] за клик|promotion|advert/i.test(String(name||''));
  function ozonCategory(row){
    const name=String(row?.operation_type_name||'').toLowerCase();
    if(ozonNum(row?.accruals_for_sale)||name==='продажа')return 'sales';
    if(ozonNum(row?.sale_commission)||name.includes('комисс'))return 'commission';
    if(ozonAdName(name))return 'ads';
    if(name.includes('достав')||name.includes('логист'))return 'delivery';
    if(name.includes('услуг')||name.includes('хран')||name.includes('приём')||name.includes('эквайр'))return 'services';
    return 'other';
  }
  function ozonBounds(days,range=null){
    if(range?.from&&range?.to){const start=Date.parse(String(range.from)+'T00:00:00+05:00'),end=Date.parse(String(range.to)+'T00:00:00+05:00')+86400000;if(Number.isFinite(start)&&Number.isFinite(end)&&end>start)return{start,end};}
    const raw=Number(days);
    if(raw===0&&typeof reportCustomBounds==='function')return reportCustomBounds();
    const today=Math.floor((Date.now()+18000000)/86400000)*86400000-18000000;
    if(raw===-1)return{start:today-86400000,end:today};
    const n=Math.max(1,raw||1);return{start:today-(n-1)*86400000,end:today+86400000};
  }
  let ozonProfitLoadPromise=null;
  async function loadOzonProfitData(force=false){
    if(!force&&ozonProfitData&&Date.now()-ozonProfitLoadedAt<60000)return ozonProfitData;
    const shared=typeof window.ozonFboSnapshot==='function'?window.ozonFboSnapshot():null;
    if(!force&&shared?.payload&&Date.now()-shared.loadedAt<60000){ozonProfitData=shared.payload;ozonProfitLoadedAt=shared.loadedAt;return ozonProfitData}
    if(ozonProfitLoadPromise)return ozonProfitLoadPromise;
    ozonProfitLoadPromise=apiJson(MILLIONER_API+'/api/ozon-fbo?compact=1').then(data=>{ozonProfitData=data;ozonProfitLoadedAt=Date.now();return data}).finally(()=>{ozonProfitLoadPromise=null});
    return ozonProfitLoadPromise;
  }

  function ozonUnitCost(product){
    const pid=String(product?.id||'');let total=0,qty=0;
    for(const row of state.purchases||[]){
      if(String(row?.productId||'')!==pid||String(row?.status||'received')!=='received')continue;
      if(row.inventoryAdjustment||row.returnAdjustment||row.relocation)continue;
      const q=Math.max(0,ozonNum(row?.qty));if(!q)continue;
      const landed=ozonNum(row?.landedUnitCost)||ozonNum(row?.unitCost)+(ozonNum(row?.delivery)/q);
      if(landed>0){total+=landed*q;qty+=q;}
    }
    if(qty>0)return total/qty;
    return Math.max(0,ozonNum(product?.cost)||ozonNum(product?.unitCost));
  }
  const ozonCrossdockStrongName=name=>/кросс[\s_-]*док|cross[\s_-]*dock/i.test(String(name||''));
  const ozonCrossdockServiceName=name=>/кросс|cross|перемещ|достав|обработ|при[её]м|fbo|склад/i.test(String(name||''));
  function buildOzonMaps(payload){
    const aliasToProduct=new Map(),postingQty=new Map(),crossdockByUnit=new Map();
    const addCrossdock=(account,key,items)=>{
      key=String(key||'').trim();if(!key||!Array.isArray(items)||!items.length)return;
      const mapKey=String(account||'')+'|'+key,prior=crossdockByUnit.get(mapKey)||[],next=[...prior];
      for(const raw of items){
        const sku=String(raw?.sku||'').trim(),productId=String(raw?.productId||'').trim(),qty=Math.max(0,ozonNum(raw?.quantity??raw?.qty));
        if(!sku&&!productId||!(qty>0))continue;
        const found=next.find(x=>(sku&&x.sku===sku)||(productId&&x.productId===productId));if(found){found.qty=Math.max(found.qty,qty);if(!found.productId&&productId)found.productId=productId;if(!found.sku&&sku)found.sku=sku;}else next.push({sku,productId,qty});
      }
      if(next.length)crossdockByUnit.set(mapKey,next);
    };
    for(const p of state.products||[])for(const key of ozonKeys(p))aliasToProduct.set(key,p);
    for(const account of payload?.accounts||[]){
      for(const stock of account?.stocks?.rows||[]){
        const aliases=[stock?.offer_id,stock?.product_id,...(stock?.stocks||[]).map(x=>x?.sku)].map(x=>String(x||'').trim()).filter(Boolean);
        let product=null;for(const key of aliases){if(aliasToProduct.has(key)){product=aliasToProduct.get(key);break;}}
        if(product)for(const key of aliases)aliasToProduct.set(key,product);
      }
      for(const posting of account?.postings?.rows||[]){
        const number=String(posting?.posting_number||'');
        for(const item of posting?.products||[]){
          const aliases=[item?.sku,item?.offer_id].map(x=>String(x||'').trim()).filter(Boolean);
          let product=null;for(const key of aliases){if(aliasToProduct.has(key)){product=aliasToProduct.get(key);break;}}
          if(product)for(const key of aliases)aliasToProduct.set(key,product);
          const q=Math.max(0,ozonNum(item?.quantity));
          for(const key of aliases)postingQty.set(String(account?.account||'')+'|'+number+'|'+key,q);
        }
      }
      for(const order of account?.supplies?.rows||[]){
        const ids=[order?.order_id,order?.order_number,order?.order_tags?.original_supply_id];
        for(const supply of order?.supplies||[]){
          if(!supply?.is_crossdock)continue;
          const items=(supply.items||[]).map(item=>({sku:String(item?.sku||'').trim(),quantity:Math.max(0,ozonNum(item?.quantity))})).filter(item=>item.sku&&item.quantity>0);
          for(const key of [...ids,supply?.supply_id,supply?.bundle_id])addCrossdock(account?.account,key,items);
        }
      }
    }
    for(const line of state.ozonOrderFeed||[]){const p=prod(line?.productId);if(p&&line?.sku)aliasToProduct.set(String(line.sku),p);}
    for(const transfer of Object.values(state?.settings?.ozonFboTransfers||{})){
      if(!transfer?.crossdock)continue;
      const items=[{sku:String(transfer?.sku||''),productId:String(transfer?.productId||''),qty:Math.max(0,ozonNum(transfer?.qty))}];
      for(const key of [transfer?.orderId,transfer?.supplyId,transfer?.bundleId])addCrossdock(transfer?.account,key,items);
    }
    return{aliasToProduct,postingQty,crossdockByUnit};
  }
  function ozonCrossdockFinanceRow(row,maps){
    const name=String(row?.operation_type_name||''),account=String(row?._account||''),unit=String(row?.unit_number||'').trim();
    if(ozonCrossdockStrongName(name))return true;
    return Boolean(unit&&maps.crossdockByUnit.has(account+'|'+unit)&&ozonCrossdockServiceName(name));
  }
  function ozonCrossdockTargets(row,maps,directProduct){
    if(directProduct)return[{product:directProduct,qty:1}];
    const key=String(row?._account||'')+'|'+String(row?.unit_number||'').trim(),items=maps.crossdockByUnit.get(key)||[],grouped=new Map();
    for(const item of items){
      const product=item.productId?prod(item.productId):maps.aliasToProduct.get(String(item.sku||''));
      if(!product)continue;
      const id=String(product.id),prior=grouped.get(id)||{product,qty:0};prior.qty+=Math.max(0,ozonNum(item.qty));grouped.set(id,prior);
    }
    return [...grouped.values()].filter(x=>x.qty>0);
  }
  function ozonProfitModel(payload,days,range=null,prepared=null){
    const bounds=ozonBounds(days,range),maps=prepared?.maps||buildOzonMaps(payload),groups=new Map(),products=new Map();let unallocated=0,unallocatedAds=0,unallocatedFbo=0;
    const productRow=p=>{const id=String(p.id);if(!products.has(id))products.set(id,{product:p,qty:0,dailySales:{},sales:0,commission:0,delivery:0,ads:0,services:0,other:0,net:0,cogs:0,fbo:0});return products.get(id);};
    for(const account of payload?.accounts||[])for(const raw of account?.finance?.rows||[]){
      const t=Date.parse(raw?.operation_date||'');if(!(t>=bounds.start&&t<bounds.end))continue;
      const row={...raw,_account:String(account?.account||''),_label:account?.label||account?.account||'Ozon'};
      const currency=String(row.currency_code||row.currency||'KZT').toUpperCase();
      if(!groups.has(currency))groups.set(currency,{currency,sales:0,commission:0,delivery:0,ads:0,services:0,other:0,net:0,cogs:0,fbo:0});
      const g=groups.get(currency),category=ozonCategory(row),amount=ozonNum(row.amount),categoryAmount=category==='sales'?(ozonNum(row.accruals_for_sale)||amount):category==='commission'?(ozonNum(row.sale_commission)||amount):amount;
      const sku=String(row?.items?.[0]?.sku||'').trim(),product=maps.aliasToProduct.get(sku);
      if(ozonCrossdockFinanceRow(row,maps)){
        const expense=-amount;g.fbo+=expense;g.net+=amount;
        const targets=ozonCrossdockTargets(row,maps,product),total=targets.reduce((n,x)=>n+x.qty,0);
        if(total>0){
          for(const target of targets){const share=target.qty/total,pr=productRow(target.product);pr.fbo+=expense*share;pr.net+=amount*share;}
        }else unallocatedFbo+=expense;
        continue;
      }
      g[category]+=categoryAmount;g.net+=amount;
      if(!product){if(category==='ads')unallocatedAds+=amount;else if(category!=='sales')unallocated+=amount;continue;}
      const pr=productRow(product);pr[category]+=categoryAmount;pr.net+=amount;
      if(category==='sales'){
        const posting=String(row?.posting?.posting_number||row?.unit_number||'');
        const q=maps.postingQty.get(String(account?.account||'')+'|'+posting+'|'+sku)||1;
        pr.qty+=(categoryAmount<0?-q:q);if(categoryAmount>0&&!/возврат|отмен/i.test(String(row.operation_type_name||''))){const day=new Date(t+18000000).toISOString().slice(0,10);pr.dailySales[day]=(pr.dailySales[day]||0)+q;}
      }
    }
    for(const pr of products.values()){
      if(prepared&&!prepared.costs.has(String(pr.product.id)))prepared.costs.set(String(pr.product.id),ozonUnitCost(pr.product));
      pr.cogs=pr.qty*(prepared?prepared.costs.get(String(pr.product.id)):ozonUnitCost(pr.product));
      const currency='KZT',g=groups.get(currency);if(g)g.cogs+=pr.cogs;
      pr.financeAds=pr.ads;pr.profit=pr.net-pr.cogs;pr.margin=pr.sales?pr.profit/pr.sales*100:0;
    }
    for(const g of groups.values()){g.profit=g.net-g.cogs;g.margin=g.sales?g.profit/g.sales*100:0;}
    return{groups:[...groups.values()],products:[...products.values()].sort((a,b)=>b.sales-a.sales),unallocated,unallocatedAds,unallocatedFbo};
  }
  function applyPerformanceAds(model,maps,adRows){
    const byId=new Map(),loose=new Map();
    for(const row of adRows||[]){
      const spent=Number(row?.spent)||0;if(!(spent>0))continue;
      const sku=String(row?.sku||'').trim(),product=sku?maps.aliasToProduct.get(sku):null;
      if(product){const id=String(product.id);byId.set(id,(byId.get(id)||0)+spent);continue;}
      const key=sku||String(row?.title||'');
      const prev=loose.get(key)||{name:String(row?.title||'')||('SKU '+sku),spent:0};
      prev.spent+=spent;loose.set(key,prev);
    }
    const have=new Map(model.products.map(pr=>[String(pr.product.id),pr]));
    for(const [id,spent] of byId){
      let pr=have.get(id);
      if(!pr){
        const product=[...maps.aliasToProduct.values()].find(item=>String(item.id)===id);
        if(!product){loose.set('id:'+id,{name:'SKU',spent});continue;}
        pr={product,qty:0,sales:0,commission:0,delivery:0,ads:0,services:0,other:0,net:0,cogs:0,fbo:0,profit:0,margin:0,financeAds:0};
        model.products.push(pr);have.set(id,pr);
      }
      const financeAds=Number(pr.financeAds)||0;
      pr.ads=spent;pr.profit=(Number(pr.net)||0)-financeAds-(Number(pr.cogs)||0)-spent;pr.margin=pr.sales?pr.profit/pr.sales*100:0;
    }
    model.products.sort((a,b)=>(b.sales-a.sales)||((Number(b.ads)||0)-(Number(a.ads)||0)));
    return [...loose.values()];
  }
  function ozonDay(ts){return new Date(ts+18000000).toISOString().slice(0,10);}
  const ozonSkuAdsCache=new Map();
  function ozonAdsPeriod(days,range){const bounds=ozonBounds(days,range),from=ozonDay(bounds.start),to=ozonDay(bounds.end-1);return{from,to,key:from+'|'+to}}
  async function loadOzonSkuAds(days,range=null){
    const {from,to,key}=ozonAdsPeriod(days,range),hit=ozonSkuAdsCache.get(key);
    if(hit?.promise)return hit.promise;
    if(hit?.data&&(Number(hit.data.retryAt)>Date.now()||!hit.data.error&&!hit.data.pending&&!hit.data.refreshing&&Date.now()-hit.at<60000))return hit.data;
    const promise=apiJson(MILLIONER_API+'/api/ozon-ads?from='+from+'&to='+to).then(data=>{ozonSkuAdsCache.set(key,{data,at:Date.now()});return data}).catch(error=>{ozonSkuAdsCache.delete(key);throw error});
    ozonSkuAdsCache.set(key,{...hit,promise});return promise;
  }

  function ozonSummaryFrom(payload,days,adPayload,range=null,prepared=null){
    const model=ozonProfitModel(payload,days,range,prepared);
    const bounds=prepared?null:ozonBounds(days,range),accounts=payload?.accounts||[];
    const financeIncomplete=!!bounds&&(!accounts.length||accounts.some(a=>{
      const from=Date.parse(a.finance?.from||''),to=Date.parse(a.finance?.to||'');
      return !Array.isArray(a.finance?.rows)||!(from<=bounds.start&&to>=Math.min(bounds.end,Date.now()));
    }));
    const mixedCurrency=model.groups.some(group=>group.currency!=='KZT');
    let adSource='';
    model.performanceAdsConfigured=Boolean(adPayload?.configured);
    model.performanceAdsPending=Boolean(adPayload?.configured&&adPayload?.pending);
    model.performanceAdsReady=Boolean(adPayload&&!adPayload?.pending);
    model.performanceAdsFrom=String(adPayload?.from||'');
    model.performanceAdsTo=String(adPayload?.to||'');
    model.performanceAdsSource=String(adPayload?.source||'');
    model.performanceAdsTotal=Math.max(0,Number(adPayload?.totalSpent)||0);
    model.performanceAdsError=String(adPayload?.error||'');
    model.performanceAdsRetryAt=Math.max(0,Number(adPayload?.retryAt)||0);
    model.performanceAdsLimited=adPayload?.limited===true;
    model.performanceAdsStale=Boolean(adPayload?.stale);
    model.performanceAdsUpdatedAt=Number(adPayload?.updatedAt)||0;
    if(adPayload?.configured&&!adPayload?.pending&&(!model.performanceAdsError||adPayload.stale)&&Array.isArray(adPayload.rows)){
      const loose=applyPerformanceAds(model,prepared?.maps||buildOzonMaps(payload),adPayload.rows);
      model.looseAds=loose;adSource='performance';
      if(!(model.performanceAdsTotal>0))model.performanceAdsTotal=adPayload.rows.reduce((sum,row)=>sum+Math.max(0,Number(row?.spent)||0),0);
    }
    window.__ozonProfitModel=model;
    const g=model.groups.find(x=>x.currency==='KZT')||model.groups[0]||null;
    if(!g)return{sales:0,cost:0,fees:0,ads:0,profit:0,qty:0,empty:true,products:[],adSource,financeIncomplete,mixedCurrency,adsCoveredDays:Number(adPayload?.coveredDays)||0,adsTotalDays:Number(adPayload?.totalDays)||0,adsConfigured:model.performanceAdsConfigured,adsPending:model.performanceAdsPending,adsError:model.performanceAdsError,adsRetryAt:model.performanceAdsRetryAt,adsLimited:model.performanceAdsLimited,performanceAdsTotal:model.performanceAdsTotal,adsFrom:model.performanceAdsFrom,adsTo:model.performanceAdsTo,adsSource:model.performanceAdsSource,adsStale:model.performanceAdsStale,adsUpdatedAt:model.performanceAdsUpdatedAt};
    const ads=Math.abs(g.ads),deductions=g.sales-g.net,fbo=Math.max(0,Number(g.fbo)||0),platformFees=Math.max(0,deductions-ads-fbo),fees=platformFees+fbo;
    const qty=model.products.reduce((n,row)=>n+Math.max(0,row.qty),0);
    const products=model.products.map(row=>{
      const financeAds=Number(row.financeAds!=null?row.financeAds:row.ads)||0;
      const fbo=Math.max(0,Number(row.fbo)||0);return {productId:String(row.product?.id||''),name:row.product?.name||'Товар',qty:row.qty,saleQty:Object.values(row.dailySales||{}).reduce((total,n)=>total+n,0),sales:row.sales,cost:Number(row.cogs)||0,fbo,fees:Math.max(0,(row.sales||0)-(row.net||0)-Math.abs(financeAds)-fbo),ads:Math.abs(row.ads||0),adsKnown:adSource==='performance'||Math.abs(financeAds)>0,profit:row.profit};
    });
    for(const row of model.looseAds||[])products.push({productId:'',name:row.name||'Товар Ozon',qty:0,sales:0,cost:0,fbo:0,fees:0,ads:row.spent,profit:-row.spent});
    const performanceAdsTotal=Math.max(0,Number(model.performanceAdsTotal)||0),unallocatedAds=adSource==='performance'?Math.max(0,ads-performanceAdsTotal):Math.abs(model.unallocatedAds||0),performanceAdsOver=Math.max(0,performanceAdsTotal-ads);
    return{sales:g.sales,cost:g.cogs,fees,platformFees,fbo,ads,profit:g.profit,qty,empty:false,products,financeIncomplete,mixedCurrency,unallocatedAds,performanceAdsOver,performanceAdsTotal,unallocatedFbo:Math.max(0,Number(model.unallocatedFbo)||0),adSource,adsCoveredDays:Number(adPayload?.coveredDays)||0,adsTotalDays:Number(adPayload?.totalDays)||0,adsConfigured:model.performanceAdsConfigured,adsPending:model.performanceAdsPending,adsError:model.performanceAdsError,adsRetryAt:model.performanceAdsRetryAt,adsLimited:model.performanceAdsLimited,adsFrom:model.performanceAdsFrom,adsTo:model.performanceAdsTo,adsSource:model.performanceAdsSource,adsStale:model.performanceAdsStale,adsUpdatedAt:model.performanceAdsUpdatedAt};
  }
  const ozonAdsJobs=new Map();
  function watchOzonAds(days,payload,range=null){
    const bounds=ozonBounds(days,range),from=ozonDay(bounds.start),to=ozonDay(bounds.end-1),key=from+'|'+to;
    if(ozonAdsJobs.get(key))return;
    ozonAdsJobs.set(key,1);
    let n=0;const started=Date.now();
    const tick=async()=>{
      try{
        const ads=await loadOzonSkuAds(days,range);
        if(ads?.pending||ads?.refreshing){
          if(typeof window.isOzonAdsRangeActive==='function'&&!window.isOzonAdsRangeActive(days,range)){ozonAdsJobs.delete(key);return}
          if(ads.refreshing&&typeof window.onOzonSummary==='function')window.onOzonSummary(Number(days),ozonSummaryFrom(ozonProfitData||payload,days,ads,range),range);
          if(Date.now()-started<2*60*60*1000){setTimeout(tick,10000);return;}ozonAdsJobs.delete(key);return;
        }
        const next=ozonSummaryFrom(ozonProfitData||payload,days,ads,range);
        if(typeof window.onOzonSummary==='function')window.onOzonSummary(Number(days),next,range);
        const retryDelay=Math.max(4000,Number(ads?.retryAt)-Date.now());
        if(ads?.error&&Number(ads.retryAt)>Date.now()&&++n<90){setTimeout(tick,retryDelay);return}
        ozonAdsJobs.delete(key);
      }catch(error){if(++n<8){setTimeout(tick,4000);return;}ozonAdsJobs.delete(key);console.warn('Ozon ads',error);}
    };
    tick();
  }
  window.loadOzonProductOrderSeries=async function(range){
    const payload=await loadOzonProfitData(),accounts=payload.accounts||[],aliases=new Map(),rows=[],uncertain=new Map(),seen=new Set(),linked=[];
    const add=(key,pid)=>{key=String(key||'').trim();if(!key)return;const ids=aliases.get(key)||new Set();ids.add(String(pid));aliases.set(key,ids)};
    for(const p of state.products||[])for(const key of ozonKeys(p)){add(key,p.id);linked.push({market:'Ozon',productId:String(p.id)})}
    // Resolve stock SKU/offer aliases without choosing between conflicting products.
    for(const account of accounts)for(const stock of account.stocks?.rows||[]){const keys=[stock.offer_id,stock.product_id,...(stock.stocks||[]).map(x=>x.sku)].map(x=>String(x||'').trim()).filter(Boolean),ids=new Set(keys.flatMap(k=>[...(aliases.get(k)||[])]));for(const key of keys)for(const id of ids)add(key,id)}
    const from=Date.parse(range.from+'T00:00:00+05:00'),to=Date.parse(range.to+'T00:00:00+05:00')+86400000;
    for(const account of accounts)for(const posting of account.postings?.rows||[]){
      const number=String(posting.posting_number||'').trim(),date=Date.parse(posting.created_at||'');
      for(let i=0;i<(posting.products||[]).length;i++){
        const item=posting.products[i],ids=new Set([item.sku,item.offer_id].flatMap(k=>[...(aliases.get(String(k||'').trim())||[])])),qty=Number(item.quantity),key=JSON.stringify([account.account,number,i]);
        if(seen.has(key))continue;if(number)seen.add(key);
        if(ids.size!==1||!(qty>0)||!Number.isFinite(qty)||!Number.isFinite(date)||!number){for(const productId of ids)uncertain.set(productId,{market:'Ozon',productId});continue}
        if(date<from||date>=to)continue;
        rows.push({market:'Ozon',productId:[...ids][0],day:new Date(date+18000000).toISOString().slice(0,10),qty});
      }
    }
    const starts=accounts.map(a=>Date.parse(a.postings?.from||'')),ends=accounts.map(a=>Date.parse(a.postings?.to||''));
    return {rows,linked,uncertain:[...uncertain.values()],history:[{market:'Ozon',firstDate:starts.length&&starts.every(x=>x>0)?Math.max(...starts):null,lastDate:ends.length&&ends.every(x=>x>0)?Math.min(...ends):null}],configured:payload.configured};
  };
  window.summarizeOzonReport=async function(days,range=null){
    const payload=await loadOzonProfitData(),period=ozonAdsPeriod(days,range),hit=ozonSkuAdsCache.get(period.key);
    const ads=hit?.data||{configured:true,pending:true,rows:[],from:period.from,to:period.to};
    if(!hit?.data||ads.pending||ads.refreshing||Date.now()-Number(hit.at)>60000)watchOzonAds(days,payload,range);
    return ozonSummaryFrom(payload,days,ads,range);
  };
  function ozonYieldUi(){return typeof window.setTimeout==='function'?new Promise(resolve=>window.setTimeout(resolve,0)):Promise.resolve()}
  window.loadOzonBusinessDaily=async function(range,work=null,{includeProducts=false}={}){
    work?.assert();
    const payload=await loadOzonProfitData(),from=Date.parse(range.from+'T00:00:00+05:00'),to=Date.parse(range.to+'T00:00:00+05:00'),out=[];
    const adsByDay=includeProducts&&typeof window.readPreparedOzonAds==='function'?await window.readPreparedOzonAds(range):null;
    await ozonYieldUi();const prepared={maps:buildOzonMaps(payload),costs:new Map()},accounts=(payload.accounts||[]).map(a=>{const days=new Map();for(const row of a.finance?.rows||[]){const t=Date.parse(row.operation_date||'');if(!Number.isFinite(t))continue;const day=new Date(t+18000000).toISOString().slice(0,10),rows=days.get(day)||[];rows.push(row);days.set(day,rows)}return{account:a,days}});
    for(let t=from;t<=to;t+=86400000){await ozonYieldUi();work?.assert();const day=new Date(t+18000000).toISOString().slice(0,10),span={from:day,to:day},dailyPayload={...payload,accounts:accounts.map(({account,days})=>({...account,finance:{...account.finance,rows:days.get(day)||[]}}))},summary=ozonSummaryFrom(dailyPayload,0,null,span,prepared),covered=(payload.accounts||[]).length>0&&(payload.accounts||[]).every(a=>Date.parse(a.finance?.from||'')<=t&&Date.parse(a.finance?.to||'')>=Math.min(t+86400000,Date.now()));const {products,...totals}=summary;
      const ads=adsByDay?.[day],product=includeProducts?ozonSummaryFrom(dailyPayload,0,ads||null,span,prepared):null;
      out.push({day,summary:totals,covered,...(product?{products:product.products,productSummary:{...product,products:undefined,financeIncomplete:!covered,adsPending:Boolean(ads?.pending)}}:{})});
    }
    return out;
  };
  window.ozonStoreDetail=window.summarizeOzonReport;
  const sumText=(groups,key)=>groups.length?groups.map(g=>ozonMoney(g[key],g.currency)).join(' + '):'—';
  async function renderOzonProfitReport(){
    if(String(state?.settings?.reportMarket||'')!=='Ozon')return;
    document.querySelectorAll('[data-report-market]').forEach(b=>b.classList.toggle('active',b.dataset.reportMarket==='Ozon'));
    const title=document.getElementById('reportMarketTitle');if(title)title.textContent='Ozon FBO';
    const feesLabel=document.getElementById('rFeesLabel');if(feesLabel)feesLabel.textContent='Расходы Ozon';
    const adsLabel=document.getElementById('rAdsLabel');if(adsLabel)adsLabel.textContent='Реклама';
    const box=document.getElementById('mpReport');if(box)box.innerHTML='<div class="empty">Считаю прибыль Ozon…</div>';
    try{
      const payload=await loadOzonProfitData(),model=ozonProfitModel(payload,typeof reportPeriod!=='undefined'?reportPeriod:30),g=model.groups;
      const set=(id,value)=>{const el=document.getElementById(id);if(el)el.textContent=value;};
      set('rRevenue',sumText(g,'sales'));set('rCost',sumText(g,'cogs'));set('rFees',sumText(g,'commission'));set('rAds',sumText(g,'ads'));set('rProfit',sumText(g,'profit'));
      if(!box)return;
      if(!g.length){box.innerHTML='<div class="empty">За выбранный период финансовых операций Ozon нет.</div>';return;}
      const cards=g.map(x=>{
        const ozonExpenses=x.commission+x.delivery+x.services+x.other;
        return '<div class="item" style="margin-bottom:8px"><div class="row"><div class="grow"><b>'+esc(x.currency)+'</b><div class="muted">Фактическая экономика Ozon за выбранный период</div></div><b>'+ozonMoney(x.profit,x.currency)+'</b></div>'+
          '<div class="row" style="margin-top:8px"><span class="grow muted">Продажи</span><b>'+ozonMoney(x.sales,x.currency)+'</b></div>'+
          '<div class="row" style="margin-top:6px"><span class="grow muted">Комиссия Ozon</span><b>'+ozonMoney(x.commission,x.currency)+'</b></div>'+
          '<div class="row" style="margin-top:6px"><span class="grow muted">Логистика заказов</span><b>'+ozonMoney(x.delivery,x.currency)+'</b></div>'+
          '<div class="row" style="margin-top:6px"><span class="grow muted">Реклама</span><b>'+ozonMoney(x.ads,x.currency)+'</b></div>'+
          '<div class="row" style="margin-top:6px"><span class="grow muted">Услуги и прочее</span><b>'+ozonMoney(x.services+x.other,x.currency)+'</b></div>'+
          '<div class="row" style="margin-top:6px"><span class="grow muted">Себестоимость</span><b>-'+ozonMoney(x.cogs,x.currency).replace(/^-/,'')+'</b></div>'+
          '<div class="row" style="margin-top:6px"><span class="grow muted">FBO / кросс-докинг</span><b>-'+ozonMoney(x.fbo,x.currency).replace(/^-/,'')+'</b></div>'+
          '<div class="row" style="margin-top:9px;padding-top:8px;border-top:1px solid #eee"><span class="grow"><b>Чистая прибыль</b></span><b>'+ozonMoney(x.profit,x.currency)+'</b></div>'+
          '<div class="row" style="margin-top:4px"><span class="grow muted">Маржа</span><b>'+x.margin.toLocaleString('ru-RU',{maximumFractionDigits:1})+'%</b></div></div>';
      }).join('');
      const warning=Math.abs(model.unallocated)>0.01?'<div class="link-note">Есть расходы Ozon без SKU на сумму '+ozonMoney(model.unallocated,'KZT')+'. Они учтены в общей прибыли, но не распределены по товарам.</div>':'',fboWarning=Math.max(0,Number(model.unallocatedFbo)||0)>0.01?'<div class="link-note">Кросс-докинг на '+ozonMoney(model.unallocatedFbo,'KZT')+' уже учтён в общей прибыли, но Ozon не дал достаточно данных, чтобы надёжно привязать его к конкретному товару.</div>':'';
      box.innerHTML=cards+'<div class="row" style="gap:8px;margin-top:10px"><button class="btn dark grow" onclick="openOzonProductProfit()">По товарам</button></div><button class="btn full" style="margin-top:8px" onclick="openOzonFinanceDetails()">Все операции Ozon</button>'+warning+fboWarning+'<div class="link-note">FBO/кросс-докинг берётся автоматически из фактических начислений Ozon и связывается с поставкой и SKU. Ручного тарифа нет.</div>';
      window.__ozonProfitModel=model;
    }catch(error){if(box)box.innerHTML='<div class="empty">Не удалось рассчитать прибыль Ozon: '+esc(String(error?.message||error))+'</div>';}
  }
  window.openOzonProductProfit=function(){
    const model=window.__ozonProfitModel;if(!model){if(typeof openStoreDetail==='function')return openStoreDetail('Ozon',typeof reportPeriod!=='undefined'?reportPeriod:30);return renderOzonProfitReport();}
    const adKnown=r=>Math.abs(Number(r.financeAds)||0)>0||(model.performanceAdsConfigured&&model.performanceAdsReady&&(!model.performanceAdsError||model.performanceAdsStale)),adText=r=>adKnown(r)?ozonMoney(Math.abs(r.ads),'KZT'):(model.performanceAdsPending?'загрузка…':(model.performanceAdsError?(model.performanceAdsLimited?'лимит Ozon':'недоступно'):(!model.performanceAdsConfigured?'не подключена':'нет разбивки'))),periodText=model.performanceAdsFrom&&model.performanceAdsTo?model.performanceAdsFrom+' — '+model.performanceAdsTo:'';
    const financeAds=Math.abs((model.groups.find(x=>x.currency==='KZT')||model.groups[0]||{}).ads||0),performanceAds=Math.max(0,Number(model.performanceAdsTotal)||0),adsGap=Math.max(0,financeAds-performanceAds),adsOver=Math.max(0,performanceAds-financeAds);
    const body=model.products.length?model.products.map(r=>'<div class="item" style="margin-top:8px"><div class="row"><div class="grow"><b>'+esc(r.product?.name||'Товар')+'</b><div class="muted">Продано: '+r.qty.toLocaleString('ru-RU')+' шт.</div></div><b>'+ozonMoney(r.profit,'KZT')+'</b></div><div class="row" style="margin-top:6px"><span class="grow muted">Продажи</span><b>'+ozonMoney(r.sales,'KZT')+'</b></div><div class="row" style="margin-top:4px"><span class="grow muted">Расходы Ozon</span><b>'+ozonMoney(r.net-r.sales,'KZT')+'</b></div><div class="row" style="margin-top:4px"><span class="grow muted">Реклама</span><b>'+adText(r)+'</b></div><div class="row" style="margin-top:4px"><span class="grow muted">Себестоимость</span><b>-'+ozonMoney(r.cogs,'KZT').replace(/^-/,'')+'</b></div><div class="row" style="margin-top:4px"><span class="grow muted">FBO / кросс-докинг</span><b>-'+ozonMoney(r.fbo,'KZT').replace(/^-/,'')+'</b></div><div class="row" style="margin-top:6px"><span class="grow muted">Маржа</span><b>'+r.margin.toLocaleString('ru-RU',{maximumFractionDigits:1})+'%</b></div></div>').join(''):'<div class="empty">Нет привязанных продаж Ozon за выбранный период.</div>';
    const retryText=model.performanceAdsRetryAt?new Date(model.performanceAdsRetryAt).toLocaleString('ru-RU',{timeZone:'Asia/Almaty'})+' по Алматы':'';
    const note=model.performanceAdsPending?'<div class="link-note">Реклама Ozon загружается из Performance API. Суммы и прибыль по товарам обновятся автоматически.</div>':(model.performanceAdsError?'<div class="link-note">'+esc(model.performanceAdsError)+(retryText?' · повтор после '+esc(retryText):'')+'. Общая реклама из финансов Ozon уже учтена в чистой прибыли.</div>':(!model.performanceAdsConfigured?'<div class="link-note">Performance API Ozon не подключён — расходы рекламы по SKU недоступны.</div>':('<div class="link-note">Реклама по SKU: '+ozonMoney(performanceAds,'KZT')+(periodText?' · период '+esc(periodText):'')+(adsGap>0.5?' · без привязки '+ozonMoney(adsGap,'KZT'):'')+(adsOver>0.5?' · Performance выше финансов Ozon на '+ozonMoney(adsOver,'KZT'):'')+'</div>')));
    showSheet('<h3>Ozon FBO · прибыль по товарам</h3>'+note+body);
  };
  window.setReportMarket=function(market){
    return baseOzonSetReportMarket?.(market);
  };
  window.renderReports=function(){
    return baseOzonRenderReports?.();
  };
  const initOzonProfit=()=>{};
  if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',initOzonProfit,{once:true});else initOzonProfit();
}catch(error){
  console.warn('Ozon profit compatibility hook failed',error);
}
})();
