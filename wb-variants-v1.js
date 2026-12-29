(function(){
'use strict';
const MIGRATION_KEY='wbRingVariantsV1';
const originalStockProducts=stockProducts;
const originalReserved=reserved;
const originalDisplayStock=productDisplayStock;
const originalAvailableStock=productAvailableStock;
const originalProductCard=productCard;
const originalOpenProduct=openProduct;
const originalBuildProductRenderStats=buildProductRenderStats;

function norm(value){return String(value||'').toLocaleLowerCase('ru-RU').replace(/ё/g,'е').replace(/[^a-zа-я0-9]+/gi,' ').trim().replace(/\s+/g,' ')}
function isGroup(product){return String(product?.kind||'')==='variant-group'}
function children(groupId){return (state.products||[]).filter(product=>String(product?.variantGroupId||'')===String(groupId||''))}
function visibleSizeRows(rows){return rows.filter(row=>!isLegacyVariantRow(row))}
function groupFor(product){return product?.variantGroupId?prod(product.variantGroupId):null}
function colorKey(value){const text=norm(value);if(text.includes('золот'))return'gold';if(text.includes('серебр')||text.includes('серый'))return'silver';return text}
function sizeKey(value){const hit=String(value||'').match(/(?:^|\s)(\d{1,2})\s*$/);return hit?hit[1]:''}
function stockReady(){return typeof warehouseRemoteReady!=='undefined'&&warehouseRemoteReady&&!document.documentElement.hasAttribute('data-warehouse-readonly-cache')}
function wbObservation(product){const variant=product?.wbVariant||{},value=variant.stockObservation||{amount:variant.wbAmount,at:variant.checkedAt,warehouseId:'legacy',legacy:true},at=Number(value?.at),amount=value?.amount;return value&&String(value.warehouseId||'').trim()&&amount!==null&&amount!==undefined&&Number.isInteger(Number(amount))&&Number(amount)>=0&&Number.isFinite(at)&&at>0?value:null}
function groupTotals(group){const rows=children(group.id),physical=rows.reduce((sum,p)=>sum+Math.max(0,Number(p.stock)||0),0),reserve=rows.reduce((sum,p)=>sum+Math.max(0,originalReserved(p)),0),available=rows.reduce((sum,p)=>sum+Math.max(0,originalAvailableStock(p)),0),observations=rows.map(wbObservation),hasWb=rows.length>0&&observations.every(Boolean)&&new Set(observations.map(x=>x?.warehouseId)).size===1,wb=hasWb?observations.reduce((sum,x)=>sum+Number(x.amount),0):null,pending=observations.some(x=>x?.pending===true),at=hasWb?Math.min(...observations.map(x=>Number(x.at))):0,stale=observations.some(x=>x?.legacy)||!at||Date.now()-at>30*60*1000||at>Date.now()+60000;return{rows,physical,reserve,available,wb,hasWb,pending,at,stale}}
function wbStockLabel(totals){if(!totals.hasWb)return 'WB: обновляется';const date=totals.stale&&totals.at?' · снимок '+new Date(totals.at).toLocaleDateString('ru-RU',{timeZone:'Asia/Almaty',day:'2-digit',month:'2-digit'}):'';return 'WB: '+totals.wb+' шт.'+date+((totals.pending||totals.stale||!stockReady())?' · обновляется':'')}


window.isVariantGroupProduct=isGroup;
window.variantChildren=children;
stockProducts=function(){return (state.products||[]).filter(product=>!isBundleProduct(product)&&!isGroup(product))};
reserved=function(product){return isGroup(product)?children(product.id).reduce((sum,row)=>sum+Math.max(0,originalReserved(row)),0):originalReserved(product)};
productDisplayStock=function(product){return isGroup(product)?groupTotals(product).physical:originalDisplayStock(product)};
productAvailableStock=function(product){return isGroup(product)?groupTotals(product).available:originalAvailableStock(product)};

productCard=function(...args){
  const product=args[0];
  if(!isGroup(product))return originalProductCard(...args);
  const totals=groupTotals(product),ready=stockReady(),mismatch=ready&&totals.hasWb&&!totals.pending&&!totals.stale&&totals.wb!==totals.available;
  return `<div class="item variant-group-card" onclick="openProduct('${product.id}')"><div class="row"><div class="grow"><div class="name">${esc(product.name)}</div>${productStoreLinksHtml(product)}${typeof productSalesTrendHtml==='function'?productSalesTrendHtml(product,productRankSpec()):''}<div class="muted">${product.variantMarket==='WB2'?'WB2':'WB1'} · ${visibleSizeRows(totals.rows).length} размеров · <span class="badge">Размеры ›</span></div><div class="product-stock-inline">${`<span style="color:#16752d">В продаже: ${totals.available} шт.</span>${totals.reserve?`<span style="color:#8a5300">Резерв: ${totals.reserve} шт.</span>`:''}<span${mismatch?' style="color:#a40000"':''}>${wbStockLabel(totals)}</span>`}${Number(args[5]?.warehouseReserved)>0?`<span style="color:#8a5300">Резерв FBO на складе: ${Number(args[5].warehouseReserved)} шт.</span>`:''}${!ready?'<span class="muted">Обновляется…</span>':''}</div></div></div></div>`;
};

buildProductRenderStats=function(){
  const stats=originalBuildProductRenderStats();
  const products=Array.isArray(stats?.products)?stats.products:[];
  const groups=products.filter(isGroup);
  const sumMap=(map,rows)=>rows.reduce((sum,row)=>sum+(Number(map?.get(String(row.id)))||0),0);
  for(const group of groups){
    const rows=children(group.id),key=String(group.id);
    if(stats.physicalMap)stats.physicalMap.set(key,sumMap(stats.physicalMap,rows));
    if(stats.reservedMap)stats.reservedMap.set(key,sumMap(stats.reservedMap,rows));
    if(stats.stockMap)stats.stockMap.set(key,sumMap(stats.stockMap,rows));
    if(stats.atWarehouseMap)stats.atWarehouseMap.set(key,sumMap(stats.atWarehouseMap,rows));
    if(stats.warehouseReservedMap)stats.warehouseReservedMap.set(key,sumMap(stats.warehouseReservedMap,rows));
    if(stats.transitMap)stats.transitMap.set(key,sumMap(stats.transitMap,rows));
    if(stats.fboMap)stats.fboMap.set(key,sumMap(stats.fboMap,rows));
    if(stats.searchMap){
      const own=String(stats.searchMap.get(key)||'');
      const childText=rows.map(row=>String(stats.searchMap.get(String(row.id))||productSearchHaystack(row))).join(' ');
      stats.searchMap.set(key,(own+' '+childText).trim());
    }
  }
  stats.products=products.filter(product=>product&&!product.variantGroupId);
  return stats;
};

openProduct=function(pid,market='',days=30){
  const product=prod(pid);if(!isGroup(product))return originalOpenProduct(pid,market,days);
  const totals=groupTotals(product),rows=visibleSizeRows(totals.rows).sort((a,b)=>String(a.variantLabel||a.name).localeCompare(String(b.variantLabel||b.name),'ru',{numeric:true})),freeTotal=rows.reduce((sum,row)=>sum+Math.max(0,originalAvailableStock(row)),0);
  const legacyPhysical=totals.rows.filter(isLegacyVariantRow).reduce((sum,row)=>sum+Math.max(0,Number(row.stock)||0),0);
  const legacyReserved=totals.rows.filter(isLegacyVariantRow).reduce((sum,row)=>sum+Math.max(0,originalReserved(row)),0);
  const legacyNotice=legacyPhysical||legacyReserved?`<div class="link-note">В прежнем учёте: ${legacyPhysical} шт.${legacyReserved?` · резерв ${legacyReserved} шт.`:''}. Инвентаризация размеров их не меняет.</div>`:'';
  const body=rows.map(row=>{const free=Math.max(0,originalAvailableStock(row)),reserve=Math.max(0,originalReserved(row)),observation=wbObservation(row),ready=stockReady();
    const unconfirmed=row.wbSizeStockPending?.[row.wbVariant?.market]===true;
    const mismatch=free===0&&observation?.amount>0;
    const warning=unconfirmed?(mismatch?'На WB есть остаток. Подтверди размер инвентаризацией':'Остаток размера не подтверждён'):mismatch?(observation.pending?'WB ещё не подтвердил ноль':'На WB остался товар при нуле на складе'):'';
    return `<button class="variant-row" onclick="openProduct('${row.id}')"><div class="grow"><b>${esc(row.variantLabel||row.name)}</b><div class="muted">Баркод: ${esc(row.wb||'—')} · chrtId: ${esc(row?.wbVariant?.chrtId||'—')}</div><div class="muted">${wbStockLabel({hasWb:Boolean(observation),wb:observation?.amount,pending:observation?.pending,at:observation?.at,stale:observation?.legacy||Date.now()-Number(observation?.at)>30*60*1000})}${!ready?' · последние данные':''}</div>${warning?'<div style="font-size:12px;color:#a54316">'+warning+'</div>':''}</div><div class="right"><b>${free} шт.</b>${reserve?`<div class="muted">резерв ${reserve}</div>`:''}</div></button>`}).join('');
  showSheet(`<h3>${esc(product.name)}</h3><div class="item"><div class="row"><div class="grow"><div class="label">Всего размеров</div><div class="num">${rows.length}</div></div><div class="right"><div class="label">Доступно</div><div class="num">${totals.available} шт.</div></div></div></div><button type="button" class="btn dark full" onclick="openVariantGroupEditor('${encodeURIComponent(product.id)}')">Редактировать общую карточку</button>${packagingProductBlock(product)}<button type="button" class="btn dark full" onclick="openModal('inventory','${product.id}')">Инвентаризация всех размеров</button>${legacyNotice}<div class="variant-list">${body}</div>${stockReady()&&freeTotal>0?`<button class="btn dark full" onclick="delistVariantGroupAll(\'${product.id}\')">Снять все с продажи · ${freeTotal} шт.</button>`:''}<button class="btn full" onclick="openProductSizeMode('${encodeURIComponent(product.id)}')">Настроить размеры WB</button><div class="link-note">Заказ WB списывает конкретный размер по его баркоду. Название, фото, категория и упаковка редактируются в общей карточке.</div>`);
};

window.delistVariantGroupAll=function(pid){
  if(!requireWarehouseEditReady())return;
  const group=prod(pid);if(!isGroup(group))return;
  const rows=visibleSizeRows(groupTotals(group).rows),available=rows.reduce((sum,row)=>sum+Math.max(0,originalAvailableStock(row)),0);
  if(available<=0)return alert('Нет свободных колец для снятия с продажи.');
  if(!confirm('Снять с продажи все '+available+' шт. «'+group.name+'» по размерам? Товары останутся на складе.'))return;
  const now=Date.now();let moved=0;
  for(const row of rows){const qty=Math.max(0,originalAvailableStock(row));if(!qty)continue;const unitCost=Math.max(0,Number(productDisplayCost(row))||0);row.stock=Math.max(0,(Number(row.stock)||0)-qty);state.purchases.unshift({id:id(),productId:row.id,qty,remainingQty:0,unitCost,landedUnitCost:unitCost,buyTotal:0,delivery:0,status:'at_warehouse',warehouseReceivedAt:now,date:now,relocation:true});log('снятие с продажи',row.id,-qty,'в склад · кольца');refreshProductAverageCost(row);moved+=qty}
  save();closeModal();render();alert('С продажи снято '+moved+' шт. колец. Остатки WB1 обновляются автоматически.')
};
function findExistingVariant(card,size){const color=colorKey(card.color+' '+card.vendorCode);return (state.products||[]).find(product=>!isGroup(product)&&colorKey(product.name)===color&&sizeKey(product.name)===String(size.size)&&norm(product.name).includes('кольцо трансформер'))||null}
function groupName(card){return `Кольцо трансформер ${colorKey(card.color+' '+card.vendorCode)==='gold'?'золотистый':'серебристый'}`}
function siblingCost(color){const values=(state.products||[]).filter(product=>colorKey(product.name)===color&&norm(product.name).includes('кольцо трансформер')&&Number(product.cost)>0).map(product=>Number(product.cost));return values.length?values.reduce((sum,value)=>sum+value,0)/values.length:0}
function createGroup(card,color){let group=(state.products||[]).find(product=>isGroup(product)&&String(product.variantNmId||'')===String(card.nmId));if(group)return group;if(color==='gold')group=(state.products||[]).find(product=>norm(product.wb)===norm(card.vendorCode))||(state.products||[]).find(product=>norm(product.name)==='кольцо трансформер');if(!group){group={id:id(),name:groupName(card),category:'Бижутерия',photo:'',kaspi:'',wb:card.vendorCode,wb2:'',ozon:'',min:0,stock:0,cost:0,totalProfit:0,createdAt:Date.now()};state.products.push(group)}group.name=groupName(card);group.kind='variant-group';group.variantMarket='WB';group.variantNmId=String(card.nmId);group.variantVendorCode=String(card.vendorCode);group.variantColor=color;group.wb=String(card.vendorCode);group.wbAliases=[...new Set([...(Array.isArray(group.wbAliases)?group.wbAliases:[]),String(card.nmId)].map(String).filter(Boolean))];group.stock=0;return group}

async function createSafetyBackup(){const response=await fetch(MILLIONER_API+'/api/warehouse-backups',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({label:'before-wb-size-variants-v1'}),cache:'no-store'}),data=await response.json().catch(()=>null);if(!response.ok||!data?.ok||!data?.backup?.id)throw new Error('Не удалось создать серверную резервную копию. Изменения отменены.');return data.backup}

window.syncWbRingVariants=async function(manual=false){
  if(!manual&&state.settings?.[MIGRATION_KEY]?.completed)return state.settings[MIGRATION_KEY];
  try{
    const response=await fetch(MILLIONER_API+'/api/wb-variants?market=WB&query='+encodeURIComponent('Кольцо трансформер'),{cache:'no-store'}),data=await response.json();if(!response.ok||!data?.ok)throw new Error(data?.error||'Не удалось загрузить размеры WB1');
    const cards=(data.cards||[]).filter(card=>card.sizes?.length>1&&norm(card.title+' '+card.vendorCode).includes('кольцо трансформер'));if(!cards.length)throw new Error('WB1 не вернул карточки колец с размерами');const backup=await createSafetyBackup();let created=0,linked=0;
    for(const card of cards){const color=colorKey(card.color+' '+card.vendorCode);if(!['gold','silver'].includes(color))continue;const group=createGroup(card,color),cost=siblingCost(color)||Number(group.cost)||0;for(const size of card.sizes){let product=findExistingVariant(card,size);if(!product){
      product={id:id(),name:`${group.name} ${size.size}`,category:'Бижутерия',photo:'',kaspi:'',wb:'',wb2:'',ozon:'',min:0,stock:0,cost,totalProfit:0,createdAt:Date.now(),wbSizeStockPending:{WB:true}};
      state.products.push(product);
      created++;
    }
      product.variantGroupId=group.id;product.variantLabel=`${color==='gold'?'Золотистый':'Серебристый'} · размер ${size.size}`;product.wb=String(size.barcode);product.wbAliases=(size.barcodes||[]).filter(value=>String(value)!==String(size.barcode));product.wbVariant={market:'WB',nmId:String(card.nmId),vendorCode:String(card.vendorCode),size:String(size.size),chrtId:Number(size.chrtId),barcode:String(size.barcode),wbAmount:size.amount!==null&&size.amount!==undefined&&Number.isFinite(Number(size.amount))?Number(size.amount):null,checkedAt:Date.now()};linked++}
    }
    state.settings=state.settings||{};state.settings[MIGRATION_KEY]={completed:true,at:Date.now(),cards:cards.length,created,linked,importedStock:0,backupId:backup.id,backupRevision:backup.revision,warehouseId:data.warehouseId||'',warnings:data.warnings||[]};save();render();if(manual)alert(`Размеры WB1 обновлены: ${linked} вариантов.${created?` Создано новых: ${created}, нужен фактический пересчёт.`:''}\nРезервная копия: №${backup.id}, ревизия ${backup.revision}.${(data.warnings||[]).length?'\n'+data.warnings.join('\n'):''}`);return state.settings[MIGRATION_KEY]
  }catch(error){if(manual)alert('Не удалось обновить размеры WB1: '+String(error?.message||error));throw error}
};

function variantGroupForCard(card,market){
  return (state.products||[]).find(product=>isGroup(product)&&String(product.variantMarket||'').toUpperCase()===market&&String(product.variantNmId||'')===String(card.nmId||''));
}
function manualVariantGroup(card,market){
  let group=variantGroupForCard(card,market);if(group)return group;
  const title=String(card.title||card.vendorCode||'Товар WB').trim();
  group={id:(market==='WB3'?'inferno:':'')+id(),name:title,category:'',photo:'',kaspi:'',wb:'',wb2:'',ozon:'',min:0,stock:0,cost:0,totalProfit:0,createdAt:Date.now(),kind:'variant-group',variantMarket:market,variantNmId:String(card.nmId||''),variantVendorCode:String(card.vendorCode||'')};
  group[market==='WB3'?'wb3':market==='WB2'?'wb2':'wb']=String(card.vendorCode||'');
  state.products.push(group);return group;
}
function manualVariantProduct(card,size,market){
  const group=manualVariantGroup(card,market),field=market==='WB3'?'wb3':market==='WB2'?'wb2':'wb';
  let product=(state.products||[]).find(row=>String(row?.variantGroupId||'')===String(group.id)&&(
    Number(row?.wbVariant?.chrtId||0)===Number(size.chrtId||0)||String(row?.wbVariant?.size||'')===String(size.size||'')
  ));
  if(!product){
    const label=String(size.size||'Без размера');
    product={id:(market==='WB3'?'inferno:':'')+id(),name:`${group.name} · размер ${label}`,category:group.category||'',photo:group.photo||'',kaspi:'',wb:'',wb2:'',ozon:'',min:0,stock:0,cost:0,totalProfit:0,createdAt:Date.now(),variantGroupId:group.id,variantLabel:`Размер ${label}`};
    state.products.push(product);
  }
  product.variantGroupId=group.id;product.variantLabel=`Размер ${String(size.size||'Без размера')}`;
  product[field]=String(size.barcode||product[field]||'');
  const aliasField=field+'Aliases',aliases=[...(Array.isArray(product[aliasField])?product[aliasField]:[]),...(size.barcodes||[])].map(String).filter(Boolean);
  product[aliasField]=[...new Set(aliases.filter(value=>value!==String(product[field]||'')))];
  product.wbVariant={market,nmId:String(card.nmId||''),vendorCode:String(card.vendorCode||''),size:String(size.size||''),chrtId:Number(size.chrtId||0),barcode:String(size.barcode||''),wbAmount:size.amount!==null&&size.amount!==undefined&&Number.isFinite(Number(size.amount))?Number(size.amount):null,checkedAt:Date.now()};
  return product;
}

window.choosePendingWbVariant=function(cardIndex,sizeIndex){
  const link=window.pendingMarketplaceLink,card=window.pendingWbVariantCards?.[Number(cardIndex)],size=card?.sizes?.[Number(sizeIndex)];
  if(!link||!card||!size)return alert('Размер WB не найден. Обновите список.');
  const market=['WB2','WB3'].includes(String(link.market))?String(link.market):'WB',product=manualVariantProduct(card,size,market);
  if(attachMarketplaceSku(product,market,link.sku||size.barcode,link.feedKey)!==false){closeModal();render()}
};

window.loadPendingWbVariants=async function(){
  const link=window.pendingMarketplaceLink,panel=document.getElementById('wbVariantLinkPanel');if(!link||!panel||!['WB','WB2','WB3'].includes(String(link.market)))return;
  panel.innerHTML='<div class="muted">Загружаю размеры и баркоды WB…</div>';
  try{
    const response=await fetch(MILLIONER_API+'/api/wb-variants?market='+encodeURIComponent(link.market)+'&query='+encodeURIComponent(link.sku||''),{cache:'no-store'}),data=await response.json().catch(()=>({}));
    if(!response.ok||!data?.ok)throw new Error(data?.error||('HTTP '+response.status));
    const cards=Array.isArray(data.cards)?data.cards:[];window.pendingWbVariantCards=cards;
    if(!cards.length){panel.innerHTML='<div class="muted">Карточка с размерами по этому баркоду не найдена. Можно найти обычный товар по названию ниже.</div>';return}
    const pendingSku=String(link.sku||'').trim();
    panel.innerHTML='<b>Выберите размер из карточки WB</b><div class="muted" style="margin-top:3px">Каждый размер сохранится отдельным остатком со своим баркодом.</div>'+cards.map((card,cardIndex)=>`<div class="wb-variant-link-card"><div class="muted">${esc(card.title||card.vendorCode)} · ${esc(card.vendorCode||card.nmId)}</div><div class="wb-variant-link-sizes">${(card.sizes||[]).map((size,sizeIndex)=>{const exact=(size.barcodes||[]).map(String).includes(pendingSku),amount=size.amount!==null&&size.amount!==undefined&&Number.isFinite(Number(size.amount))?` · WB ${Number(size.amount)} шт.`:'';return `<button type="button" class="btn ${exact?'dark':''}" onclick="choosePendingWbVariant(${cardIndex},${sizeIndex})"><b>${esc(size.size||'Без размера')}</b><span>${esc(size.barcode||'')}${amount}${exact?' · из заказа':''}</span></button>`}).join('')}</div></div>`).join('');
  }catch(error){panel.innerHTML='<div class="muted" style="color:var(--bad)">Не удалось загрузить размеры WB: '+esc(String(error?.message||error))+'</div><button type="button" class="btn" onclick="loadPendingWbVariants()">Повторить</button>'}
};

const originalOpenMarketplaceLink=window.openMarketplaceLink;
if(typeof originalOpenMarketplaceLink==='function')window.openMarketplaceLink=function(market,sku,context='',feedKey='',productName=''){
  originalOpenMarketplaceLink.apply(this,arguments);
  if(!['WB','WB2','WB3'].includes(String(market)))return;
  const suggestions=document.getElementById('linkSuggestions');if(!suggestions)return;
  const panel=document.createElement('div');panel.id='wbVariantLinkPanel';panel.className='item';panel.style.marginBottom='10px';suggestions.before(panel);
  if(market==='WB3'&&feedKey){panel.textContent='Выберите товар склада по названию. Текущая карточка WB3 и размер будут проверены по самому заказу.';return;}
  loadPendingWbVariants();
};

const style=document.createElement('style');style.textContent='.variant-group-card{border-left:4px solid #7b2cbf}.variant-group-icon{display:grid;place-items:center;width:44px;height:44px;flex:0 0 44px;border-radius:13px;background:#f3e9ff;color:#6b21a8;font-size:22px}.variant-list{display:flex;flex-direction:column;gap:7px;margin-top:10px}.variant-row{width:100%;display:flex;align-items:center;gap:10px;padding:12px;border:1px solid var(--line);border-radius:14px;background:#fff;text-align:left;color:inherit}.variant-row:active{background:#f5f6f8}.wb-variant-link-card{margin-top:8px}.wb-variant-link-sizes{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:5px;margin-top:5px}.wb-variant-link-sizes .btn{margin:0;padding:7px 5px;min-width:0}.wb-variant-link-sizes .btn b,.wb-variant-link-sizes .btn span{display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.wb-variant-link-sizes .btn span{font-size:7px;margin-top:2px;opacity:.75}@media(max-width:440px){.wb-variant-link-sizes{grid-template-columns:repeat(2,minmax(0,1fr))}}';document.head.appendChild(style);

function start(){if(typeof state==='undefined'||!state?.settings||typeof warehouseRemoteReady==='undefined'||!warehouseRemoteReady){setTimeout(start,1200);return}syncWbRingVariants(false).catch(()=>setTimeout(start,60_000))}
setTimeout(start,3500);
})();
