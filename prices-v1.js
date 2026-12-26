(function(){
'use strict';

const PRICE_UI_KEY=(typeof KEY==='string'?KEY:'sklad_mvp_v2')+'_prices_ui_v1';
const PRICE_MARKETS=window.WB3_ONLY?['WB']:['Kaspi','WB','WB2','WB3','Ozon'];
const PRICE_CLIENT_TTL_MS=2*60*1000;
let priceUi={market:'Kaspi',q:'',sort:'asc',hidden:{},groupFilter:'all',groupId:'',summaryFilter:'all'};
Object.assign(priceUi,{deliverySettings:{},sortMetric:'price'});
if(window.WB3_ONLY)priceUi.market='WB';
let priceExpanded=null;
const priceSelected={Kaspi:new Set(),WB:new Set(),WB2:new Set(),WB3:new Set()};
try{
  const saved=JSON.parse(localStorage.getItem(PRICE_UI_KEY)||'{}')||{};
  if(PRICE_MARKETS.includes(saved.market))priceUi.market=saved.market;
  priceUi.q=String(saved.q||'');
  if(saved.sort==='desc'||saved.sort==='asc')priceUi.sort=saved.sort;
  if(saved.sortMetric==='quantity')priceUi.sortMetric='quantity';
  if(saved.hidden&&typeof saved.hidden==='object')priceUi.hidden=saved.hidden;
  if(saved.groupFilter==='ungrouped')priceUi.groupFilter='ungrouped';
  priceUi.groupId=String(saved.groupId||'');
  if(saved.deliverySettings&&typeof saved.deliverySettings==='object')priceUi.deliverySettings=saved.deliverySettings;
}catch{}
const priceCache=new Map();
const priceFetchInFlight=new Map();
const priceErrors=new Map();
const priceCooldowns=new Map();
const priceEpoch=new Map();
let priceLoadSeq=0;

function rememberPriceUi(){
  try{localStorage.setItem(PRICE_UI_KEY,JSON.stringify(priceUi))}catch{}
}
function pEsc(value){
  return String(value??'').replace(/[&<>"']/g,ch=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#039;'}[ch]));
}
function pNum(value){
  const n=Number(value);return Number.isFinite(n)?n:0;
}
function pMoney(value,currency='KZT'){
  const n=pNum(value);if(!(n>0))return '—';
  const code=String(currency||'').toUpperCase();
  const suffix=code==='KZT'?' ₸':code==='RUB'?' ₽':code?' '+code:'';
  return n.toLocaleString('ru-RU',{maximumFractionDigits:2})+suffix;
}
function pRange(min,max,currency){
  const a=pNum(min),b=pNum(max);
  if(!(a>0))return '—';
  return b>a?pMoney(a,currency)+' – '+pMoney(b,currency):pMoney(a,currency);
}
function marketLabel(market){
  return market==='WB'?'WB 1':market==='WB2'?'WB2':market==='WB3'?'WB3':market;
}
function activeSnapshot(){
  return priceCache.get(priceUi.market)||null;
}
function activeRows(){
  return Array.isArray(activeSnapshot()?.rows)?activeSnapshot().rows:[];
}
function priceHiddenKeys(market=priceUi.market){
  const rows=priceUi.hidden?.[market];return Array.isArray(rows)?rows.map(String):[];
}
function priceRowKey(row){
  if(!row)return'';
  const market=String(row.market||priceUi.market||'');
  if((market==='WB'||market==='WB2'||market==='WB3'))return market+'|nm:'+String(row.remoteId||row.nmID||row.sku||row.name||'');
  if(market==='Ozon')return market+'|'+String(row.accountId||row.account||'')+'|'+String(row.sku||row.remoteId||row.productId||row.name||'');
  return market+'|'+String(row.productId||row.sku||row.remoteId||row.name||'');
}
function priceIsHidden(row,market=priceUi.market){
  const key=priceRowKey(row);return Boolean(key&&priceHiddenKeys(market).includes(key));
}
function priceRememberHidden(market,keys){
  priceUi.hidden={...(priceUi.hidden||{}),[market]:[...new Set((keys||[]).map(String).filter(Boolean))]};rememberPriceUi();
}
function priceSelection(market=priceUi.market){
  return priceSelected[market]||new Set();
}
function priceIsWbMarket(market=priceUi.market){
  return (market==='WB'||market==='WB2'||market==='WB3');
}
function priceCanSelect(market=priceUi.market){return market==='Kaspi'||priceIsWbMarket(market)}
function priceSelectionId(row){return priceIsWbMarket(row?.market)?String(row.remoteId||''):priceRowKey(row)}
function priceGroupLabel(row){return String(row?.groupName||'').trim()||('Группа '+String(row?.groupImtId||''))}
function priceGroupText(row){
  if(!row?.groupImtId)return 'Группа WB · нет данных';
  const name=String(row.groupName||'').trim();
  const title=name?'Группа WB · '+name:'Группа WB № '+row.groupImtId;
  if(row.grouped)return title+' · карточек '+Number(row.groupSize);
  if(Number(row.groupSize)===1)return (name?title:'Группа WB № '+row.groupImtId)+' · 1 карточка в снимке';
  return title+' · состав неизвестен';
}
function priceGroupBadge(row){
  if(!priceIsWbMarket(row.market))return '';
  const colors=row.grouped?'background:#dbf3e8;color:#075e46':row.groupImtId?'background:#eef1f5;color:#394457':'background:#fff2d9;color:#805200';
  const count=Number(row.groupSize),name=String(row.groupName||'').trim()||String(row.groupImtId||'нет данных');
  const label='Гр. '+name+(row.groupImtId&&Number.isInteger(count)&&count>0&&(row.grouped||count===1)?' ('+count+')':'');
  return '<span class="price-group-badge" style="'+colors+'" title="'+pEsc(priceGroupText(row))+'">'+pEsc(label)+'</span>';
}
function priceMatchesGroup(row){
  if(!priceIsWbMarket(row?.market))return true;
  if(priceUi.groupId)return String(row?.groupImtId||'')===String(priceUi.groupId);
  if(priceUi.groupFilter==='ungrouped')return !!row?.groupImtId&&Number(row.groupSize)===1;
  return true;
}
function priceBaseRows(){
  const q=priceUi.q.trim().toLocaleLowerCase('ru-RU');
  return activeRows().map((row,index)=>({row,index})).filter(({row})=>{
    if(priceIsHidden(row)||!priceMatchesGroup(row))return false;
    if(!q)return true;
    return [row.name,row.sku,row.remoteId,row.account,row.groupName,row.groupImtId].some(value=>String(value||'').toLocaleLowerCase('ru-RU').includes(q));
  });
}
const PRICE_SUMMARY_FILTERS={
  all:{label:'Все',matches:()=>true},
  discount:{label:'Со скидкой',matches:row=>priceDiscountValue(row)>0},
  noDiscount:{label:'Без скидки',matches:row=>priceDiscountValue(row)<=0},
  missing:{label:'Без цены',matches:row=>!(pNum(row.price)>0||pNum(row.finalPrice)>0)},
  hasPrice:{label:'С ценой',matches:row=>pNum(row.price)>0||pNum(row.finalPrice)>0},
  noRange:{label:'Без диап.',wbOnly:true,range:true,matches:row=>row.priceRangeEnabled===false},
  hasRange:{label:'С диап.',wbOnly:true,range:true,matches:row=>row.priceRangeEnabled===true},
  noStop:{label:'Без стопа',wbOnly:true,matches:row=>!row.promoStop?.enabled&&!row.promoStop?.restoring},
  hasStop:{label:'Со стопом',wbOnly:true,matches:row=>Boolean(row.promoStop?.enabled||row.promoStop?.restoring)}
};
// The stable button selects the displayed side, and repeat tap flips the pair.
const PRICE_SUMMARY_BUTTONS={
  all:{countId:'pricePositionCount',modes:['all']},
  discount:{countId:'priceDiscountCount',modes:['discount','noDiscount']},
  missing:{countId:'priceMissingCount',modes:['missing','hasPrice']},
  noRange:{countId:'priceNoRangeCount',modes:['noRange','hasRange']},
  noStop:{countId:'priceNoStopCount',modes:['noStop','hasStop']}
};
const priceSummaryModes={};
function resetPriceSummaryModes(){
  for(const [name,button] of Object.entries(PRICE_SUMMARY_BUTTONS))priceSummaryModes[name]=button.modes[0];
}
resetPriceSummaryModes();
function priceSummaryFilter(){
  const rule=PRICE_SUMMARY_FILTERS[priceUi.summaryFilter];
  return rule&&(!rule.wbOnly||priceIsWbMarket())?priceUi.summaryFilter:'all';
}
function priceMatchesSummary(row,filter=priceSummaryFilter()){
  return filter==='all'||(!row.error&&PRICE_SUMMARY_FILTERS[filter]?.matches(row));
}
function priceVisibleRows(){
  return priceBaseRows().filter(({row})=>!row.error&&priceMatchesSummary(row));
}
function priceSummaryCounts(base=priceBaseRows()){
  const valid=base.map(({row})=>row).filter(row=>!row.error),counts={};
  for(const [name,rule] of Object.entries(PRICE_SUMMARY_FILTERS)){
    counts[name]=(rule.wbOnly&&!priceIsWbMarket())||(rule.range&&valid.some(row=>typeof row.priceRangeEnabled!=='boolean'))?null:valid.filter(rule.matches).length;
  }
  return counts;
}
function updatePriceSummaryButtons(){
  const selected=priceSummaryFilter();
  for(const button of document.querySelectorAll?.('[data-price-summary]')||[]){
    const name=button.dataset.priceSummary,config=PRICE_SUMMARY_BUTTONS[name];
    if(!config)continue;
    const mode=priceSummaryModes[name],rule=PRICE_SUMMARY_FILTERS[mode],active=selected===mode;
    button.hidden=!!rule.wbOnly&&!priceIsWbMarket();
    button.setAttribute('aria-pressed',String(active));
    const label=button.querySelector?.('.label');if(label)label.textContent=rule.label;
    const next=config.modes[(config.modes.indexOf(mode)+1)%config.modes.length];
    button.title=active&&next!==mode?'Повторное нажатие: '+PRICE_SUMMARY_FILTERS[next].label:rule.label;
  }
}
function updatePriceSummary(base=priceBaseRows()){
  const counts=priceSummaryCounts(base);
  for(const [name,config] of Object.entries(PRICE_SUMMARY_BUTTONS)){
    const value=counts[priceSummaryModes[name]],el=document.getElementById(config.countId);
    if(el)el.textContent=value===null?'—':value.toLocaleString('ru-RU');
  }
  updatePriceSummaryButtons();
}
function prunePriceSummarySelection(){
  const visible=new Set(priceVisibleRows().map(({row})=>priceSelectionId(row)));
  const selected=priceSelection();for(const id of selected)if(!visible.has(id))selected.delete(id);
}
window.priceSetSummaryFilter=function(name){
  if(!Object.hasOwn(PRICE_SUMMARY_BUTTONS,name))return;
  const config=PRICE_SUMMARY_BUTTONS[name],mode=priceSummaryModes[name];
  if(PRICE_SUMMARY_FILTERS[mode].wbOnly&&!priceIsWbMarket())return;
  const selected=priceSummaryFilter();
  const next=selected===mode?config.modes[(config.modes.indexOf(mode)+1)%config.modes.length]:mode;
  if(selected===next)return;
  priceSummaryModes[name]=next;
  priceUi.summaryFilter=next;priceExpanded=null;prunePriceSummarySelection();paintPrices();
};
function updatePriceRangeSnapshot(market,nm,rule){
  if(!priceIsWbMarket(market))return false;
  const row=priceCache.get(market)?.rows?.find(row=>String(row.remoteId)===String(nm));
  if(!row)return false;
  const enabled=rule.enabled===true&&Number(rule.min)>0&&Number(rule.max)>=Number(rule.min);
  if(row.priceRangeEnabled===enabled)return false;
  row.priceRangeEnabled=enabled;bumpPriceEpoch(market);
  if(market!==priceUi.market)return false;
  if(!priceMatchesSummary(row)){
    priceExpanded=null;prunePriceSummarySelection();paintPrices();return true;
  }
  updatePriceSummary();return false;
}
function updatePriceGroupTools(){
  const tools=document.getElementById('priceGroupTools'),select=document.getElementById('priceGroupSelect'),
    merge=document.getElementById('priceGroupMerge'),detach=document.getElementById('priceGroupDetach');
  const isWb=priceIsWbMarket(),selection=priceSelection();
  if(tools)tools.hidden=!isWb;const actions=document.getElementById('priceGroupActions');if(actions)actions.hidden=!isWb;if(!isWb)return;
  if(select){
    const groups=new Map(),q=priceUi.q.trim().toLocaleLowerCase('ru-RU');
    for(const row of activeRows()){
      if(row?.error||!row?.grouped||!row?.groupImtId||priceIsHidden(row))continue;
      if(q&&![row.name,row.sku,row.remoteId,row.account,row.groupName,row.groupImtId].some(value=>String(value||'').toLocaleLowerCase('ru-RU').includes(q)))continue;
      const id=String(row.groupImtId),group=groups.get(id)||{row,count:0};
      group.count+=1;groups.set(id,group);
    }
    const options=['<option value="">Все группы</option>','<option value="__ungrouped__">Без группы</option>',...[...groups.entries()].sort((a,b)=>String(a[1].row?.name||'').localeCompare(String(b[1].row?.name||''),'ru')).map(([id,group])=>'<option value="'+pEsc(id)+'">'+pEsc(priceGroupLabel(group.row))+' · '+(group.count===Number(group.row.groupSize)?group.count:group.count+' видно / '+Number(group.row.groupSize))+'</option>')];
    // Keep the current filter explicit; never silently switch to unrelated products.
    if(priceUi.groupId&&!groups.has(priceUi.groupId))options.push('<option value="'+pEsc(priceUi.groupId)+'">Группа '+pEsc(priceUi.groupId)+' · нет видимых товаров</option>');
    select.innerHTML=options.join('');select.value=priceUi.groupFilter==='ungrouped'?'__ungrouped__':priceUi.groupId||'';
  }
  const rename=document.getElementById('priceGroupName');
  if(rename)rename.disabled=!priceUi.groupId||!activeRows().some(row=>row.grouped&&String(row.groupImtId)===priceUi.groupId);
  if(merge)merge.disabled=!selection.size;
  if(detach)detach.disabled=!selection.size;
}
function updatePriceBulkTools(indexed=priceVisibleRows()){
  const tools=document.getElementById('priceBulkTools'),all=document.getElementById('priceSelectAll'),count=document.getElementById('priceSelectedCount'),
    night=document.getElementById('priceBulkNight'),
    range=document.getElementById('priceBulkRange'),protection=document.getElementById('priceBulkProtection'),stop=document.getElementById('priceBulkPromoStop'),price=document.getElementById('priceBulkPrice');
  const isWb=priceIsWbMarket(),selection=priceSelection(),visibleIds=indexed.filter(({row})=>!row.error).map(({row})=>priceSelectionId(row)).filter(Boolean),
    selectedVisible=visibleIds.filter(id=>selection.has(id)).length;
  if(tools){tools.hidden=!priceCanSelect();tools.classList.toggle('kaspi',priceUi.market==='Kaspi');}
  const toggle=document.getElementById('priceBulkToggle'),badge=document.getElementById('priceBulkBadge');
  if(toggle){toggle.hidden=!priceCanSelect();toggle.setAttribute('aria-expanded',String(Boolean(tools?.open)));}
  if(badge){badge.hidden=!selection.size;badge.textContent=String(selection.size);}
  const docs=document.getElementById('priceBulkDocuments');if(docs)docs.hidden=!isWb;
  if(night)night.hidden=true;
  for(const button of [range,protection,stop])if(button)button.hidden=!isWb;
  if(price)price.textContent=isWb?'Цена / скидка':'Изменить цену';
  if(all){
    all.checked=Boolean(visibleIds.length)&&selectedVisible===visibleIds.length;
    all.indeterminate=selectedVisible>0&&selectedVisible<visibleIds.length;
  }
  if(count)count.textContent=selection.size?'Выбрано '+selection.size:'';


  if(night)night.disabled=!selection.size;
  if(range)range.disabled=!selection.size;
  if(protection)protection.disabled=!selection.size;
  if(stop)stop.disabled=!selection.size;
  if(price)price.disabled=!selection.size;
  updatePriceGroupTools();
}

function priceHideAction(index){
  return '<button type="button" class="btn full price-hide-action" onclick="hidePriceRow('+Number(index)+')">Скрыть из списка</button>';
}
function priceSnapshotFresh(data){
  const when=Number(data?.fetchedAt)||0;
  return Boolean(data&&!data.stale&&when>0&&Date.now()-when<PRICE_CLIENT_TTL_MS);
}
function priceEpochValue(market){
  return Number(priceEpoch.get(market)||0);
}
function bumpPriceEpoch(market){
  priceEpoch.set(market,priceEpochValue(market)+1);
}
function priceSortValue(row){
  const price=pNum(row?.price);if(price>0)return price;
  const final=pNum(row?.finalPrice);return final>0?final:NaN;
}
function priceQuantityValue(row){const value=row?.ownAvailable;return row?.error||row?.ownStockKnown!==true||value===null||value===undefined||value===''||!Number.isFinite(Number(value))||Number(value)<0?NaN:Number(value)}
function priceCompareRows(a,b){
  const quantity=priceUi.sortMetric==='quantity',av=quantity?priceQuantityValue(a.row):priceSortValue(a.row),bv=quantity?priceQuantityValue(b.row):priceSortValue(b.row),aMissing=quantity?!Number.isFinite(av):!(av>0),bMissing=quantity?!Number.isFinite(bv):!(bv>0);
  if(aMissing!==bMissing)return aMissing?1:-1;
  if(!aMissing&&Math.abs(av-bv)>.000001)return priceUi.sort==='desc'?bv-av:av-bv;
  const byName=String(a.row?.name||a.row?.sku||'').localeCompare(String(b.row?.name||b.row?.sku||''),'ru',{sensitivity:'base'});
  return byName||a.index-b.index;
}
function priceDiscountValue(row){
  if(Number.isFinite(Number(row?.discount)))return Math.max(0,Number(row.discount)||0);
  const old=pNum(row?.oldPrice),current=pNum(row?.finalPrice||row?.price);
  return old>current&&current>0?Math.round((1-current/old)*100):0;
}
function setPriceStatus(text,kind=''){
  const el=document.getElementById('priceStatus');if(!el)return;
  el.textContent=text||'';
  el.className='price-status'+(kind?' '+kind:'');
}
function pricePickerMarketLabel(market){
  return market==='WB'?(window.WB3_ONLY?'WB3':'WB1'):market;
}
let priceMarketStockMenu=null;
function priceMarketStockActive(menu){
  return priceMarketStockMenu===menu&&document.getElementById('priceMarketMenu')?.isConnected&&document.getElementById('modal')?.classList.contains('open');
}
function paintPriceMarketMenu(menu){
  const rows=PRICE_MARKETS.map(market=>{
    const selected=market===priceUi.market,label=pricePickerMarketLabel(market),editor=menu.editor?.market===market?menu.editor:null;
    const choice='<button type="button" class="price-market-choice" aria-pressed="'+selected+'" onclick="choosePriceMarket(\''+market+'\')"><span>'+pEsc(label)+'</span><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8"/>'+(selected?'<path d="m8 12 3 3 5-6"/>':'')+'</svg></button>';
    const stock=priceIsWbMarket(market)?'<button type="button" class="price-market-stock" aria-label="Учёт остатков '+pEsc(label)+'" aria-expanded="'+Boolean(editor)+'" onclick="expandPriceMarketStock(\''+market+'\')"'+(editor?.saving?' disabled':'')+'>'+(editor?.saving?'Сохраняю…':'Учёт остатков')+'</button>':'';
    if(!editor)return '<div class="price-market-option'+(selected?' selected':'')+'">'+choice+stock+'</div>';
    const disabled=editor.saving?' disabled':'';
    const boxes=editor.current?'<div class="price-market-stock-boxes"><label class="price-market-stock-check"><input type="checkbox" aria-label="FBO '+pEsc(label)+'" '+(editor.fbo?'checked':'')+disabled+' onchange="setPriceMarketStock(\'fbo\',this.checked)">FBO</label>'+
      '<label class="price-market-stock-check"><input type="checkbox" aria-label="FBS '+pEsc(label)+'" '+(editor.fbs?'checked':'')+disabled+' onchange="setPriceMarketStock(\'fbs\',this.checked)">FBS</label></div>':'<span class="price-market-stock-loading" role="status">'+pEsc(editor.error||'Загрузка…')+'</span>';
    return '<div class="price-market-option'+(selected?' selected':'')+'">'+choice+'<div class="price-market-stock-cell">'+stock+boxes+
      '<div id="priceMarketStockStatus" class="price-market-stock-status" role="status">'+pEsc(editor.status||'')+'</div></div></div>';
  }).join('');
  showSheet('<h3>Магазин</h3><div id="priceMarketMenu" class="price-market-menu">'+rows+'</div>');
}
window.openPriceMarketMenu=function(){
  priceMarketStockMenu={editor:null,cache:new Map()};
  paintPriceMarketMenu(priceMarketStockMenu);
};
function priceMarketStockLoaded(editor,current){
  const source=current.source||current.defaultSource;
  if(!['fbs','fbo','both'].includes(source))throw Error('Не удалось определить источник остатков');
  editor.current=current;editor.fbo=source!=='fbs';editor.fbs=source!=='fbo';
}
window.expandPriceMarketStock=async function(market){
  const menu=priceMarketStockMenu;
  if(!menu||!priceMarketStockActive(menu)||!PRICE_MARKETS.includes(market)||!priceIsWbMarket(market)||menu.editor?.saving)return;
  if(menu.editor?.market===market){await collapsePriceMarketStock(menu);return;}
  if(menu.editor&&!(await collapsePriceMarketStock(menu)))return;
  if(!priceMarketStockActive(menu))return;
  if(market==='WB3'&&!window.WB3_ONLY&&!window.unifiedWarehouseEnabled){window.openWbStockGuard(market);return;}
  const editor={market,requestMarket:window.WB3_ONLY?'WB':market};
  menu.editor=editor;
  try{
    if(menu.cache.has(market)){priceMarketStockLoaded(editor,menu.cache.get(market));paintPriceMarketMenu(menu);return;}
    paintPriceMarketMenu(menu);
    const current=await wbStockGuardRequest(editor.requestMarket);
    if(!priceMarketStockActive(menu)||menu.editor!==editor)return;
    priceMarketStockLoaded(editor,current);menu.cache.set(market,current);
    paintPriceMarketMenu(menu);
  }catch(error){if(priceMarketStockActive(menu)&&menu.editor===editor){editor.error=error.message;paintPriceMarketMenu(menu);}}
};
window.setPriceMarketStock=function(field,checked){
  const editor=priceMarketStockMenu?.editor;
  if(!editor?.current||editor.saving||!['fbs','fbo'].includes(field))return;
  editor[field]=Boolean(checked);editor.status=editor.fbs||editor.fbo?'':'Выбери склад';
  const status=document.getElementById('priceMarketStockStatus');
  if(status)status.textContent=editor.status;
};
async function collapsePriceMarketStock(menu){
  const editor=menu?.editor;
  if(!editor||!priceMarketStockActive(menu)||editor.saving)return false;
  if(!editor.current){menu.editor=null;paintPriceMarketMenu(menu);return true;}
  if(!(editor.fbs||editor.fbo)){editor.status='Выбери склад';paintPriceMarketMenu(menu);return false;}
  const source=editor.fbs?(editor.fbo?'both':'fbs'):'fbo';
  if((editor.current.source||editor.current.defaultSource)===source){menu.editor=null;paintPriceMarketMenu(menu);return true;}
  editor.saving=true;editor.status='';paintPriceMarketMenu(menu);
  try{
    await wbStockGuardRequest(editor.requestMarket,source);
    const current={...editor.current,source};menu.cache.set(editor.market,current);
    bumpPriceEpoch(editor.requestMarket);priceCache.delete(editor.requestMarket);
    if(editor.requestMarket===priceUi.market&&document.getElementById('prices')?.classList.contains('active'))void window.renderPrices();
    if(priceMarketStockActive(menu)&&menu.editor===editor){menu.editor=null;paintPriceMarketMenu(menu);}
    return true;
  }catch(error){editor.status=error.message;return false;}
  finally{editor.saving=false;if(priceMarketStockActive(menu)&&menu.editor===editor)paintPriceMarketMenu(menu);}
}
window.choosePriceMarket=function(market){
  if(!PRICE_MARKETS.includes(market)||priceMarketStockMenu?.editor?.saving)return;
  priceMarketStockMenu=null;closeModal();window.priceSetMarket(market);
};
function setPriceTabs(){
  const market=document.getElementById('priceMarketSelect'),label=document.getElementById('priceMarketLabel');
  if(market){market.value=priceUi.market;market.setAttribute('aria-label','Магазин: '+pricePickerMarketLabel(priceUi.market));}
  if(label)label.textContent=pricePickerMarketLabel(priceUi.market);
  const q=document.getElementById('priceSearch');
  if(q&&q.value!==priceUi.q)q.value=priceUi.q;
  const sort=document.getElementById('priceSortButton'),direction=document.getElementById('priceSortDirection'),desc=priceUi.sort==='desc',quantity=priceUi.sortMetric==='quantity';
  if(sort){sort.textContent=quantity?'Кол-во':'Цена';const label=quantity?'Сортировка по количеству на моём складе. Переключить на цену':'Сортировка по цене. Переключить на количество';sort.setAttribute('aria-label',label);sort.title=label;}
  if(direction){const label=quantity?(desc?'Сначала больше':'Сначала меньше'):(desc?'Сначала дорогие':'Сначала дешёвые');direction.setAttribute('data-direction',desc?'desc':'asc');direction.setAttribute('aria-label',label+'. Изменить направление');direction.title=label;}
  const hidden=document.getElementById('priceHiddenButton'),hiddenCountEl=document.getElementById('priceHiddenCount'),hiddenCount=priceHiddenKeys().length;
  if(hidden){hidden.hidden=!hiddenCount;hidden.setAttribute('aria-label','Показать скрытые товары: '+hiddenCount);}
  if(hiddenCountEl)hiddenCountEl.textContent=String(hiddenCount);
  updatePriceSummaryButtons();updatePriceBulkTools();
}
function priceRetryLabel(retryAt){
  const ts=Number(retryAt)||0;
  return ts>Date.now()?new Date(ts).toLocaleTimeString('ru-RU',{hour:'2-digit',minute:'2-digit'}):'через несколько секунд';
}
function priceTimeLabel(value){
  const ts=Number(value)||0;return ts>0?new Date(ts).toLocaleTimeString('ru-RU',{hour:'2-digit',minute:'2-digit'}):'';
}
function wbServerStatus(data){
  const next=priceTimeLabel(data?.nextSyncAt),stamp=priceTimeLabel(data?.fetchedAt);
  const pending=Math.max(0,Number(data?.pendingCount)||0),sent=Math.max(0,Number(data?.sentCount)||0),queued=pending+sent;
  if(data?.waiting){
    return 'Ждём первый серверный сеанс с WB'+(next?' · следующая попытка '+next:'');
  }
  if(!data?.syncError&&!queued)return '';
  let text=data?.syncError?'Последняя связь с WB не удалась'+(stamp?' · данные на '+stamp:''):'';
  if(queued)text+=(text?' · ':'')+'Изменений в очереди: '+queued;
  if(next)text+=' · следующий сеанс '+next;
  return text;
}
function priceErrorText(error){
  const text=String(error?.message||error||'Не удалось загрузить цены');
  if(((priceUi.market==='WB'||priceUi.market==='WB2'||priceUi.market==='WB3'))&&Number(error?.status)===429){
    return 'WB временно ограничил обновление цен. Следующая попытка '+priceRetryLabel(error?.retryAt)+'.';
  }
  if(((priceUi.market==='WB'||priceUi.market==='WB2'||priceUi.market==='WB3'))&&/403|доступ|forbidden/i.test(text)){
    return 'Токен '+marketLabel(priceUi.market)+' не имеет доступа к категории «Цены и скидки» WB. Добавьте это право у API-ключа и обновите.';
  }
  return text;
}
function priceSetSummary(value='—'){
  for(const id of Object.values(PRICE_SUMMARY_BUTTONS).map(rule=>rule.countId)){
    const el=document.getElementById(id);if(el)el.textContent=value;
  }
}
function priceRenderError(message){
  priceSetSummary('—');
  const list=document.getElementById('priceList');if(!list)return;
  list.innerHTML='<div class="empty">'+pEsc(message)+'</div><button type="button" class="btn full" onclick="priceRefresh()">Повторить</button>';
}
if(typeof customElements!=='undefined'&&!customElements.get('wb-price-ad'))customElements.define('wb-price-ad',class extends HTMLElement{
 connectedCallback(){
   if(this.started)return;
   this.started=true;
   this.style.cssText='display:block;border-block:1px solid #e6e8eb;padding:12px 0;margin:10px 0';
   this.url=MILLIONER_API+'/api/promotion/price-rule/'+this.dataset.market+'/'+this.dataset.nm;
   this.load();
 }
 async load(body){
   this.innerHTML='<div role="status" style="padding:12px;background:#eef5ff;border-radius:10px;color:#19477d">'+(body?(body.enabled?(body.campaignId?'Привязываем кампанию…':this.previousId?'Сохраняем диапазон…':'Создаём кампанию в WB…'):'Отключаем рекламу…'):'Реклама · загрузка…')+'</div>';
   try{
     const res=await fetch(this.url,body?{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)}:{cache:'no-store'});
     const r=await res.json();
     if(!res.ok||!r.ok)throw Error(r.error||'Не удалось загрузить настройки рекламы');
     if(body&&this.dataset?.market&&updatePriceRangeSnapshot(this.dataset.market,this.dataset.nm,r))return;
     this.innerHTML=`<label class="price-protection-toggle"><input type="checkbox" ${r.enabled?'checked':''}> Реклама по цене</label>

       <div class="rule-fields" ${r.enabled?'':'hidden'}>
       <div class="price-inline-fields" style="margin:4px 0">
       <div class="field"><label for="adFrom">Скидка от, %</label><input id="adFrom" inputmode="decimal" type="number" min="0" max="99" step="0.01" value="${r.discountMin??''}"></div>
       <div class="field"><label for="adTo">До, %</label><input id="adTo" inputmode="decimal" type="number" min="0" max="99" step="0.01" value="${r.discountMax??''}"></div>
       </div>${r.legacyRange?'<div class="muted">До сохранения: диапазон ₽</div>':''}</div>
       <div class="muted" role="status" style="margin-top:5px"></div>
       <button type="button" class="btn dark" style="margin-top:8px" ${r.enabled?'':'hidden'}></button>`;
     const [toggle,lo,hi]=this.querySelectorAll('input'),button=this.querySelector('button'),msg=this.querySelector('[role=status]');
















     let picker;
     if((!r.id||r.canReplace)&&r.available?.length){
       picker=document.createElement('select');
       picker.style.cssText='width:100%;margin:8px 0;padding:10px;border:1px solid #ddd;border-radius:10px;background:white';
       picker.setAttribute('aria-label','Кампания WB для этого товара');
       picker.add(new Option(r.id?'Текущая № '+r.id+' · сменить':'Выберите кампанию',''));
       for(const c of r.available)picker.add(new Option(c.name+' · № '+c.id+(c.active?' · активна':''),String(c.id)));
       if(!r.id)picker.add(new Option('Создать ещё одну','new'));
       this.querySelector('.rule-fields').append(picker);
     }
     const hint=r.listUnavailable?'Список рекламы WB пока недоступен':
       r.id&&!r.canReplace&&r.available?.length?'Замена после паузы WB.':
       r.unavailable?.length?'Недоступны для привязки: '+r.unavailable.join(', '):'';
     if(hint){
       const note=document.createElement('div');
       note.className='muted';note.textContent=hint;
       this.querySelector('.rule-fields').append(note);
     }
     const swap=document.createElement('button');
     swap.type='button';swap.className='btn';swap.textContent='Поменять местами';
     swap.style.cssText='display:none;margin:6px 0;color:#9b251f;border-color:#e5a09b';
     msg.after(swap);
     const notice=(text,kind='ok')=>{
       msg.setAttribute('role',kind==='error'?'alert':'status');
       msg.style.cssText='margin:4px 0;padding:5px 8px;border-radius:8px;font-size:12px;font-weight:600;line-height:1.35;overflow-wrap:anywhere;white-space:pre-line;'+
         ({ok:'background:#e7f7ef;color:#08613e',error:'background:#fff0ef;color:#a5221b',wait:'background:#fff4d9;color:#784500'}[kind]);
       msg.textContent=text;msg.hidden=!text;
     };
     const result=()=>{
       const info=[r.note==='Ожидаем настройки новой кампании'?'Ждём настройки':r.note,r.funding,r.bid?'CPM '+r.bid:null].filter(Boolean).join(' · ');
       const id=r.id?'№ '+r.id:'';
       if(r.creating)return notice('Создание не подтверждено. Проверьте список WB перед повтором.','error');
       if(!r.id&&!r.enabled&&r.note&&!r.blocked&&r.manual)return notice('Не создана. '+r.note,'error');
       if(r.blocked)return notice('Кампания не создана. '+r.note+' '+(picker?'Можно подключить готовую кампанию для этого товара.':'В последней сводке WB нет подходящей кампании на паузе или готовой к запуску.'),'error');
       if(!r.enabled&&!r.running)return notice(body?'✓ Реклама по цене отключена':id?('Кампания '+id+' · правило выключено'):'');
       if(!r.id)return notice('Создание кампании не подтверждено\n'+info,'wait');
       const title=body?(body.enabled?(body.campaignId?'✓ Кампания привязана':this.previousId?'✓ Диапазон сохранён':'✓ Кампания создана'):'Отключение'):'Кампания';
       const active=r.enabled&&r.running&&r.note==='Запущена';
       notice(title+' '+id+' · '+(active?'активна':r.running?'пауза не подтверждена':'не запущена')+
         (active?(' · '+[r.bid,r.funding].filter(Boolean).join(' · ')):info?' · '+info:''),active?'ok':'wait');
     };
     const clear=()=>{
       swap.style.display='none';
       for(const input of [lo,hi]){input.removeAttribute('aria-invalid');input.style.removeProperty('border-color')}
     };
     const validate=()=>{
       clear();
       const min=Number(lo.value),max=Number(hi.value);
       const invalid=[lo,hi].filter(el=>!String(el.value).trim()||!Number.isFinite(Number(el.value))||Number(el.value)<0||!el.validity.valid||Number(el.value)>99||Math.abs(Number(el.value)*100-Math.round(Number(el.value)*100))>1e-5);
       const reversed=!invalid.length&&min>max;
       if(!invalid.length&&!reversed)return true;
       for(const el of reversed?[lo,hi]:invalid){el.setAttribute('aria-invalid','true');el.style.borderColor='#c32b28'}
       const message=reversed?'«От» '+min+'% больше «До» '+max+'%. Поменяйте местами.':'Укажите обе скидки от 0 до 99% (до двух знаков после запятой).';
       notice((r.id?'Изменения не сохранены. ':'Кампания не создана. ')+message,'error');
       if(reversed)swap.style.display='block';
       return false;
     };
     const refresh=()=>{
       clear();result();button.style.display="";
       this.querySelector('.rule-fields').hidden=!toggle.checked;
       button.hidden=!toggle.checked&&!r.enabled;
       if(toggle.checked&&!r.id&&r.listUnavailable){button.hidden=true;return}
       if(toggle.checked&&!r.id&&picker&&!picker.value){button.hidden=true;return notice('Есть реклама. Выберите кампанию.','wait')}
       if(toggle.checked&&Number(picker?.value)>0){
         button.textContent=r.id?'Заменить привязку':'Привязать и включить по цене';
         notice('Вне диапазона — пауза. При автозапуске ставка изменится на минимум WB. Если цена в диапазоне, реклама сможет запуститься с текущим бюджетом.','wait');
         return;
       }
       if(!r.id){
         button.hidden=!toggle.checked||r.creating||r.enabled;
         button.style.display=button.hidden?'none':'';
         button.textContent='Создать без пополнения';
         return;
       }
       button.textContent=toggle.checked?(r.id?'Сохранить диапазон':'Создать кампанию'):'Отключить и поставить на паузу';
     };
     if(picker)picker.onchange=refresh;
     toggle.onchange=refresh;refresh();
     lo.oninput=hi.oninput=()=>{
       if(lo.value===''||hi.value===''){clear();notice('Укажите обе скидки','wait');return}
       if(validate()&&(!r.blocked||picker?.value))notice('Диапазон изменён. Для подтверждения нажмите «'+button.textContent+'».','wait');
     };
     swap.onclick=()=>{[lo.value,hi.value]=[hi.value,lo.value];lo.oninput()};
     button.onclick=()=>{
       if(toggle.checked&&!validate()){msg.scrollIntoView({block:'nearest'});return}
       const chosen=Number(picker?.value)||0;
       if(toggle.checked&&!r.id&&picker&&!picker.value)return;
       if(toggle.checked&&r.id&&chosen&&!confirm('Заменить № '+r.id+' на № '+chosen+'? Старая кампания останется в WB. Новая будет управляться по цене.'))return;
       if(toggle.checked&&!r.id&&!chosen&&r.duplicate&&!confirm('У товара уже есть реклама № '+r.duplicate+'. Создать ещё одну кампанию?'))return;
       button.disabled=true;
       this.previousId=r.id;
       this.load({enabled:toggle.checked,discountMin:Number(lo.value),discountMax:Number(hi.value),...(toggle.checked&&chosen?{campaignId:chosen,...(r.id?{replaceId:Number(r.id),version:r.version}:{})}:!r.id&&toggle.checked?{manualCpm:true,version:r.version,...(r.duplicate?{confirmDuplicate:r.duplicate}:{})}:{})});
     };
   }catch(e){
     this.innerHTML='<span role="alert" style="color:#a5221b;font-weight:600"></span> <button type="button" class="btn">Обновить статус</button>';
     this.querySelector('span').textContent=(body?'Результат не подтверждён. ':'Реклама · ')+e.message;
     this.querySelector('button').onclick=()=>this.load();
   }
 }
});

function priceInlineEditor(row,index){
  if(!priceExpanded||priceExpanded.market!==priceUi.market||priceExpanded.index!==Number(index))return '';
  if(row.market==='Kaspi'){
    return '<div class="price-inline-editor" onclick="event.stopPropagation()">'+
      '<div class="price-inline-fields one"><div class="field"><label>Цена, ₸</label><input id="priceEditCurrent" type="number" min="1" step="1" inputmode="decimal" value="'+pEsc(pNum(row.price)||'')+'"></div></div>'+
      '<div class="price-inline-actions"><button type="button" class="btn dark" onclick="submitPriceEdit('+Number(index)+')">Сохранить</button><button type="button" class="btn price-hide-action" onclick="hidePriceRow('+Number(index)+')">Скрыть</button></div>'+
      '</div>';
  }
  if((row.market==='WB'||row.market==='WB2'||row.market==='WB3')){
    const priceDisabled=row.canEditPrice===false;
    const ordinary=pNum(row.nightBasePrice)||pNum(row.confirmedPrice)||pNum(row.price);
    const final=ordinary*(1-pNum(row.discount)/100),view=priceProfitView(row,final);
    return '<div class="price-inline-editor" onclick="event.stopPropagation()">'+
      '<div class="price-edit-four">'+
        '<div class="field"><label for="priceEditCurrent">Цена, ₽</label><input id="priceEditCurrent" type="number" min="1" step="1" inputmode="decimal" value="'+pEsc(ordinary||'')+'" '+(priceDisabled?'disabled':'')+' oninput="priceInlinePreview()"></div>'+
        '<div class="field"><label for="priceEditDiscount">Скидка, %</label><input id="priceEditDiscount" type="number" min="0" max="99" step="1" inputmode="numeric" value="'+pEsc(Math.round(pNum(row.discount)))+'" oninput="priceInlinePreview()"></div>'+
        '<div class="price-edit-readout"><span>Со скидкой</span><b id="priceInlineTotal">'+pMoney(final,row.currency)+'</b></div>'+
        '<button type="button" class="price-edit-readout price-profit-toggle" id="priceInlineProfitToggle" aria-expanded="false" aria-controls="priceInlineProfitReport" onclick="priceToggleInlineProfit()"><span>Прибыль ≈</span><b id="priceInlineProfit" class="'+priceInlineProfitClass(view)+'">'+priceInlineProfitValue(view)+'</b></button>'+
      '</div><div id="priceInlineProfitReport" class="price-mini-profit" hidden>'+priceInlineProfitReport(view)+'</div>'+
      (priceDisabled?'<div class="price-inline-warning">Разные цены по размерам · меняется только скидка</div>':'')+
      '<wb-price-ad data-sku="'+pEsc(row.sku||'')+'" data-market="'+pEsc(row.market)+'" data-nm="'+Number(row.remoteId)+'"></wb-price-ad>'+
      pricePromoStopEditor(row,index)+

      '<div class="price-inline-actions wb"><button type="button" class="btn dark" onclick="submitPriceEdit('+Number(index)+')">Сохранить</button><button type="button" class="btn price-hide-action" onclick="hidePriceRow('+Number(index)+')">Скрыть</button></div>'+
      '</div>';
  }
  if(row.market==='Ozon'){
    if(row.ozonProtection?.enabled&&window.ozonProtectionEditor)return '<div class="price-inline-editor" onclick="event.stopPropagation()">'+window.ozonProtectionEditor(row,index)+'<button type="button" class="btn price-hide-action" onclick="hidePriceRow('+Number(index)+')">Скрыть</button></div>';
    return '<div class="price-inline-editor" onclick="event.stopPropagation()">'+
      (window.ozonProtectionEditor?.(row,index)||'')+
      '<div class="price-inline-fields"><div class="field"><label>Цена, '+pEsc(row.currency||'RUB')+'</label><input id="priceEditCurrent" type="number" min="1" step="1" inputmode="decimal" value="'+pEsc(pNum(row.price)||'')+'"></div>'+
      '<div class="field"><label>До скидки</label><input id="priceEditOld" type="number" min="0" step="1" inputmode="decimal" value="'+pEsc(pNum(row.oldPrice)||'')+'"></div></div>'+
      '<div class="price-inline-actions"><button type="button" class="btn dark" onclick="submitPriceEdit('+Number(index)+')">Сохранить</button><button type="button" class="btn price-hide-action" onclick="hidePriceRow('+Number(index)+')">Скрыть</button></div>'+
      '</div>';
  }
  return '';
}
function priceCard(row,index){
  if(row?.error){
    return '<div class="item price-item price-item-error"><div class="name">'+pEsc(row.account||'Ozon')+'</div><div class="muted price-error">'+pEsc(row.error)+'</div></div>';
  }
  const discount=priceDiscountValue(row),linked=row.linked!==false,wb=priceIsWbMarket(row.market);
  const expanded=Boolean(priceExpanded&&priceExpanded.market===priceUi.market&&priceExpanded.index===Number(index));
  const account=!wb&&row.account&&row.account!==marketLabel(row.market)?row.account+' · ':'';
  let lines='',club='',stocks='';
  if(wb){
    lines='<span>Цена сейчас: <b>'+pRange(row.confirmedPrice??row.price,row.confirmedPriceMax??row.priceMax,row.currency)+'</b></span>'+
      '<span>Скидка: <b>'+pNum(row.confirmedDiscount??row.discount)+'%'+'</b></span>'+
      '<span>После скидки: <b>'+pRange(pNum(row.confirmedPrice??row.price)*(1-pNum(row.confirmedDiscount??row.discount)/100),pNum(row.confirmedPriceMax??row.priceMax)*(1-pNum(row.confirmedDiscount??row.discount)/100),row.currency)+'</b></span>';
    club=pNum(row.clubFinalPrice)>0&&Math.round(row.clubFinalPrice*100)!==Math.round(pNum(row.confirmedPrice??row.price)*(100-pNum(row.confirmedDiscount??row.discount)))?'<span>WB Клуб: <b>'+pMoney(row.clubFinalPrice,row.currency)+'</b></span>':'';
    if(expanded){
      const own=priceQuantityValue(row),remote=row.wbStockKnown===true&&row.wbAvailable!=null&&row.wbAvailable!==''?Number(row.wbAvailable):NaN;
      stocks='<span class="price-stock-line">Мой склад: <b>'+(Number.isFinite(own)?own:'нет данных')+'</b></span>'+
        (Number.isFinite(remote)&&remote>=0?'<span class="price-stock-line">WB: <b>'+remote+'</b></span>':'');
    }
  }else if(row.market==='Ozon'){
    lines='<span>Цена: <b>'+pMoney(row.price,row.currency)+'</b></span>'+
      '<span>Скидка: <b>'+(discount?discount+'%':'0%')+'</b></span>'+
      '<span>Со скидкой: <b>'+pMoney(row.finalPrice||row.price,row.currency)+'</b></span>'+
      (pNum(row.oldPrice)>0?'<span>Старая цена: <b>'+pMoney(row.oldPrice,row.currency)+'</b></span>':'');
  }else{
    lines='<span>Цена: <b>'+pMoney(row.price,row.currency)+'</b></span>'+
      '<span>Скидка: <b>—</b></span>';
  }
  const sync=row.syncState==='pending'
    ?'<div class="price-sync-state pending">Ожидает отправки в WB: '+pMoney(row.price,row.currency)+' · '+pNum(row.discount)+'% · итог '+pMoney(row.finalPrice,row.currency)+'</div>'
    :row.syncState==='sent'
      ?'<div class="price-sync-state sent">Отправлено в WB · ждём проверки</div>'
      :'';
  const promo=row.promoEnabled&&(row.market==='WB'||row.market==='WB2'||row.market==='WB3')
    ?'<span class="price-promo-badge '+(row.promoEnabled&&row.promoStatus==='participating'?'active':row.promoEnabled?'waiting':'off')+'"> · '+(
      row.promoEnabled&&row.promoStatus==='participating'?'В акции':
      row.promoEnabled&&row.promoStatus==='auto_only'?'Автоакции вручную':
      'Подбирает условия акции')+'</span>'
    :'';
  const night=row.nightPricePhase==='restoring'?'<span class="muted"> · Возвращаем обычную цену</span>':'';
  const wc=row.weekCheck;
  const weekLabel=row.weekGuard?'<span class="price-lock-badge"> · Запас '+(wc?(wc.stock===0?'0 шт.':wc.orders?(wc.stock*wc.days/wc.orders).toLocaleString('ru-RU',{maximumFractionDigits:1})+' дн.':'нет заказов'):'7 дн. · ждём')+'</span>':'';
  const discountBlock=weekLabel+(row.promoBlocked?'<span class="price-lock-badge"> · Без акций</span>':'');
  const stopPercent=priceStopPercentValue(row);
  const promoStopBadge=row.promoStop?.restoring?'<span class="price-lock-badge"> · Стоп: возврат</span>':row.promoStop?.enabled?'<span class="price-lock-badge"> · Стоп '+(stopPercent===null?'':stopPercent.toLocaleString('ru-RU')+'%')+'</span>':'';
  const protection=row.priceProtected?'<span class="price-lock-badge"> · 🔒 '+pEsc(row.protectionReason||'Защита цены')+'</span>':'';
  const group=priceGroupBadge(row);
  const article=String(row.sku||row.remoteId||'');
  const metaBadges=(linked?'':' · не привязан к товару склада')+promo+night+protection+discountBlock+promoStopBadge+(row.market==='Ozon'?(window.ozonProtectionBadge?.(row)||''):'');
  const wbMeta=wb?'<div class="price-card-meta">'+group+(article?'<span class="price-card-article" title="'+pEsc('Арт. '+article)+'">Арт. '+pEsc(article)+'</span>':'')+'</div>'+
    (metaBadges?'<div class="muted price-card-status">'+metaBadges.replace(/^ · /,'').replace(/^(<span[^>]*>) · /,'$1')+'</div>':''):'';
  const selected=priceCanSelect(row.market)&&priceSelection(row.market).has(priceSelectionId(row));
  const selectBox=priceCanSelect(row.market)?'<label class="price-row-select" onclick="event.stopPropagation()"><input type="checkbox" '+(selected?'checked':'')+' onchange="priceSelectRow('+Number(index)+',this.checked)" aria-label="Выбрать товар"></label>':'';
  return '<div class="item price-item '+(!linked?'unlinked':'')+(expanded?' expanded':'')+(selected?' selected':'')+'" data-price-row="'+index+'">'+selectBox+
    '<button type="button" class="price-card-toggle" onclick="openPriceEditor('+index+')" aria-expanded="'+(expanded?'true':'false')+'">'+
      '<div class="price-item-head"><div class="grow"><div class="name">'+pEsc(row.name||row.sku||'Товар')+'</div>'+
      (wb?wbMeta:'<div class="muted">'+pEsc(account)+pEsc(row.sku&&row.sku!==row.name?('Арт. '+row.sku):row.remoteId||'')+metaBadges+'</div>')+sync+'</div><span class="price-chevron">'+(expanded?'⌄':'›')+'</span></div>'+
      '<div class="price-values">'+(expanded&&wb&&!row.nightBasePrice&&row.canEditPrice!==false&&!sync?'':lines)+club+stocks+'</div>'+
    '</button>'+(priceIsWbMarket(row.market)?'<div class="price-delivery-slot" data-delivery-index="'+index+'">'+priceDeliveryHtml(row)+'</div>':'')+priceInlineEditor(row,index)+'</div>';
}
function paintPrices(){
  priceDeliveryModels.clear();
  setPriceTabs();
  const rows=activeRows(),visibleRows=rows.filter(row=>!priceIsHidden(row)&&priceMatchesGroup(row)),q=priceUi.q.trim().toLocaleLowerCase('ru-RU');
  const base=priceBaseRows(),indexed=base.filter(({row})=>priceMatchesSummary(row)).sort(priceCompareRows);
  updatePriceSummary(base);
  if(priceSummaryFilter()!=='all')prunePriceSummarySelection();
  const list=document.getElementById('priceList');if(!list)return;
  updatePriceBulkTools(indexed);window.renderOzonProtectionTools?.(priceUi.market,indexed);
  if(!rows.length){
    const failure=priceErrors.get(priceUi.market),snapshot=activeSnapshot();
    if(failure){priceRenderError(failure.message);return;}
    if(snapshot?.serverSnapshot&&snapshot?.waiting){
      list.innerHTML='<div class="empty">Цены WB ещё не загружены сервером.<br><span class="muted">Склад получит их в ближайший разрешённый сеанс связи.</span></div>';return;
    }
    list.innerHTML='<div class="empty">Нет позиций для этого магазина</div>';return;
  }
  if(!indexed.length&&base.length&&priceSummaryFilter()!=='all'){
    const unknown=PRICE_SUMMARY_FILTERS[priceSummaryFilter()]?.range&&base.some(({row})=>!row.error&&typeof row.priceRangeEnabled!=='boolean');
    list.innerHTML='<div class="empty">'+(unknown?'Нет данных о диапазонах рекламы':'Нет товаров по выбранному фильтру')+'</div>';return;
  }
  if(!indexed.length&&priceIsWbMarket()&&priceUi.groupId){
    const members=rows.filter(row=>String(row.groupImtId||'')===priceUi.groupId);
    const allHidden=members.length&&members.every(row=>priceIsHidden(row));
    const message=!members.length?'Группа не найдена в текущем снимке WB.':allHidden?'Все товары этой группы скрыты.':'В этой группе нет товаров по текущему поиску.';
    list.innerHTML='<div class="empty">'+message+'</div><div class="price-inline-actions"><button type="button" class="btn" onclick="priceSetGroup(\'\')">Все группы</button>'+
      (q?'<button type="button" class="btn" onclick="priceSearch(\'\')">Очистить поиск</button>':'')+
      (allHidden?'<button type="button" class="btn" onclick="openHiddenPrices()">Показать скрытые</button>':'')+'</div>';return;
  }
  if(!visibleRows.length&&rows.length){
    if(priceIsWbMarket()&&(priceUi.groupId||priceUi.groupFilter!=='all')){
      list.innerHTML='<div class="empty">По выбранной группе или фильтру товаров нет.</div>';
    }else{
      list.innerHTML='<div class="empty">Все позиции этого магазина скрыты.<br><span class="muted">Вернуть их можно через «Скрытые».</span></div>';
    }
    return;
  }
  if(!indexed.length){updatePriceBulkTools(indexed);list.innerHTML='<div class="empty">Поиск ничего не нашёл</div>';return;}
  updatePriceBulkTools(indexed);
  list.innerHTML=indexed.map(({row,index})=>priceCard(row,index)).join('');
}

async function priceFetch(market,force=false){
  const epoch=priceEpochValue(market),key=market+':'+epoch;
  const running=priceFetchInFlight.get(key);if(running)return running;
  const task=(async()=>{
    const remoteForce=force&&market!=='WB'&&market!=='WB2';
    const url=MILLIONER_API+'/api/market-prices?market='+encodeURIComponent(market)+(remoteForce?'&force=1':'');
    const response=await fetch(url,{cache:'no-store'});
    const text=await response.text();
    let data=null;
    if(text){try{data=JSON.parse(text)}catch{const e=new Error('Сервер цен вернул некорректный ответ');e.status=502;throw e}}
    if(!response.ok||data?.ok===false){
      const error=new Error(data?.error||('HTTP '+response.status));
      error.status=response.status;error.retryAt=Number(data?.retryAt)||0;throw error;
    }
    if(!data||typeof data!=='object'){const e=new Error('Сервер цен вернул пустой ответ');e.status=502;throw e}
    return {data,epoch};
  })();
  priceFetchInFlight.set(key,task);
  try{return await task}finally{if(priceFetchInFlight.get(key)===task)priceFetchInFlight.delete(key)}
}

window.kaspiAdvertisingPrices={
  async load(){
    const cached=priceCache.get('Kaspi');
    if(priceSnapshotFresh(cached))return cached;
    const loaded=await priceFetch('Kaspi');
    if(loaded.epoch!==priceEpochValue('Kaspi'))throw new Error('Цена изменилась во время загрузки. Повторите.');
    priceCache.set('Kaspi',loaded.data);
    return loaded.data;
  },
  async save(productId,price){
    if(typeof requireWarehouseEditReady!=='function'||!requireWarehouseEditReady())throw new Error('Склад пока доступен только для просмотра.');
    if(!Number.isFinite(price)||price<=0)throw new Error('Укажите цену больше нуля.');
    const product=(state.products||[]).find(item=>String(item.id)===String(productId));
    if(!product||![product.kaspi,...(Array.isArray(product.kaspiAliases)?product.kaspiAliases:[])].some(sku=>String(sku||'').trim()))throw new Error('Товар не привязан к Kaspi.');
    const oldValue=product.kaspiPrice;
    const previous=Number(oldValue)>0?Number(oldValue):Number(priceCache.get('Kaspi')?.rows?.find(row=>String(row.productId)===String(productId))?.price)||null;
    product.kaspiPrice=price;
    if(save()===false){product.kaspiPrice=oldValue;throw new Error('Склад пока доступен только для просмотра.');}
    bumpPriceEpoch('Kaspi');
    priceCache.delete('Kaspi');
    if(typeof pushWarehouseToServer!=='function'||(await pushWarehouseToServer())!==true)throw new Error('Цена сохранена локально. Сервер ещё синхронизируется.');
    return {price,previous};
  },
};

window.renderPrices=async function(force=false){
  const view=document.getElementById('prices');if(!view||!view.classList.contains('active'))return;
  if(priceIsWbMarket())void loadPriceDelivery(priceUi.market,force);
  setPriceTabs();
  const market=priceUi.market,seq=++priceLoadSeq,existing=priceCache.get(market);
  if(existing&&!force&&priceSnapshotFresh(existing)){
    priceErrors.delete(market);paintPrices();
    if(existing.serverSnapshot)setPriceStatus(wbServerStatus(existing),existing.syncError?'warn':existing.waiting?'loading':'');
    else setPriceStatus('Обновлено '+new Date(existing.fetchedAt||Date.now()).toLocaleTimeString('ru-RU',{hour:'2-digit',minute:'2-digit'}),'ok');
    return;
  }
  const managedWb=(market==='WB'||market==='WB2'||market==='WB3');
  const cooldown=managedWb?0:Number(priceCooldowns.get(market)||0);
  if(cooldown>Date.now()){
    const message='WB временно ограничил обновление цен. Следующая попытка '+priceRetryLabel(cooldown)+'.';
    priceErrors.set(market,{message,retryAt:cooldown});
    if(existing){paintPrices();setPriceStatus(message+' Показаны последние данные.','warn')}
    else{setPriceStatus(message,'bad');priceRenderError(message)}
    return;
  }
  const list=document.getElementById('priceList');
  if(existing)paintPrices();
  else{priceSetSummary('—');if(list)list.innerHTML='<div class="empty">Загружаю цены…</div>'}
  setPriceStatus(existing?'Проверяю обновление…':'обновляю…','loading');
  try{
    const loaded=await priceFetch(market,force);
    if(seq!==priceLoadSeq||market!==priceUi.market||loaded.epoch!==priceEpochValue(market))return;
    const data=loaded.data;
    priceCache.set(market,data);
    priceErrors.delete(market);
    if(Number(data.retryAt)>Date.now())priceCooldowns.set(market,Number(data.retryAt));else priceCooldowns.delete(market);
    paintPrices();
    if(data.serverSnapshot){
      setPriceStatus(wbServerStatus(data),data.syncError?'warn':data.waiting?'loading':'');
    }else{
      const when=Number(data.fetchedAt||Date.now()),stamp=new Date(when).toLocaleTimeString('ru-RU',{hour:'2-digit',minute:'2-digit'});
      if(data.stale){
        const message='Не удалось обновить. Показаны данные на '+stamp+(Number(data.retryAt)>Date.now()?'. Следующая попытка '+priceRetryLabel(data.retryAt):'.');
        setPriceStatus(message,'warn');
      }else setPriceStatus('Обновлено '+stamp,'ok');
    }
  }catch(error){
    if(seq!==priceLoadSeq||market!==priceUi.market)return;
    if(Number(error?.retryAt)>Date.now())priceCooldowns.set(market,Number(error.retryAt));
    const message=priceErrorText(error);
    priceErrors.set(market,{message,retryAt:Number(error?.retryAt)||0});
    if(existing){paintPrices();setPriceStatus(message+' Показаны последние данные.','warn')}
    else{setPriceStatus(message,'bad');priceRenderError(message)}
  }
};

window.priceSetMarket=function(market){
  if(!PRICE_MARKETS.includes(market)||market===priceUi.market)return;
  priceSelection(priceUi.market).clear();
  priceSelection(market).clear();
  priceExpanded=null;const bulk=document.getElementById('priceBulkTools');if(bulk)bulk.open=false;priceUi.market=market;priceUi.summaryFilter='all';resetPriceSummaryModes();const summary=document.querySelector?.('.price-summary');if(summary)summary.scrollLeft=0;priceUi.groupFilter='all';priceUi.groupId='';rememberPriceUi();setPriceTabs();window.renderPrices(false);
};
window.priceSetGroup=function(value){
  priceUi.groupFilter=value==='__ungrouped__'?'ungrouped':'all';
  priceUi.groupId=value==='__ungrouped__'?'':String(value||'');rememberPriceUi();paintPrices();
};
window.priceSearch=function(value){
  priceUi.q=String(value||'');rememberPriceUi();paintPrices();
};
window.priceToggleSortMetric=function(){window.priceSetSortMetric(priceUi.sortMetric==='quantity'?'price':'quantity')};
window.priceSetSortMetric=function(metric){if(!['price','quantity'].includes(metric))return;priceUi.sortMetric=metric;rememberPriceUi();paintPrices()};
window.priceToggleSort=function(){
  priceUi.sort=priceUi.sort==='desc'?'asc':'desc';rememberPriceUi();setPriceTabs();paintPrices();
};
window.priceToggleBulkTools=function(){
  if(!priceCanSelect())return;
  const tools=document.getElementById('priceBulkTools');if(!tools)return;
  tools.open=!tools.open;document.getElementById('priceBulkToggle')?.setAttribute('aria-expanded',String(tools.open));
};
window.priceSelectRow=function(index,checked){
  const row=activeRows()[Number(index)];if(!row||row.error||!priceCanSelect(row.market))return;
  const set=priceSelection(row.market),id=priceSelectionId(row);if(!id)return;
  if(checked)set.add(id);else set.delete(id);
  paintPrices();
};
window.priceSelectAllVisible=function(checked){
  if(!priceCanSelect())return;
  const set=priceSelection();
  for(const {row} of priceVisibleRows()){
    const id=priceSelectionId(row);if(!id)continue;
    if(checked)set.add(id);else set.delete(id);
  }
  paintPrices();
};
// Tariff estimates are separate from historical profit averages and never write business data.
const priceDeliveryCache=new Map(),priceDeliveryLoads=new Map(),priceDeliveryModels=new Map();
function priceDeliverySetting(market=priceUi.market){return priceUi.deliverySettings?.[market]||{scheme:'fbs',warehouse:''};}
function priceDeliveryEstimate(row,data,setting,now=Date.now()){
  const unknown=reason=>({available:false,reason});
  if(!data)return unknown('Загружаю тарифы WB…');
  if(data.error)return unknown(data.error);
  if(!setting.warehouse)return unknown('Выберите склад в «Доставке WB»');
  const warehouse=data.warehouses?.find(w=>w.id===setting.warehouse),tariff=warehouse?.[setting.scheme==='fbw'?'fbw':'fbs'];
  if(!warehouse)return unknown('Выбранного склада нет в текущих тарифах');
  if(!(data.fetchedAt>0)||now-data.fetchedAt>26*3600000)return unknown(data.lastError||'Ожидается свежий тариф WB');
  if(!(data.cardsFetchedAt>0)||now-data.cardsFetchedAt>86400000)return unknown('Ожидаются свежие габариты WB');
  const d=data.cards?.find(c=>String(c.nmId)===String(row.remoteId))?.dimensions;
  if(!d||![d.length,d.width,d.height].every(n=>Number.isFinite(Number(n))&&Number(n)>0))return unknown('В карточке WB не заполнены габариты');
  const sides=[Number(d.length),Number(d.width),Number(d.height)],weight=Number(d.weightBrutto)||null;
  if(Math.max(...sides)>120||sides.reduce((a,b)=>a+b,0)>200||weight>=25)return unknown('Крупный или тяжёлый товар: нужен отдельный расчёт');
  if(!(tariff?.base>0)||tariff.liter===null||!(tariff.liter>=0))return unknown('Для этой схемы у склада нет тарифа');
  const volume=sides.reduce((a,b)=>a*b,1)/1000;let rub,formula;
  if(volume<=1){
    // WB published 13.10.2026. Fail closed if the live first/additional litre rates
    // no longer match that schedule; do not extrapolate a new small-parcel tariff.
    const c=Number(tariff.coefficient)/100;
    if(!(c>0)||Math.abs(tariff.base-46*c)>.11||Math.abs(tariff.liter-14*c)>.11||now>Date.parse('2026-11-13T00:00:00+05:00'))return unknown('Тариф до 1 л требует проверки по шкале WB');
    const base=volume<=.2?23:volume<=.4?26:volume<=.6?29:volume<=.8?30:32;
    rub=base*c;formula=base+' ₽ × '+tariff.coefficient+'% · шкала до 1 л';
  }else{
    rub=tariff.base+(volume-1)*tariff.liter;
    formula=tariff.base+' ₽ + '+(volume-1).toLocaleString('ru-RU',{maximumFractionDigits:4})+' л × '+tariff.liter+' ₽';
  }
  const confirmedPrice=Number(row.confirmedPrice??row.price),discount=Number(row.confirmedDiscount??row.discount),currency=String(row.currency||'').toUpperCase();
  const price=confirmedPrice*(1-discount/100),range=Number(row.confirmedPriceMax??row.priceMax??confirmedPrice)>confirmedPrice+.001;
  const fx=data.fx?.rate>0&&now-Number(data.fx.observedAt||data.fx.at||0)<=7*86400000?data.fx:null;
  const kzt=fx?rub*fx.rate:null,priceRub=currency==='RUB'?price:currency==='KZT'&&fx?price/fx.rate:null;
  return {available:true,rub,kzt,share:priceRub>0&&!range?rub/priceRub*100:null,volume,sides,weight,formula,warehouse,scheme:setting.scheme==='fbw'?'FBW':'FBS',fx,stale:now-data.fetchedAt>2*3600000};
}
function priceDeliveryModel(row){
  if(!priceDeliveryModels.has(row))priceDeliveryModels.set(row,priceDeliveryEstimate(row,priceDeliveryCache.get(row.market)?.data,priceDeliverySetting(row.market)));
  return priceDeliveryModels.get(row);
}
function priceDeliveryHtml(row){
  if(!priceDeliverySetting(row.market).warehouse)return '';
  const m=priceDeliveryModel(row);
  if(!m.available)return '<div class="price-delivery-unknown">Доставка WB · '+pEsc(m.reason)+'</div>';
  const share=m.share===null?'доля цены —':m.share.toLocaleString('ru-RU',{maximumFractionDigits:1})+'% цены';
  const tone=m.share>=30?'high':m.share>=15?'medium':'low',data=priceDeliveryCache.get(row.market)?.data;
  return '<details class="price-delivery '+tone+'"><summary><span>Доставка WB ≈ <b>'+pMoney(m.rub,'RUB')+'</b>'+(m.kzt!==null?' · '+pMoney(m.kzt,'KZT'):'')+'</span><span class="price-delivery-share">'+share+'</span></summary><div class="price-delivery-details">'+
    pEsc(m.sides.join(' × '))+' см · '+m.volume.toLocaleString('ru-RU',{maximumFractionDigits:4})+' л · '+(m.weight?m.weight+' кг':'вес не указан; расчёт для МГТ')+'<br>'+pEsc(m.warehouse.name)+' · '+m.scheme+' · коробы<br>'+pEsc(m.formula)+'<br>Коэффициент склада уже учтён. Тариф на '+pEsc(data.date)+(m.stale?' · обновление задерживается':'')+'<br>'+
    (m.fx?'Курс ≈ '+Number(m.fx.rate).toLocaleString('ru-RU',{maximumFractionDigits:4})+' ₸/₽ · '+pEsc(m.fx.day)+'<br>':'Нет свежего курса WB для перевода в ₸<br>')+
    'Одна прямая доставка. Без возвратов, хранения, приёмки и дополнительных услуг. Для FBW — текущий тариф, без фиксации старой поставки.'+
    '</div></details>';
}
async function loadPriceDelivery(market,force=false){
  if(priceDeliveryLoads.has(market))return priceDeliveryLoads.get(market);
  const hit=priceDeliveryCache.get(market);if(!force&&hit&&Date.now()-hit.at<120000)return;
  const task=(async()=>{
    let data;
    try{const response=await fetch(MILLIONER_API+'/api/market-prices/delivery-tariffs?market='+encodeURIComponent(market),{cache:'no-store'});data=await response.json();if(!response.ok||data.ok===false)throw new Error('Не удалось прочитать тарифы WB');}
    catch{data={error:'Не удалось загрузить тарифы. Нажмите ↻ для повтора.'};}
    priceDeliveryCache.set(market,{at:Date.now(),data});
    if(market===priceUi.market){
      if(priceExpanded){priceDeliveryModels.clear();document.querySelectorAll('[data-delivery-index]').forEach(el=>{const row=activeRows()[Number(el.dataset.deliveryIndex)];if(row)el.innerHTML=priceDeliveryHtml(row);});}
      else paintPrices();
    }
  })();priceDeliveryLoads.set(market,task);try{await task}finally{priceDeliveryLoads.delete(market)}
}

const priceProfitCache=new Map(),priceProfitLoads=new Map();
function priceProfitAmount(value,signed=false){return (signed&&value>0?'+':'')+Number(value).toLocaleString('ru-RU',{maximumFractionDigits:0})+' ₸';}
function priceProfitView(row,finalPrice){
  const hit=priceProfitCache.get(row.market),model=hit?.data?.models?.find(item=>String(item.nmId)===String(row.remoteId));
  const knownCost=model?.unitCostKzt!==null&&model?.unitCostKzt!==undefined&&Number.isFinite(Number(model.unitCostKzt))&&Number(model.unitCostKzt)>0,rateForCost=Number(model?.fx?.rate),cost=knownCost?priceProfitAmount(Number(model.unitCostKzt))+'/шт.':'—',costRub=knownCost&&rateForCost>0&&Number.isFinite(rateForCost)?' · ≈ '+(Number(model.unitCostKzt)/rateForCost).toLocaleString('ru-RU',{maximumFractionDigits:2})+' ₽/шт.':'';
  const reason=!Number.isFinite(finalPrice)||!(finalPrice>0)?'Введите цену и скидку':String(row.currency||'RUB').toUpperCase()!=='RUB'?'Цена указана не в рублях':hit?.error?'Не удалось загрузить расчёт':!hit?'Загрузка расчёта…':!model?'Нет данных по товару':!model.available?(model.reason||'Нет данных для расчёта'):'';
  const retry=hit?.error?' <button type="button" style="border:0;background:none;text-decoration:underline;color:inherit" onclick="retryPriceProfit(\''+pEsc(row.market)+'\')">Повторить</button>':'';
  if(reason)return {cost,costRub,reason,retry,profit:null};
  const rate=Number(model.fx.rate),revenue=finalPrice*rate,fees=revenue*model.feesRate,delivery=Number(model.logisticsPerUnit)*(model.expenseCurrency==='RUB'?rate:1),profit=revenue-fees-delivery-model.unitCostKzt;
  return {cost,costRub,reason:'',retry:'',profit,revenues:priceProfitAmount(revenue),
    fees:(model.feesRate*100).toLocaleString('ru-RU',{maximumFractionDigits:2})+'% · '+priceProfitAmount(fees),
    delivery:priceProfitAmount(delivery),rate:'1 ₽ ≈ '+rate.toLocaleString('ru-RU',{maximumFractionDigits:4})+' ₸ · WB, '+pEsc(model.fx.day),sample:model.sampleUnits+' шт. · последние '+model.days+' дн.'};
}
function priceProfitHtml(row,finalPrice){
  const view=priceProfitView(row,finalPrice),costHtml='<div class="price-unit-cost" style="margin-top:7px;font-size:13px">Себестоимость: <b>'+view.cost+'</b>'+view.costRub+'</div>';
  if(view.reason)return costHtml+'<div class="muted" style="margin-top:6px;font-size:13px">Прибыль: — · '+pEsc(view.reason)+view.retry+'</div>';
  return costHtml+'<div style="margin-top:7px;font-weight:700;color:'+(view.profit<0?'#b52b2b':'#21865c')+'">Прибыль ≈ '+priceProfitAmount(view.profit,true)+'/шт.</div>'+
    '<details style="margin-top:3px;font-size:12px;color:#777"><summary style="cursor:pointer">Расчёт · без рекламы и налогов</summary><div style="padding-top:5px;line-height:1.6">Комиссия и эквайринг '+view.fees+'<br>Одна доставка · '+view.delivery+'<br>'+view.rate+'<br>'+view.sample+'</div></details>';
}
function priceInlineProfitValue(view){return view.reason?'—':priceProfitAmount(view.profit,true)}
function priceInlineProfitClass(view){return view.reason?'muted':view.profit<0?'negative':'positive'}
function priceInlineProfitReport(view){
  const cost='<div>Себестоимость <b>'+view.cost+'</b>'+view.costRub+'</div>';
  return '<div class="price-mini-profit-title">На 1 шт. · без рекламы и налогов</div>'+cost+
    (view.reason?'<div>'+pEsc(view.reason)+view.retry+'</div>':'<div>Выручка <b>'+view.revenues+'</b></div><div>Комиссия и эквайринг <b>'+view.fees+'</b></div><div>Доставка <b>'+view.delivery+'</b></div><div class="price-mini-profit-foot">'+view.rate+' · '+view.sample+'</div>');
}
async function loadPriceProfit(market,force=false){
  if(!['WB','WB2','WB3'].includes(market))return;
  const old=priceProfitCache.get(market);if(!force&&old&&!old.error&&Date.now()-old.at<5*60000)return;
  if(priceProfitLoads.has(market))return priceProfitLoads.get(market);
  const task=(async()=>{
    try{const response=await fetch(MILLIONER_API+'/api/market-prices/profit-estimates?market='+encodeURIComponent(market),{cache:'no-store'}),data=await response.json();if(!response.ok||data.ok===false)throw Error('Расчёт недоступен');priceProfitCache.set(market,{at:Date.now(),data});}
    catch(error){priceProfitCache.set(market,{at:Date.now(),error:true})}
    if(priceUi.market===market){if(priceWorkbench?.market===market&&document.getElementById('priceWorkbenchPreview'))window.priceWorkbenchPreview();if(priceExpanded?.market===market)window.priceInlinePreview();}
  })();priceProfitLoads.set(market,task);try{return await task}finally{priceProfitLoads.delete(market)}
}
window.retryPriceProfit=market=>loadPriceProfit(market,true);
window.priceToggleInlineProfit=function(){
  const report=document.getElementById('priceInlineProfitReport'),button=document.getElementById('priceInlineProfitToggle');
  if(!report||!button)return;
  report.hidden=!report.hidden;button.setAttribute('aria-expanded',String(!report.hidden));
};
window.priceInlinePreview=function(){
  const priceInput=document.getElementById('priceEditCurrent'),discountInput=document.getElementById('priceEditDiscount');
  const price=priceInput?.value===''?NaN:Number(priceInput?.value),discount=discountInput?.value===''?NaN:Number(discountInput?.value);
  const final=Number.isFinite(price)&&price>0&&Number.isFinite(discount)&&discount>=0&&discount<=99?price*(1-discount/100):NaN,total=document.getElementById('priceInlineTotal');
  if(total)total.textContent=pMoney(final,'RUB');
  const row=activeRows()[priceExpanded?.index],box=document.getElementById('priceInlineProfit'),report=document.getElementById('priceInlineProfitReport');
  if(box&&row){const view=priceProfitView(row,final);box.textContent=priceInlineProfitValue(view);box.className=priceInlineProfitClass(view);if(report)report.innerHTML=priceInlineProfitReport(view);}
};
window.priceClearSelection=function(){priceSelection().clear();paintPrices();};

let priceWorkbench=null,nightWorkbench=null,priceWorkbenchBusy=false;
window.openPriceWorkbench=function(action='price',index=null){
  if(priceUi.market==='Kaspi'&&action==='price')return openKaspiPriceWorkbench(index);
  if(!priceIsWbMarket())return;
  const rows=index===null?selectedPriceRows():[activeRows()[Number(index)]].filter(Boolean);
  if(!rows.length)return;
  priceWorkbench={market:priceUi.market,action,rows:rows.map(row=>({...row})),ids:rows.map(row=>String(row.remoteId))};
  const title=action==='enter'?'Войти в акцию':action==='exit'?'Выйти из акции':'Обычная цена / скидка';
  showSheet('<h3>'+title+' · '+rows.length+'</h3>'+
    (action==='price'?'<div class="field"><label>Цена до скидки, ₽ · пусто = оставить свою</label><input id="priceWorkbenchPrice" type="number" min="1" step="1" oninput="priceWorkbenchPreview()"></div>':'')+
    '<div class="field"><label>Скидка, % · '+(action==='price'?'пусто = оставить свою':action==='exit'?'0 = убрать скидку':'пусто = подобрать для каждого товара')+'</label><input id="priceWorkbenchDiscount" type="number" min="0" max="99" step="1" value="'+(action==='exit'?'0':'')+'" '+(action==='exit'?'readonly ':'')+'oninput="priceWorkbenchPreview()"></div>'+
    (action==='exit'?'<div class="muted">Скидка 0% · постоянный блок включится для выбранных товаров.</div>':action==='enter'?'<div class="muted">Блок скидок будет снят. При пустом поле сервер найдёт условия акции для каждого товара.</div>':'')+
    '<div id="priceWorkbenchPreview" class="price-workbench-preview"></div><button id="priceWorkbenchApply" type="button" class="btn dark full" onclick="submitPriceWorkbench()">Применить к выбранным</button>');
  window.priceWorkbenchPreview();loadPriceProfit(priceWorkbench.market);
};
function workbenchChanges(){
  const ctx=priceWorkbench;if(!ctx)return [];
  const rawPrice=document.getElementById('priceWorkbenchPrice')?.value||'',rawDiscount=document.getElementById('priceWorkbenchDiscount')?.value||'';
  if(ctx.market==='Kaspi')return ctx.rows.map(row=>{
    const price=Number(rawPrice),product=(state.products||[]).find(item=>String(item.id)===String(row.productId));
    const error=!Number.isSafeInteger(price)||price<=0?'Введите целую цену больше 0':!product?'Товар не привязан к складу':'';
    return {row,price,error};
  });
  return ctx.rows.map(row=>{
    const price=rawPrice===''?pNum(row.syncSource==='manual'?row.price:(row.confirmedPrice??row.price)):Number(rawPrice);
    const plan=pNum(row.promoPlanPrice);
    const automaticEntry=ctx.action==='enter'&&rawDiscount==='';
    let discount=rawDiscount===''?null:Number(rawDiscount),error='';
    if(discount===null&&ctx.action==='price')discount=pNum(row.syncSource==='manual'?row.discount:(row.confirmedDiscount??row.discount));
    if(ctx.action==='exit')discount=0;
    if(!automaticEntry&&discount===null&&plan>0&&price>0)discount=ctx.action==='enter'?Math.max(0,Math.ceil((1-plan/price)*100-1e-9)):Math.min(99,Math.ceil((1-plan/price)*100-1e-9)-1);
    if(!(price>0)||!Number.isInteger(price)||(!automaticEntry&&(!Number.isInteger(discount)||discount<0||discount>99)))error='Укажите корректную цену / скидку';
    if(discount===null&&!automaticEntry)error='Нет порога акции · укажите скидку';
    if(rawPrice!==''&&row.canEditPrice===false)error='Разные цены по размерам';
    if(ctx.action==='price'&&rawPrice===''&&rawDiscount==='')error='Укажите цену или скидку';
    const final=price*(1-Number(discount??row.confirmedDiscount??row.discount??0)/100);
    if(ctx.action==='enter'&&!automaticEntry&&plan>0&&final>plan+1e-6)error='Скидки недостаточно';


    if(row.syncState==='sent'&&ctx.action!=='exit'&&!automaticEntry)error='Предыдущее изменение проверяется';
    return {row,price,discount,final,error,automaticEntry};
  });
}
window.priceWorkbenchPreview=function(){
  const items=workbenchChanges(),el=document.getElementById('priceWorkbenchPreview');
  if(el)el.innerHTML=items.map(item=>priceWorkbench.market==='Kaspi'
    ?'<div class="item"><b>'+pEsc(item.row.name||item.row.sku)+'</b><div>'+pMoney(item.row.price,'KZT')+' → '+pMoney(item.price,'KZT')+'</div>'+(item.error?'<div class="price-error">'+pEsc(item.error)+'</div>':'')+'</div>'
    :'<div class="item"><b>'+pEsc(item.row.name||item.row.sku)+'</b><div>'+pMoney(item.row.confirmedPrice??item.row.price,'RUB')+' → '+pMoney(item.price,'RUB')+' · скидка '+(item.automaticEntry?'подбор для товара':pEsc(item.discount??'—')+'%')+' · '+(item.automaticEntry?'цена после подбора':('итог '+pMoney(item.final,'RUB')))+'</div>'+(item.error?'<div class="price-error">'+pEsc(item.error)+'</div>':item.row.priceProtected||item.row.promoBlocked?'<div class="muted">Защита · потребуется подтверждение</div>':item.automaticEntry?'<div class="muted">Порог и скидку найдёт сервер по условиям WB</div>':!pNum(item.row.promoPlanPrice)&&priceWorkbench.action!=='price'?'<div class="muted">Порог неизвестен · статус участия проверьте в WB</div>':'')+(item.error||item.automaticEntry?'':priceProfitHtml(item.row,item.final))+'</div>').join('');
  const button=document.getElementById('priceWorkbenchApply');if(button)button.disabled=!items.some(item=>!item.error)||priceWorkbenchBusy;
};
window.submitPriceWorkbench=async function(){
  const ctx=priceWorkbench;if(!ctx||priceWorkbenchBusy)return;
  if(ctx.market==='Kaspi')return submitKaspiPriceWorkbench(ctx);
  const eligible=workbenchChanges().filter(item=>!item.error);if(!eligible.length)return;
  const skipped=ctx.ids.length-eligible.length,automatic=eligible.some(item=>item.automaticEntry);
  if(!confirm((automatic?'Подобрать скидку для '+eligible.length+' товаров по условиям акции?':'Сохранить изменения для '+eligible.length+' товаров? Они будут отправлены в ближайший сеанс WB.')+(skipped?' Пропущено: '+skipped+' — причины указаны в списке.':'')))return;
  priceWorkbenchBusy=true;window.priceWorkbenchPreview();
  try{
    const result=await protectedPriceRequest('/api/market-prices/update/bulk',{market:ctx.market,action:ctx.action,remoteIds:eligible.map(item=>String(item.row.remoteId)),price:document.getElementById('priceWorkbenchPrice')?.value||null,discount:ctx.action==='exit'?0:document.getElementById('priceWorkbenchDiscount')?.value||null},ctx.action==='enter'?'promo':'price');
    if(!result)return;
    const applied=new Set((result.applied||[]).map(String));
    for(const id of applied)priceSelection(ctx.market).delete(id);
    closeModal();bumpPriceEpoch(ctx.market);
    if(priceUi.market===ctx.market){await window.renderPrices(true);setPriceStatus('Поиск условий акции: '+(result.discovery?.length||0)+' · очередь скидок: '+(applied.size-(result.discovery?.length||0))+' · пропущено: '+(ctx.ids.length-applied.size),'ok');}
    if(result.skipped?.length)showPriceBlockedDetails(result.skipped.map(item=>({...item,name:ctx.rows.find(row=>String(row.remoteId)===String(item.remoteId))?.name||item.remoteId})));
  }catch(error){alert(priceErrorText(error));}
  finally{priceWorkbenchBusy=false;window.priceWorkbenchPreview();}
};

function openKaspiPriceWorkbench(index){
  const rows=index===null?selectedPriceRows():[activeRows()[Number(index)]].filter(Boolean);
  if(!rows.length)return;
  priceWorkbench={market:'Kaspi',action:'price',rows:rows.map(row=>({...row})),ids:rows.map(priceSelectionId)};
  showSheet('<h3>Изменить цену · Kaspi · '+rows.length+'</h3><div class="field"><label>Новая цена для выбранных, ₸</label><input id="priceWorkbenchPrice" type="number" min="1" step="1" inputmode="numeric" oninput="priceWorkbenchPreview()"></div><div id="priceWorkbenchPreview" class="price-workbench-preview"></div><button id="priceWorkbenchApply" type="button" class="btn dark full" onclick="submitPriceWorkbench()">Применить к выбранным</button>');
  window.priceWorkbenchPreview();
}
async function submitKaspiPriceWorkbench(ctx){
  if(typeof requireWarehouseEditReady!=='function'||!requireWarehouseEditReady())return;
  const items=workbenchChanges(),eligible=items.filter(item=>!item.error);if(!eligible.length)return;
  const skipped=items.filter(item=>item.error);
  if(!confirm('Изменить цену Kaspi для '+eligible.length+' позиций на '+pMoney(eligible[0].price,'KZT')+'?'+(skipped.length?' Пропущено: '+skipped.length+' — причины указаны в списке.':'')))return;
  priceWorkbenchBusy=true;window.priceWorkbenchPreview();
  try{
    const changes=new Map();
    for(const item of eligible){
      const product=(state.products||[]).find(row=>String(row.id)===String(item.row.productId));
      if(!product)throw new Error('Товар склада не найден. Откройте выбор заново.');
      changes.set(String(product.id),{product,price:item.price,previous:product.kaspiPrice});
    }
    for(const change of changes.values())change.product.kaspiPrice=change.price;
    if(save()===false){for(const change of changes.values())change.product.kaspiPrice=change.previous;throw new Error('Склад пока доступен только для просмотра.');}
    const pushed=typeof pushWarehouseToServer==='function'&&(await pushWarehouseToServer())===true;
    if(!pushed)throw new Error('Сохранение цен не подтверждено сервером. Обновите данные и проверьте цены.');
    for(const item of eligible)priceSelection(ctx.market).delete(priceSelectionId(item.row));
    const cached=priceCache.get(ctx.market);
    for(const row of cached?.rows||[]){const change=changes.get(String(row.productId));if(change){row.price=change.price;row.finalPrice=change.price;row.source='warehouse';}}
    if(priceWorkbench===ctx){closeModal();priceWorkbench=null;}
    if(priceUi.market===ctx.market){priceExpanded=null;paintPrices();setPriceStatus('Цены Kaspi сохранены: '+changes.size+' · XML обновлён'+(skipped.length?' · пропущено: '+skipped.length:''),'ok');}
    if(skipped.length)alert(skipped.map(item=>(item.row.name||item.row.sku)+': '+item.error).join('\n'));
  }catch(error){alert(priceErrorText(error));}
  finally{priceWorkbenchBusy=false;window.priceWorkbenchPreview();}
}

async function remotePriceProtection(body){
  const response=await fetch(MILLIONER_API+'/api/market-prices/protection',{
    method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({...body,confirm:true})
  });
  const text=await response.text();let data=null;
  if(text){try{data=JSON.parse(text)}catch{throw new Error('Сервер защиты цены вернул некорректный ответ')}}
  if(!response.ok||data?.ok===false){const error=new Error(data?.error||('HTTP '+response.status));error.status=response.status;throw error}
  return data;
}
function priceStopPercentValue(row){
  const stop=row.promoStop;
  if(!stop?.enabled&&!stop?.restoring)return null;
  const base=Number(stop.basePrice),floor=Number(stop.minPrice);
  const value=stop.mode==='percent'&&stop.value!=null?Number(stop.value):base>0&&floor>0?100*(1-floor/base):NaN;
  return Number.isFinite(value)&&value>=0&&value<100?Math.min(99.99,Number(value.toFixed(2))):null;
}
function pricePromoStopEditor(row,index){
  const stop=row.promoStop,value=priceStopPercentValue(row);
  const base=Number(stop?.enabled?stop.basePrice:(row.confirmedPrice??row.price));
  const disabled=row.canEditPrice===false||stop?.restoring||row.promoBlocked;
  const status=stop?.restoring?'Возврат цены':row.canEditPrice===false?'Разные цены':row.promoBlocked&&stop?.enabled?'Стоп на паузе':'';
  return '<div class="price-protection-compact">'+
    '<div class="field price-stop-cell"><label for="priceStopPercent">Стоп акции, %</label>'+
    '<input id="priceStopBase" type="hidden" value="'+pEsc(base)+'">'+
    '<input id="priceStopPercent" type="number" min="0" max="99.99" step="0.01" inputmode="decimal" placeholder="—" title="Пусто — стоп выключен" value="'+pEsc(value??'')+'" '+(disabled?'disabled':'')+' oninput="this.dataset.edited=1">'+
    (status?'<small role="status">'+pEsc(status)+'</small>':'')+'</div>'+
    '<label class="price-protection-compact-option" title="Запас меньше 7 дней · скидка 0%"><input type="checkbox" '+(row.weekGuard?'checked':'')+' onchange="togglePriceProtection('+Number(index)+',\'weekGuard\',this.checked)"> <span>Запас 7 дн.</span></label>'+
    '<label class="price-protection-compact-option" title="Не участвовать в акциях"><input type="checkbox" '+(row.promoBlocked?'checked':'')+' onchange="togglePriceProtection('+Number(index)+',\'promoBlock\',this.checked)"> <span>Без акций</span></label></div>';
}
function priceStopSettingsFromInput(row){
  const input=document.getElementById('priceStopPercent');
  if(!input||input.disabled||input.dataset.edited!=='1')return null;
  const raw=input.value.trim(),value=Number(raw);
  if(input.validity?.badInput||!Number.isFinite(value)||value<0||value>=100||Math.abs(value*100-Math.round(value*100))>1e-5)
    throw new Error('Стоп: от 0 до 99,99%');
  if(!raw)return row.promoStop?.enabled?{enabled:false}:null;
  return {enabled:true,mode:'percent',value};
}

async function writeInlinePromoStop(row, settings){
  const response=await fetch(MILLIONER_API+'/api/market-prices/promo-stop',{
    method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({market:row.market,remoteId:row.remoteId,confirm:true,...settings})
  });
  const data=await response.json();
  if(!response.ok||!data.ok)throw Error(data.error||'Не удалось сохранить стоп');
}
function documentSelection(){
 const selected=priceSelection();
 return priceVisibleRows().filter(({row})=>row.market===priceUi.market&&selected.has(priceSelectionId(row))).map(({row})=>({id:String(row.remoteId),name:row.name||row.sku||row.remoteId}));
}
window.openPriceDocuments=async function(){
 if(!priceIsWbMarket())return;
 const market=priceUi.market,label=window.WB3_ONLY?'WB3':market==='WB'?'WB1':market;
 const rows=documentSelection(),ids=[...new Set(rows.map(x=>x.id))];
 showSheet('<h3>Документы · '+label+'</h3><div id="wbDocsDialog" role="status">Проверяю статус…</div>');
 const box=document.getElementById('wbDocsDialog');
 const active=()=>box.isConnected&&document.getElementById('modal')?.classList.contains('open')&&priceUi.market===market;
 async function request(action){
  const response=await fetch(MILLIONER_API+'/api/market-prices/document-mark',{method:'POST',headers:{'Content-Type':'application/json'},
   body:JSON.stringify({market,accountLabel:label,action,...(action==='start'?{remoteIds:ids,confirm:true}:{})})});
  const data=await response.json();
  if(!data.ok||!response.ok)throw Error(data.error||'Нет связи с сервером');
  return data.job;
 }
 const details=(title,list)=>list.length?'<details style="margin:4px 0"><summary>'+title+' · '+list.length+'</summary><div style="max-height:24vh;overflow:auto">'+list.map(x=>'<div class="item">'+pEsc(x)+'</div>').join('')+'</div></details>':'';
 function renderJob(j){
  const done=j.verified.length+j.already.length+j.skipped.length;
  const opened=new Set([...box.querySelectorAll('details[open]')].map(x=>x.querySelector('summary').textContent.split(' · ')[0]));
  const sent=new Set(j.sent);
  box.innerHTML='<b>'+pEsc(j.stage)+'</b><progress style="width:100%;display:block;margin:12px 0" max="'+j.total+'" value="'+done+'"></progress>'+
   '<div>С отметкой WB · '+(j.verified.length+j.already.length)+' из '+j.total+'</div><div>Новых отметок подтверждено · '+j.verified.length+'</div><div>Уже стояли · '+j.already.length+'</div>'+
   details('Пропущены',j.skipped.map(x=>x.nm+' · '+x.reason))+details('Ждут подтверждения WB',j.remaining.filter(id=>sent.has(id)))+
   details(j.running?'В очереди':'Не отправлены',j.remaining.filter(id=>!sent.has(id)))+
   (j.running?'<p class="muted">Задание сохранено. Можно закрыть приложение. Результат будет здесь после обработки.</p><button id="docsHide" type="button" class="btn dark" style="width:100%">Закрыть и продолжить в фоне</button>':'<button type="button" class="btn" id="docsDone">Закрыть</button>');
  for(const el of box.querySelectorAll('details'))el.open=opened.has(el.querySelector('summary').textContent.split(' · ')[0]);
  if(j.running)box.querySelector('#docsHide').onclick=()=>closeModal();
  if(!j.running){
   for(const id of [...j.verified,...j.already])priceSelection(market).delete(String(id));
   box.querySelector('#docsDone').onclick=()=>{closeModal();paintPrices()};
   paintPrices();
  }
 }
 async function watch(job){
  if(!active())return;
  renderJob(job);
  if(!job.running)return;
  async function refresh(){
   if(!active())return;
   try{
    const next=await request('status');
    if(!next){box.textContent='Нет сохранённой задачи для этого кабинета.';return}
    watch(next);
   }catch(e){
    if(!active())return;
    renderJob({...job,stage:'Нет связи. Обновлю статус автоматически…'});
    setTimeout(refresh,10000);
   }
  }
  setTimeout(refresh,5000);
 }
 try{
  const last=await request('status');
  if(!active())return;
  if(last?.running||(!ids.length&&last))return watch(last);
  if(!ids.length){box.textContent='Отметьте товары галочками или нажмите «Выбрать все».';return}
  box.innerHTML=(last?'<p class="muted">Предыдущая задача · с отметкой '+(last.already.length+last.verified.length)+' из '+last.total+'</p>':'')+'<b>Выбрано товаров · '+ids.length+'</b>'+details('Проверить список',rows.map(x=>x.name+' · '+x.id))+
   '<p class="muted">Только отмеченные товары в текущем фильтре. Сервер проверит отмеченные товары и сам продолжит в фоне. Готовые отметки и вложения пропустим.</p>'+
   '<label style="display:flex;gap:10px;align-items:flex-start;margin:14px 0"><input type="checkbox" style="width:22px;height:22px;flex:none" id="docsConfirm">Подтверждаю, что для этих товаров документы не требуются и я их не прикреплял</label>'+
   '<button type="button" class="btn dark" style="width:100%" id="docsStart" disabled>Отправить в очередь · '+ids.length+'</button>'+
   (last?'<button type="button" class="btn" id="docsLast" style="width:100%;margin-top:8px">Последний результат</button>':'');
  const confirm=box.querySelector('#docsConfirm'),start=box.querySelector('#docsStart');
  if(last)box.querySelector('#docsLast').onclick=()=>watch(last);
  confirm.onchange=()=>{start.disabled=!confirm.checked};
  start.onclick=async()=>{
   if(!active()||!confirm.checked||start.disabled)return;
   const now=new Set(documentSelection().map(x=>x.id));
   if(now.size!==ids.length||ids.some(id=>!now.has(id))){box.textContent='Выбор изменился. Откройте окно заново.';return}
   start.disabled=true;
   box.textContent='Запускаю проверку…';
   try{watch(await request('start'))}catch(e){
    const latest=await request('status').catch(()=>null);
    if(latest&&(latest.running||latest.run!==last?.run))return watch(latest);
    box.textContent=e.message+' Откройте окно снова для проверки статуса.'
   }
  };
 }catch(e){box.textContent='Проверка недоступна. '+e.message}
};
let priceBulkStopContext=null;
window.openPriceBulkPromoStop=function(){
 if(!priceIsWbMarket())return;
 const selected=priceSelection(),rows=activeRows().filter(row=>!row.error&&selected.has(priceSelectionId(row)));if(!rows.length)return;
 priceBulkStopContext={market:priceUi.market,rows:rows.map(row=>({...row})),ids:rows.map(row=>String(row.remoteId))};
 showSheet('<h3>Стоп акции · '+rows.length+' товаров</h3><div class="two"><div class="field"><label>Условие</label><select id="priceBulkStopMode" onchange="previewPriceBulkPromoStop()"><option value="percent">Максимальная скидка, %</option><option value="price">Минимальная цена, ₽</option></select></div><div class="field"><label>Значение</label><input id="priceBulkStopValue" type="number" min="0" step="0.01" oninput="previewPriceBulkPromoStop()"></div></div><div class="muted">Исходная цена для возврата у каждого товара своя. Проверяем цену продавца после скидки.</div><div id="priceBulkStopPreview" class="price-workbench-preview"></div><div id="priceBulkStopError" role="alert"></div><button id="priceBulkStopSave" type="button" class="btn dark full" onclick="savePriceBulkPromoStop(true)" disabled>Установить стопы</button><button id="priceBulkStopRemove" type="button" class="btn full" onclick="savePriceBulkPromoStop(false)">Убрать стопы</button>');
 previewPriceBulkPromoStop();
};
window.previewPriceBulkPromoStop=function(){
 const ctx=priceBulkStopContext;if(!ctx)return;
 const mode=document.getElementById('priceBulkStopMode')?.value,input=document.getElementById('priceBulkStopValue'),value=Number(input?.value),valid=input?.value!==''&&Number.isFinite(value)&&(mode==='percent'?value>=0&&value<100:value>0);
 let blocked=false;
 const markup=ctx.rows.map(row=>{const base=Number(row.promoStop?.enabled?row.promoStop.basePrice:(row.confirmedPrice??row.price)),floor=mode==='percent'?base*(1-value/100):value,reason=row.promoStop?.restoring?'Ожидается возврат цены':row.promoBlocked?'Сначала снимите блок акций':row.canEditPrice===false?'Разные цены размеров':!(base>0)?'Нет исходной цены':valid&&floor>base?'Стоп выше исходной цены':'';if(reason)blocked=true;
 return '<div class="item"><b>'+pEsc(row.name||row.sku||row.remoteId)+'</b><div class="muted">Возврат '+pMoney(base,row.currency)+(valid&&!reason?' · стоп ниже '+pMoney(floor,row.currency):'')+'</div>'+(reason?'<div class="price-inline-warning">'+pEsc(reason)+'</div>':'')+'</div>'});
 document.getElementById('priceBulkStopPreview').innerHTML=markup.join('');document.getElementById('priceBulkStopSave').disabled=!valid||blocked;
};
window.savePriceBulkPromoStop=async function(enabled){
 const ctx=priceBulkStopContext;if(!ctx)return;
 const mode=document.getElementById('priceBulkStopMode')?.value,input=document.getElementById('priceBulkStopValue'),saveButton=document.getElementById('priceBulkStopSave'),removeButton=document.getElementById('priceBulkStopRemove'),errorBox=document.getElementById('priceBulkStopError');
 if(enabled&&(saveButton?.disabled||!input||input.value===''))return;
 if(saveButton)saveButton.disabled=true;if(removeButton)removeButton.disabled=true;if(errorBox)errorBox.textContent='';
 try{
  const response=await fetch(MILLIONER_API+'/api/market-prices/promo-stop/bulk',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({market:ctx.market,remoteIds:ctx.ids,enabled,mode,value:Number(input?.value),confirm:true})}),data=await response.json();
  if(!response.ok||!data.ok)throw Error(data.error||'Не удалось сохранить стопы');
  for(const id of ctx.ids)priceSelection(ctx.market).delete(id);priceBulkStopContext=null;closeModal();bumpPriceEpoch(ctx.market);await window.renderPrices(true);setPriceStatus((enabled?'Стоп установлен':'Стоп выключен')+' · '+Number(data.count||ctx.ids.length)+' товаров','ok');
 }catch(error){if(errorBox)errorBox.textContent=priceErrorText(error);if(removeButton)removeButton.disabled=false;previewPriceBulkPromoStop();}
};
window.togglePriceProtection=async function(index,field,enabled){
  const row=activeRows()[Number(index)];if(!row||!priceIsWbMarket(row.market))return;
  const body={market:row.market,remoteId:row.remoteId};body[field]=Boolean(enabled);
  try{
    await remotePriceProtection(body);
    bumpPriceEpoch(row.market);
    await window.renderPrices(true);
    setPriceStatus(enabled?'Защита включена':'Настройка защиты выключена','ok');
  }catch(error){paintPrices();alert(priceErrorText(error))}
};
let wbStockGuardEditor=null;
async function wbStockGuardRequest(market,source){
  const path='/api/market-prices/stock-guard';
  const options=source?{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({market,source,confirm:true})}:{cache:'no-store'};
  const response=await fetch(MILLIONER_API+path+(source?'':'?market='+encodeURIComponent(market)),options);
  const data=await response.json().catch(()=>null);
  if(!response.ok||!data?.ok)throw new Error(data?.error||'Не удалось загрузить настройку остатков');
  return data;
}
window.openWbStockGuard=async function(market=priceUi.market){
  if(!['WB','WB2','WB3'].includes(market))return;
  if(market==='WB3'&&!window.WB3_ONLY&&!window.unifiedWarehouseEnabled){
    if(!window.WAREHOUSE_SCOPE_CONFIG?.enabled)return alert('Откройте склад «Инферно» и вкладку «Цены».');
    location.assign('/inferno/?view=prices');return;
  }
  const editor={market:window.WB3_ONLY?'WB':market};
  wbStockGuardEditor=editor;
  showSheet('<h3>Учёт остатков</h3><div id="wbStockGuardLoading" role="status">Загрузка…</div>');
  const loading=document.getElementById('wbStockGuardLoading');
  try{
    const current=await wbStockGuardRequest(editor.market);
    if(wbStockGuardEditor!==editor||!loading?.isConnected)return;
    const source=current.source||current.defaultSource;
    showSheet('<h3>Учёт остатков · '+pEsc(current.store)+'</h3><div id="wbStockGuardForm">'+
      '<div class="muted">Для недельной защиты учитываются оба склада.</div>'+
      '<div class="price-protection-grid">'+
      '<label class="price-protection-toggle"><input id="wbStockGuardFbs" type="checkbox" '+(source!=='fbo'?'checked':'')+'> <b>Мой склад (FBS)</b></label>'+
      '<label class="price-protection-toggle"><input id="wbStockGuardFbo" type="checkbox" '+(source!=='fbs'?'checked':'')+'> <b>Склад ВБ (FBO)</b></label></div>'+
      (!current.source&&current.store==='WB3'?'<div class="muted">После сохранения выбранный вариант заменит отдельные настройки источника у товаров этого магазина.</div>':'')+
      '<div id="wbStockGuardStatus" role="status"></div><div class="actions"><button class="btn" type="button" onclick="closeModal()">Закрыть</button>'+
      '<button class="btn dark" type="button" onclick="saveWbStockGuard(this)">Сохранить</button></div></div>');
  }catch(error){if(wbStockGuardEditor===editor&&loading?.isConnected)loading.textContent=error.message;}
};
window.saveWbStockGuard=async function(button){
  const editor=wbStockGuardEditor, status=document.getElementById('wbStockGuardStatus');
  if(!editor||!status||button.disabled)return;
  const fbs=document.getElementById('wbStockGuardFbs').checked,fbo=document.getElementById('wbStockGuardFbo').checked;
  if(!fbs&&!fbo){status.textContent='Отметь хотя бы один склад.';return;}
  button.disabled=true;
  try{
    await wbStockGuardRequest(editor.market,fbs?(fbo?'both':'fbs'):'fbo');
    bumpPriceEpoch(editor.market);
    priceCache.delete(editor.market);
    if(status.isConnected) status.textContent='Сохранено. Новое правило применится при следующей проверке.';
    if(editor.market===priceUi.market&&document.getElementById('prices')?.classList.contains('active'))void window.renderPrices();
  }catch(error){if(status.isConnected)status.textContent=error.message;}
  finally{button.disabled=false;}
};
let priceBulkRangeContext=null;
window.openPriceBulkRange=function(){
  if(!priceIsWbMarket()||priceBulkRangeContext?.busy)return;
  const market=priceUi.market,rows=documentSelection();if(!rows.length)return;
  priceBulkRangeContext={market,rows,ids:[...new Set(rows.map(row=>row.id))],busy:false};
  showSheet('<h3>Диапазон · '+pEsc(marketLabel(market))+' · '+rows.length+'</h3>'+
    '<div class="price-inline-fields"><div class="field"><label for="priceBulkRangeFrom">Скидка от, %</label><input id="priceBulkRangeFrom" type="number" min="0" max="99" step="0.01" inputmode="decimal" oninput="validatePriceBulkRange()"></div>'+
    '<div class="field"><label for="priceBulkRangeTo">До, %</label><input id="priceBulkRangeTo" type="number" min="0" max="99" step="0.01" inputmode="decimal" oninput="validatePriceBulkRange()"></div></div>'+
    '<div class="muted">Только настроенные кампании. Новые не создаются.</div><div id="priceBulkRangeStatus" role="status"></div>'+
    '<button id="priceBulkRangeSave" type="button" class="btn dark full" onclick="savePriceBulkRange()" disabled>Сохранить диапазон</button>');
};
window.validatePriceBulkRange=function(){
  const ctx=priceBulkRangeContext,from=document.getElementById('priceBulkRangeFrom'),to=document.getElementById('priceBulkRangeTo'),button=document.getElementById('priceBulkRangeSave');
  if(!ctx||!from||!to||!button)return null;
  const valid=el=>String(el.value).trim()!==''&&Number.isFinite(Number(el.value))&&Number(el.value)>=0&&Number(el.value)<=99&&Math.abs(Number(el.value)*100-Math.round(Number(el.value)*100))<1e-5;
  const lo=Number(from.value),hi=Number(to.value),ok=valid(from)&&valid(to)&&lo<=hi;
  button.disabled=ctx.busy||!ok;
  return ok?{discountMin:lo,discountMax:hi}:null;
};
window.savePriceBulkRange=async function(){
  const ctx=priceBulkRangeContext,values=window.validatePriceBulkRange(),status=document.getElementById('priceBulkRangeStatus');
  if(!ctx||ctx.busy||!values||!status||priceUi.market!==ctx.market)return;
  ctx.busy=true;window.validatePriceBulkRange();status.textContent='Сохраняю…';
  try{
    const response=await fetch(MILLIONER_API+'/api/promotion/price-rule/'+ctx.market+'/bulk',{
      method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({remoteIds:ctx.ids,...values,confirm:true})
    }),data=await response.json();
    if(!response.ok||!data.ok)throw Error(data.error||'Не удалось сохранить диапазон');
    const applied=new Set((data.applied||[]).map(String));
    for(const id of applied)priceSelection(ctx.market).delete(id);
    bumpPriceEpoch(ctx.market);
    if(priceUi.market===ctx.market){priceExpanded=null;paintPrices();}
    if(priceBulkRangeContext!==ctx||!status.isConnected)return;
    const skipped=(data.skipped||[]).map(item=>'<div>'+pEsc(ctx.rows.find(row=>row.id===String(item.remoteId))?.name||item.remoteId)+' · '+pEsc(item.reason)+'</div>').join('');
    const summary='Сохранено: '+applied.size+' из '+ctx.ids.length;
    if(!skipped&&applied.size===ctx.ids.length){priceBulkRangeContext=null;closeModal();setPriceStatus(summary,'ok');return;}
    status.innerHTML='<b>'+pEsc(summary)+'</b>'+skipped;
    ctx.ids=ctx.ids.filter(id=>!applied.has(id));
    if(!ctx.ids.length)priceBulkRangeContext=null;
  }catch(error){if(status.isConnected)status.textContent=priceErrorText(error);}
  finally{ctx.busy=false;window.validatePriceBulkRange();}
};
window.openPriceBulkProtection=function(){
  if(!priceIsWbMarket())return;
  const ids=[...priceSelection()].filter(Boolean);if(!ids.length)return;
  showSheet('<h3>Защита · '+ids.length+' товаров</h3>'+
    '<div class="price-protection-grid">'+
      (activeRows().some(row=>row.manualPriceLock&&priceSelection().has(priceSelectionId(row)))?'<button type="button" class="btn" onclick="applyPriceBulkProtection(\'manualPriceLock\',false)">Снять ручной замок</button>':'')+
      '<button type="button" class="btn" onclick="applyPriceBulkProtection(\'promoBlock\',true)">Блок скидок · 0%</button>'+
      '<button type="button" class="btn" onclick="applyPriceBulkProtection(\'promoBlock\',false)">Снять блок скидок</button>'+
      '<button type="button" class="btn" onclick="applyPriceBulkProtection(\'weekGuard\',true)">Скидка 0% · запас меньше 7 дней</button>'+
      '<button type="button" class="btn" onclick="applyPriceBulkProtection(\'weekGuard\',false)">Недельная защита · выкл</button>'+
    '</div>');
};
window.applyPriceBulkProtection=async function(field,enabled){
  if(!priceIsWbMarket())return;
  const ids=[...priceSelection()].filter(Boolean);if(!ids.length)return;
  const label=field==='weekGuard'?'обнуление скидки при запасе меньше 7 дней':field==='manualPriceLock'?'ручную защиту цены':'запрет акций';
  const body={market:priceUi.market,remoteIds:ids};body[field]=Boolean(enabled);
  if(!confirm((enabled?'Включить ':'Выключить ')+label+' для '+ids.length+' товаров?'))return;
  try{
    const result=await remotePriceProtection(body);
    priceSelection().clear();closeModal();bumpPriceEpoch(priceUi.market);await window.renderPrices(true);
    setPriceStatus('Изменено для '+Number(result.count||ids.length)+' товаров','ok');
  }catch(error){alert(priceErrorText(error))}
};
let priceGroupNameContext=null;
window.openPriceGroupName=function(){
  if(!priceIsWbMarket()||!priceUi.groupId)return;
  const row=activeRows().find(row=>row.grouped&&String(row.groupImtId)===priceUi.groupId);if(!row)return;
  priceGroupNameContext={market:priceUi.market,groupId:String(row.groupImtId)};
  showSheet('<h3>Название группы</h3><div class="muted">'+pEsc(marketLabel(priceUi.market))+' · Группа '+pEsc(row.groupImtId)+'</div>'+
    '<div class="field"><label>Название</label><input id="priceGroupNameInput" maxlength="80" value="'+pEsc(row.groupName||'')+'" placeholder="Например: Рыбалка"></div>'+
    '<div class="muted">Пустое название вернёт номер группы.</div><button id="priceGroupNameSave" type="button" class="btn dark full" onclick="savePriceGroupName()">Сохранить</button>');
};
window.savePriceGroupName=async function(){
  const context=priceGroupNameContext,input=document.getElementById('priceGroupNameInput'),button=document.getElementById('priceGroupNameSave');
  if(!context||!input||button?.disabled)return;
  const name=input.value.trim();if(name.length>80)return alert('Название должно быть не длиннее 80 символов');
  if(button)button.disabled=true;
  try{
    const response=await fetch(MILLIONER_API+'/api/market-prices/card-groups/name',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({...context,name})});
    const data=await response.json();if(!response.ok||data.ok===false)throw new Error(data.error||('HTTP '+response.status));
    for(const row of priceCache.get(context.market)?.rows||[])if(String(row.groupImtId)===context.groupId)row.groupName=data.name;
    if(priceGroupNameContext===context){priceGroupNameContext=null;closeModal()}
    await window.renderPrices(false);setPriceStatus('Название группы сохранено','ok');
  }catch(error){alert(priceErrorText(error))}finally{if(button)button.disabled=false}
};
function selectedPriceRows(){
  const ids=priceSelection();return activeRows().filter(row=>!row.error&&ids.has(priceSelectionId(row)));
}
function groupPreviewRow(row){
  const image=row?.groupPhoto?'<img src="'+pEsc(row.groupPhoto)+'" alt="">':'<span class="thumb"></span>';
  const group=priceGroupText(row);
  return '<div class="price-group-preview-row">'+image+'<div><b>'+pEsc(row?.name||row?.sku||('WB '+row?.remoteId))+'</b><span>Арт. '+pEsc(row?.sku||row?.remoteId||'')+' · '+pEsc(group)+'</span></div></div>';
}
function sameSelectedSubject(rows){
  const subjects=new Set(rows.map(row=>String(row?.groupSubjectId||'')).filter(Boolean));return subjects.size<=1;
}
async function remoteGroupMove(body){
  const response=await fetch(MILLIONER_API+'/api/market-prices/card-groups/move',{
    method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({...body,confirm:true})
  });
  const text=await response.text();let data=null;
  if(text){try{data=JSON.parse(text)}catch{throw new Error('Сервер групп WB вернул некорректный ответ')}}
  if(!response.ok||data?.ok===false){
    const error=new Error(data?.error||('HTTP '+response.status));
    error.status=response.status;error.retryAt=Number(data?.retryAt)||0;error.data=data;throw error;
  }
  return data;
}
async function remoteGroupRecheck(remoteIds=[]){
  const response=await fetch(MILLIONER_API+'/api/market-prices/card-groups/recheck',{
    method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({market:priceUi.market,remoteIds})
  });
  const text=await response.text();let data=null;
  if(text){try{data=JSON.parse(text)}catch{throw new Error('Сервер проверки групп WB вернул некорректный ответ')}}
  if(!response.ok||data?.ok===false){
    const error=new Error(data?.error||('HTTP '+response.status));
    error.status=response.status;error.retryAt=Number(data?.retryAt)||0;throw error;
  }
  return data;
}
let priceGroupRecheckIds=[];
function priceGroupErrorText(error){
  const text=String(error?.message||error||'Не удалось проверить группы WB');
  if(Number(error?.status)===429)return 'WB временно ограничил Content API. Повторная проверка '+priceRetryLabel(error?.retryAt)+'.';
  return text;
}
function showPriceGroupFailure(error,ids=[]){
  priceGroupRecheckIds=[...new Set((ids||[]).map(String).filter(Boolean))];
  const retry=Number(error?.retryAt)>Date.now()?'<div class="price-inline-warning">Повторная проверка доступна после '+pEsc(priceRetryLabel(error.retryAt))+'.</div>':'';
  showSheet('<h3>Группа WB не подтверждена</h3><div class="muted">'+pEsc(priceGroupErrorText(error))+'</div>'+retry+
    '<button type="button" class="btn dark full" onclick="recheckPriceGroups()">Повторно проверить в WB</button>');
}
window.recheckPriceGroups=async function(){
  if(!priceIsWbMarket())return;
  try{
    const data=await remoteGroupRecheck(priceGroupRecheckIds);
    const cached=priceCache.get(priceUi.market);
    if(cached){
      cached.cardGroups=Array.isArray(data.cards)?data.cards:[];
      cached.cardGroupsFetchedAt=Number(data.fetchedAt)||Date.now();
    }
    closeModal();bumpPriceEpoch(priceUi.market);await window.renderPrices(true);
    setPriceStatus('Группы повторно проверены по фактическим данным WB','ok');
  }catch(error){
    showPriceGroupFailure(error,priceGroupRecheckIds);
  }
};
let priceGroupMergeContext=null;
window.openPriceGroupMerge=function(){
  if(!priceIsWbMarket())return;
  const selected=selectedPriceRows();if(!selected.length)return;
  if(selected.length>30)return alert('WB позволяет объединить не более 30 карточек.');
  if(!sameSelectedSubject(selected))return alert('WB разрешает объединять только карточки одного предмета.');
  const subject=String(selected.find(row=>row.groupSubjectId)?.groupSubjectId||''),groups=new Map();
  for(const row of activeRows()){
    if(row.error||!row.grouped||!row.groupImtId)continue;
    if(subject&&row.groupSubjectId&&String(row.groupSubjectId)!==subject)continue;
    const id=String(row.groupImtId);if(!groups.has(id))groups.set(id,{id,label:priceGroupLabel(row),size:Number(row.groupSize)||0});
  }
  const options=[selected.length>=2?'<option value="__new__">Новая группа из выбранных</option>':'<option value="">Выберите готовую группу</option>',
    ...[...groups.values()].sort((a,b)=>a.label.localeCompare(b.label,'ru')).map(g=>'<option value="'+pEsc(g.id)+'">'+pEsc(g.label)+' · '+g.size+' товаров</option>')];
  priceGroupMergeContext={market:priceUi.market,ids:selected.map(row=>String(row.remoteId)),groups,busy:false};
  showSheet('<h3>'+(selected.length===1?'Добавить в группу':'Объединить · '+selected.length)+'</h3>'+
    '<div class="price-group-preview">'+selected.map(groupPreviewRow).join('')+'</div>'+
    '<div class="field"><label>Куда добавить</label><select id="priceGroupTarget" class="select" onchange="priceGroupMergeTargetChanged()">'+options.join('')+'</select></div>'+
    '<div class="muted">В готовой группе сохранятся остальные товары. Для новой группы используются только отмеченные карточки.</div>'+
    (!groups.size?'<div class="muted">Подходящих готовых групп в этом кабинете нет.</div>':'')+
    '<div class="actions"><button type="button" class="btn" onclick="closeModal()">Отмена</button><button id="priceGroupMergeSubmit" type="button" class="btn dark" onclick="submitPriceGroupMerge()">'+(selected.length===1?'Добавить в группу':'Объединить выбранные')+'</button></div>');
};
window.priceGroupMergeTargetChanged=function(){
  const button=document.getElementById('priceGroupMergeSubmit'),value=document.getElementById('priceGroupTarget')?.value;
  if(button)button.textContent=value==='__new__'?'Объединить выбранные':'Добавить в группу';
};
window.submitPriceGroupMerge=async function(){
  const context=priceGroupMergeContext,value=document.getElementById('priceGroupTarget')?.value;
  if(!context||context.busy)return;
  const ids=context.ids,target=value&&value!=='__new__'?context.groups.get(value):null;
  if(!target&&value!=='__new__')return alert('Выберите готовую группу.');
  if(!target&&ids.length<2)return alert('Для новой группы выберите минимум 2 карточки.');
  if(!confirm(target?'Добавить '+ids.length+' выбранных карточек в «'+target.label+'»? Остальные товары группы сохранятся.':'Создать новую группу WB только из '+ids.length+' выбранных карточек? Невыбранные товары останутся в своих группах.'))return;
  const button=document.getElementById('priceGroupMergeSubmit');context.busy=true;if(button)button.disabled=true;
  try{
    await remoteGroupMove({market:context.market,remoteIds:ids,...(target?{targetImt:target.id}:{createNewGroup:true})});
    for(const id of ids)priceSelection(context.market).delete(id);
    bumpPriceEpoch(context.market);
    if(priceGroupMergeContext===context&&priceUi.market===context.market){priceGroupMergeContext=null;closeModal();await window.renderPrices(true);
      setPriceStatus(target?'Карточки добавлены в группу. Состав подтверждён WB.':'WB создал новую группу только из выбранных карточек и подтвердил её состав','ok');}
  }catch(error){if(priceGroupMergeContext===context&&priceUi.market===context.market)showPriceGroupFailure(error,ids)}
  finally{context.busy=false;if(button)button.disabled=false}
};
window.openPriceGroupDetach=function(){
  if(!priceIsWbMarket())return;
  const selected=selectedPriceRows();if(!selected.length)return;
  showSheet('<h3>Отсоединить · '+selected.length+'</h3><div class="price-group-preview">'+selected.map(groupPreviewRow).join('')+'</div>'+
    '<div class="muted">Если выбрать «каждый отдельно», Milioner отправит отдельный запрос для каждой карточки. Иначе WB может объединить выбранные карточки между собой в новую группу.</div>'+
    '<button type="button" class="btn full" onclick="submitPriceGroupDetach(false)">Отсоединить одной новой группой</button>'+
    '<button type="button" class="btn dark full" onclick="submitPriceGroupDetach(true)">Сделать каждый товар отдельным</button>');
};
window.submitPriceGroupDetach=async function(separateEach){
  const ids=selectedPriceRows().map(row=>String(row.remoteId||'')).filter(Boolean);if(!ids.length)return;
  if(!confirm(separateEach?'Сделать каждую выбранную карточку отдельной?':'Отсоединить выбранные карточки в новую группу?'))return;
  try{
    await remoteGroupMove({market:priceUi.market,remoteIds:ids,separateEach:Boolean(separateEach)});
    priceSelection().clear();closeModal();bumpPriceEpoch(priceUi.market);await window.renderPrices(true);
    setPriceStatus(separateEach?'Карточки разъединены и проверены':'Новая группа проверена по фактическим данным WB','ok');
  }catch(error){showPriceGroupFailure(error,ids)}
};
async function remotePromoBulk(remoteIds,enabled){return protectedPriceRequest('/api/market-prices/promo/bulk',{market:priceUi.market,remoteIds,enabled:Boolean(enabled)},'promo');}
window.priceBulkPromo=async function(enabled){
  if(!priceIsWbMarket())return;
  const ids=[...priceSelection()].filter(Boolean);if(!ids.length)return;
  const action=enabled?'добавить в акции':'убрать из акций';
  if(!confirm((enabled?'Добавить в акции ':'Убрать из акций ')+ids.length+' товаров?'))return;
  const enableButton=document.getElementById('priceBulkEnablePromo'),disableButton=document.getElementById('priceBulkDisablePromo');
  if(enableButton)enableButton.disabled=true;if(disableButton)disableButton.disabled=true;
  try{
    const result=await remotePromoBulk(ids,enabled);if(!result){updatePriceBulkTools();return;}const applied=new Set((result.remoteIds||ids).map(String));
    for(const row of activeRows()){
      if(!applied.has(String(row.remoteId||'')))continue;
      row.promoEnabled=Boolean(enabled);
      if(enabled){
        if(row.promoStatus!=='participating')row.promoStatus='idle';
      }else if(row.promoStatus!=='participating'){
        row.promoStatus='off';row.promoName='';row.promoPlanPrice=null;row.promoPlanDiscount=null;
      }
    }
    priceSelection().clear();
    paintPrices();
    setPriceStatus((enabled?'Акции включены для ':'Акции выключены для ')+Number(result.count||applied.size)+' товаров','ok');
  }catch(error){
    alert(priceErrorText(error));updatePriceBulkTools();
  }
};
function priceMinuteTime(value){
  const minute=Math.max(0,Math.min(1439,Math.trunc(Number(value)||0)));
  return String(Math.floor(minute/60)).padStart(2,'0')+':'+String(minute%60).padStart(2,'0');
}
function priceProtectionDialog(body,blocked,scope){
  return new Promise(resolve=>{
    const dialog=document.createElement('dialog');
    dialog.className='price-protection-confirm';
    dialog.setAttribute('aria-labelledby','priceProtectionTitle');
    dialog.style.cssText='border:0;border-radius:24px;padding:22px;width:calc(100% - 32px);max-width:540px;max-height:85vh;box-sizing:border-box;color:#161616;background:#fff';
    const night=scope==='night',promo=scope==='promo'||body.action==='enter';
    const changes=night?'Ночная цена '+pMoney(body.price,'RUB')+' · '+body.start+'–'+body.end+' · '+priceNightDaysLabel(body.weekdays):promo?'Вход в акцию'+(body.discount!=null?' · скидка '+body.discount+'%':' · подбор условий WB'):body.action==='exit'?'Выход из акции · скидка 0%':[(body.price!=null?'Цена '+pMoney(body.price,'RUB'):''),(body.discount!=null?'Скидка '+body.discount+'%':'')].filter(Boolean).join(' · ');
    dialog.innerHTML='<style>.price-protection-confirm::backdrop{background:rgba(0,0,0,.46)}.price-protection-confirm .price-confirm-actions{display:grid;grid-template-columns:1fr 1fr;gap:10px;margin-top:18px}.price-protection-confirm h3{margin:0 0 10px}.price-protection-confirm .price-confirm-list{max-height:30vh;overflow:auto;margin:14px 0}.price-protection-confirm .price-confirm-item{padding:10px 0;border-bottom:1px solid #eee}</style>'+
      '<h3 id="priceProtectionTitle">Включена защита · '+blocked.length+'</h3><div style="background:#fff7e8;border:1px solid #ebd2a2;border-radius:14px;padding:12px">'+pEsc(changes)+'</div>'+
      '<div class="price-confirm-list">'+blocked.map(row=>'<div class="price-confirm-item"><b>'+pEsc(row.name||row.nmId)+'</b><div class="muted">'+pEsc(row.reason||'Защита цены')+'</div></div>').join('')+'</div>'+
      '<div class="muted">'+(night?'Разрешение действует для этого ночного расписания, включая возврат обычной цены. Защита остальных изменений и блок скидок сохранятся.':promo?'Разрешение действует для выбранных акций. Блок скидок будет снят только у этих товаров; защита обычной цены сохранится.':'Новое значение станет защищённым. Если задана положительная скидка, её блок 0% будет снят только у этих товаров.')+'</div><p style="margin:12px 0 0">Применить поверх защиты? Подтверждая, вы принимаете риск изменения цены.</p>'+
      '<div class="price-confirm-actions"><button type="button" class="btn" data-price-confirm-cancel>Отменить</button><button type="button" class="btn dark" data-price-confirm-apply>Подтвердить</button></div>';
    const finish=value=>{dialog.close();dialog.remove();resolve(value)};
    dialog.querySelector('[data-price-confirm-cancel]').addEventListener('click',()=>finish(false),{once:true});
    dialog.querySelector('[data-price-confirm-apply]').addEventListener('click',()=>finish(true),{once:true});
    dialog.addEventListener('cancel',event=>{event.preventDefault();finish(false)},{once:true});
    document.body.appendChild(dialog);dialog.showModal();dialog.querySelector('[data-price-confirm-cancel]').focus();
  });
}
const priceProtectedRequests=new Map();
async function protectedPriceRequest(path,body,scope){
  const captured=JSON.parse(JSON.stringify(body)),key=path+JSON.stringify(captured);
  if(priceProtectedRequests.has(key))return priceProtectedRequests.get(key);
  const task=(async()=>{
    const send=async payload=>{
      const response=await fetch(MILLIONER_API+path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({...payload,confirm:true})});
      const text=await response.text();let data;
      try{data=JSON.parse(text)}catch{throw new Error('Сервер цен вернул некорректный ответ')}
      if(!response.ok||data?.ok===false){const error=new Error(data?.error||('HTTP '+response.status));error.status=response.status;error.code=data?.code;error.blocked=data?.blocked;error.skippedDetails=data?.skippedDetails;throw error;}return data;
    };
    try{return await send(captured)}catch(error){
      if(!['PRICE_PROTECTION_CONFIRMATION_REQUIRED','NIGHT_PROTECTION_CONFIRMATION_REQUIRED'].includes(error.code)||!error.blocked?.length)throw error;
      if(!await priceProtectionDialog(captured,error.blocked,scope))return null;
      return send({...captured,overrideProtection:true,overrideRemoteIds:error.blocked.map(row=>String(row.nmId))});
    }
  })();
  priceProtectedRequests.set(key,task);try{return await task}finally{priceProtectedRequests.delete(key)}
}
function showPriceBlockedDetails(rows){
  if(!rows?.length)return;
  showSheet('<h3>Не удалось применить · '+rows.length+'</h3>'+rows.map(row=>'<div class="item"><b>'+pEsc(row.name||row.nmId||row.remoteId)+'</b><div class="muted">'+pEsc(row.reason||row.error)+'</div></div>').join('')+'<button type="button" class="btn full" onclick="closeModal()">Понятно</button>');
}
async function remoteNightSchedule(body){return protectedPriceRequest('/api/market-prices/night-schedule',body,'night');}
function priceNightWeekdays(value){return Array.isArray(value)?value:[1,2,3,4,5,6,7];}
function priceNightDaysLabel(value){const days=priceNightWeekdays(value),names=['Пн','Вт','Ср','Чт','Пт','Сб','Вс'];return days.length===7?'Ежедневно':days.map(day=>names[day-1]).join(', ');}
function priceNightDaysPicker(id,value){
  const selected=priceNightWeekdays(value);
  return '<style>.price-night-days{display:grid;grid-template-columns:repeat(7,minmax(0,1fr));gap:5px}.price-night-day{display:flex;align-items:center;justify-content:center;min-height:42px;border:1px solid #e3e3e3;border-radius:12px;cursor:pointer;font-size:14px;position:relative}.price-night-day:has(input:checked){background:#111;color:#fff;border-color:#111}.price-night-day input{position:absolute;opacity:0;width:1px;height:1px}.price-night-day:focus-within{outline:2px solid #218838;outline-offset:2px}</style><fieldset id="'+id+'" style="border:0;padding:0;margin:10px 0 14px"><legend class="muted" style="margin-bottom:7px">Дни начала · Алматы</legend><div class="price-night-days">'+['Пн','Вт','Ср','Чт','Пт','Сб','Вс'].map((name,i)=>'<label class="price-night-day"><input type="checkbox" value="'+(i+1)+'" '+(selected.includes(i+1)?'checked':'')+' aria-label="'+name+'"><span>'+name+'</span></label>').join('')+'</div><small class="muted">Через полночь — день начала ночи.</small></fieldset>';
}
function readPriceNightWeekdays(id,fallback){const box=document.getElementById(id);return box?[...box.querySelectorAll('input:checked')].map(el=>Number(el.value)):priceNightWeekdays(fallback);}
window.savePriceCardNight=async function(index,enabled){
  const row=activeRows()[Number(index)];
  if(!row||(row.market!=='WB'&&row.market!=='WB2'))return;
  const price=Number(document.getElementById('priceNightCardValue')?.value);
  const box=document.getElementById('priceNightEnabled');
  if(enabled&&!(price>0)){
    if(box)box.checked=false;
    alert('Укажите ночную цену.');
    return;
  }
  const start=String(document.getElementById('priceNightCardStart')?.value||row.nightPriceStart||'04:00'),end=String(document.getElementById('priceNightCardEnd')?.value||row.nightPriceEnd||'06:00');
  const weekdays=readPriceNightWeekdays('priceNightCardDays',row.nightPriceWeekdays);
  if(enabled&&!weekdays.length)return alert('Выберите хотя бы один день недели.');
  try{
    const result=await remoteNightSchedule({market:row.market,remoteIds:[row.remoteId],enabled:Boolean(enabled),start,end,weekdays:weekdays.length?weekdays:priceNightWeekdays(row.nightPriceWeekdays),price:price>0?price:0});
    if(!result){if(box)box.checked=Boolean(row.nightPriceEnabled);return;}
    const schedule=(result.schedules||[]).find(item=>String(item.nmId||'')===String(row.remoteId||''));
    if(!schedule)throw new Error('Расписание не сохранено: товар защищён или недоступен');
    row.nightPriceEnabled=Boolean(schedule.enabled);
    row.nightProtectionOverride=Boolean(schedule.protectionOverride);
    if(schedule){
      row.nightPriceWeekdays=priceNightWeekdays(schedule.weekdays);
      row.nightPriceStart=priceMinuteTime(schedule.startMinute);
      row.nightPriceEnd=priceMinuteTime(schedule.endMinute);
      row.nightPriceTarget=Number(schedule.targetPrice)||null;
      row.nightPricePhase=String(schedule.phase||'');
      row.nightPriceError='';
    }else if(price>0)row.nightPriceTarget=price;
    paintPrices();
    setPriceStatus(enabled?'Ночная цена включена':'Ночной режим выключен','ok');
  }catch(error){
    if(box)box.checked=Boolean(row.nightPriceEnabled);
    if(error.skippedDetails?.length)showPriceBlockedDetails(error.skippedDetails);else alert(priceErrorText(error));
  }
};
window.openPriceNightSchedule=function(){
  if(!priceIsWbMarket())return;
  const ids=[...priceSelection()].filter(Boolean);if(!ids.length)return;
  const selectedRows=activeRows().filter(row=>ids.includes(String(row.remoteId||'')));
  const configured=selectedRows.filter(row=>row.nightPriceEnabled);
  const first=configured[0]||selectedRows[0]||{};
  nightWorkbench={market:priceUi.market,ids:[...ids]};
  const start=String(first.nightPriceStart||'04:00'),end=String(first.nightPriceEnd||'06:00'),price=pNum(first.nightPriceTarget)||'';
  const activeCount=configured.length;
  showSheet('<div class="price-night-sheet"><h3>Ночная цена · '+ids.length+'</h3>'+
    '<div class="muted">Время Алматы · возврат к своей обычной цене</div><div class="two"><div class="field"><label>С</label><input id="priceNightStart" type="time" value="'+pEsc(start)+'"></div>'+
    '<div class="field"><label>До</label><input id="priceNightEnd" type="time" value="'+pEsc(end)+'"></div></div>'+
    priceNightDaysPicker('priceNightDays',first.nightPriceWeekdays)+
    '<div class="field"><label>Ночная цена до скидки, ₽</label><input id="priceNightValue" type="number" min="1" step="1" inputmode="decimal" value="'+pEsc(price)+'"></div>'+
    '<div class="actions"><button type="button" class="btn" onclick="savePriceNightSchedule(false)" '+(activeCount?'':'disabled')+'>Выключить</button>'+
    '<button type="button" class="btn dark" onclick="savePriceNightSchedule(true)">Сохранить</button></div></div>');
};
window.savePriceNightSchedule=async function(enabled){
  const ctx=nightWorkbench;if(!ctx)return;
  const ids=ctx.ids;if(!ids.length)return;
  const start=String(document.getElementById('priceNightStart')?.value||'04:00');
  const end=String(document.getElementById('priceNightEnd')?.value||'06:00');
  const price=Number(document.getElementById('priceNightValue')?.value);
  if(enabled&&(!/^\d{2}:\d{2}$/.test(start)||!/^\d{2}:\d{2}$/.test(end)||start===end))return alert('Укажите корректное время.');
  if(enabled&&!(price>0))return alert('Укажите цену больше 0.');
  const weekdays=readPriceNightWeekdays('priceNightDays');
  if(enabled&&!weekdays.length)return alert('Выберите хотя бы один день недели.');
  try{
    const result=await remoteNightSchedule({market:ctx.market,remoteIds:ids,enabled:Boolean(enabled),start,end,price,...(weekdays.length?{weekdays}:{})});
    if(!result)return;
    const schedules=result.schedules||[],applied=new Set(schedules.map(row=>String(row.nmId)));
    for(const id of applied)priceSelection(ctx.market).delete(id);
    closeModal();bumpPriceEpoch(ctx.market);
    if(priceUi.market===ctx.market){await window.renderPrices(true);setPriceStatus((enabled?'Ночь сохранена':'Ночь выключена')+' · '+applied.size+' · пропущено '+(ids.length-applied.size),'ok');}
    if(result.skippedDetails?.length)showPriceBlockedDetails(result.skippedDetails);
  }catch(error){if(error.skippedDetails?.length)showPriceBlockedDetails(error.skippedDetails);else alert(priceErrorText(error))}
};

window.hidePriceRow=function(index){
  const row=activeRows()[Number(index)],key=priceRowKey(row);if(!row||!key)return;
  const market=String(row.market||priceUi.market),keys=priceHiddenKeys(market);if(!keys.includes(key))keys.push(key);
  priceRememberHidden(market,keys);priceExpanded=null;paintPrices();
  setPriceStatus('Товар скрыт из списка цен.','ok');
};
window.openHiddenPrices=function(){
  const market=priceUi.market,keys=priceHiddenKeys(market),rows=activeRows().filter(row=>priceIsHidden(row,market));
  window.__priceHiddenRows=rows;
  const body=rows.length?rows.map((row,index)=>'<div class="item price-hidden-row"><div class="grow"><div class="name">'+pEsc(row.name||row.sku||'Товар')+'</div><div class="muted">'+pEsc(row.sku&&row.sku!==row.name?('Арт. '+row.sku):row.remoteId||'')+'</div></div><button type="button" class="btn" onclick="restorePriceRow('+index+')">Вернуть</button></div>').join(''):'<div class="empty">Скрытых товаров в текущей загрузке нет.</div>';
  showSheet('<h3>Скрытые · '+pEsc(marketLabel(market))+'</h3>'+body+(keys.length?'<button type="button" class="btn full" onclick="restoreAllPriceRows()">Вернуть все</button>':''));
};
window.restorePriceRow=function(index){
  const row=window.__priceHiddenRows?.[Number(index)],market=priceUi.market,key=priceRowKey(row);if(!key)return;
  priceRememberHidden(market,priceHiddenKeys(market).filter(x=>x!==key));paintPrices();openHiddenPrices();
};
window.restoreAllPriceRows=function(){
  priceRememberHidden(priceUi.market,[]);closeModal();paintPrices();setPriceStatus('Все скрытые товары возвращены.','ok');
};
window.priceRefresh=function(){
  return window.renderPrices(true);
};
window.priceRefreshFromHeader=async function(){
  const button=document.getElementById('syncNowButton');if(button?.disabled)return;
  if(button){button.disabled=true;button.classList.add('sync-now-busy');button.setAttribute('aria-busy','true');}
  try{return await window.priceRefresh();}finally{if(button){button.disabled=false;button.classList.remove('sync-now-busy');button.removeAttribute('aria-busy');}}
};

function inputNumber(id){
  const el=document.getElementById(id),n=Number(el?.value);
  return Number.isFinite(n)?n:NaN;
}
window.openPriceEditor=function(index){
  const row=activeRows()[Number(index)];if(!row||row.error)return;
  const same=priceExpanded&&priceExpanded.market===priceUi.market&&priceExpanded.index===Number(index);
  priceExpanded=same?null:{market:priceUi.market,index:Number(index)};
  paintPrices();
  if(!same&&priceIsWbMarket(row.market))loadPriceProfit(row.market);
  if(!same)setTimeout(()=>document.querySelector('[data-price-row="'+Number(index)+'"] .price-inline-editor input:not([disabled])')?.focus(),0);
};
window.collapsePriceEditor=function(){
  if(!priceExpanded)return;
  priceExpanded=null;paintPrices();
};

async function remotePromoToggle(body){return protectedPriceRequest('/api/market-prices/promo',body,'promo');}
window.togglePricePromo=async function(index,enabled){
  const row=activeRows()[Number(index)];if(!row||(row.market!=='WB'&&row.market!=='WB2'))return;
  const checkbox=document.querySelector('[data-price-row="'+Number(index)+'"] .price-promo-toggle input');
  if(checkbox)checkbox.disabled=true;
  try{
    const result=await remotePromoToggle({market:row.market,remoteId:row.remoteId,enabled:Boolean(enabled)});
    if(!result){paintPrices();return;}
    row.promoEnabled=Boolean(result.enabled);
    if(row.promoStatus!=='participating')row.promoStatus=row.promoEnabled?'idle':'off';
    if(!row.promoEnabled&&row.promoStatus!=='participating'){row.promoName='';row.promoPlanPrice=null;row.promoPlanDiscount=null}
    paintPrices();setPriceStatus(row.promoEnabled?'Акции включены':'Акции выключены','ok');
  }catch(error){
    if(checkbox){checkbox.checked=!enabled;checkbox.disabled=false}
    alert(priceErrorText(error));
  }
};
async function remotePriceUpdate(body){
  const workbench=priceIsWbMarket(body.market);
  if(workbench)body={...body,remoteIds:[body.remoteId],action:'price'};
  const data=await protectedPriceRequest('/api/market-prices/update'+(workbench?'/bulk':''),body,'price');
  if(!data)return null;
  if(workbench&&!data.applied?.length)throw new Error(data.skipped?.[0]?.error||'Изменение не сохранено');
  return data;
}
window.submitPriceEdit=async function(index){
  const row=activeRows()[Number(index)];if(!row)return;
  const button=document.querySelector('[data-price-row="'+Number(index)+'"] .price-inline-editor .btn.dark');if(button){button.disabled=true;button.textContent='Сохраняю…';}
  let stopSaved=false;
  try{
    if(row.market==='Kaspi'){
      const price=inputNumber('priceEditCurrent');
      if(!(price>0))throw new Error('Введите цену больше 0');
      if(typeof requireWarehouseEditReady==='function'&&!requireWarehouseEditReady())return;
      if(!confirm('Изменить цену Kaspi для «'+String(row.name||row.sku)+'» на '+pMoney(price,'KZT')+'?'))return;
      const product=(state.products||[]).find(item=>String(item.id)===String(row.productId));
      if(!product)throw new Error('Товар склада не найден');
      product.kaspiPrice=price;
      save();
      let pushed=true;
      if(typeof pushWarehouseToServer==='function')pushed=(await pushWarehouseToServer())===true;
      row.price=price;row.finalPrice=price;row.source='warehouse';
      priceExpanded=null;paintPrices();
      setPriceStatus(pushed?'Цена Kaspi сохранена · XML обновлён':'Цена Kaspi сохранена локально · сервер ещё синхронизируется',pushed?'ok':'warn');
      return;
    }
    if((row.market==='WB'||row.market==='WB2'||row.market==='WB3')){
      const enteredPrice=row.canEditPrice===false?null:inputNumber('priceEditCurrent');
      const enteredDiscount=inputNumber('priceEditDiscount');
      if(row.canEditPrice!==false&&!(enteredPrice>0))throw new Error('Введите цену больше 0');
      if(!Number.isInteger(enteredDiscount)||enteredDiscount<0||enteredDiscount>99)throw new Error('Скидка должна быть целым числом от 0 до 99');
      const priceChanged=row.canEditPrice!==false&&Math.abs(enteredPrice-pNum(row.price))>0.000001;
      const discountChanged=enteredDiscount!==Math.round(pNum(row.discount));
      const stopSettings=priceStopSettingsFromInput(row);
      if(!priceChanged&&!discountChanged&&!stopSettings){priceExpanded=null;paintPrices();return;}
      const changes=[];
      if(priceChanged)changes.push('цену на '+pMoney(enteredPrice,row.currency));
      if(discountChanged)changes.push('скидку на '+enteredDiscount+'%');
      if(stopSettings)changes.push(stopSettings.enabled?'стоп '+stopSettings.value+'%':'выключение стопа');
      const question='Сохранить для '+marketLabel(row.market)+' '+changes.join(' и ')+'?';
      if(!confirm(question))return;
      const body={market:row.market,remoteId:row.remoteId};
      if(priceChanged)body.price=enteredPrice;
      if(discountChanged)body.discount=enteredDiscount;
      if(stopSettings){
        await writeInlinePromoStop(row,stopSettings);
        stopSaved=true;
        delete document.getElementById('priceStopPercent').dataset.edited;
        const basePrice=Number(document.getElementById('priceStopBase')?.value);
        row.promoStop=stopSettings.enabled?{...stopSettings,basePrice,minPrice:basePrice*(1-stopSettings.value/100)}:{...row.promoStop,enabled:false};
        if(!priceChanged&&!discountChanged){
          priceExpanded=null;paintPrices();setPriceStatus(stopSettings.enabled?'Стоп сохранён':'Стоп выключен','ok');return;
        }
      }
      const result=await remotePriceUpdate(body);
      if(!result){
        if(stopSaved)setPriceStatus('Порог стопа сохранён. Изменение цены не отправлено.','warn');
        return;
      }
      if(priceChanged){row.nightBasePrice=enteredPrice;row.price=enteredPrice;row.priceMax=enteredPrice;row.finalPrice=enteredPrice*(1-enteredDiscount/100);row.finalPriceMax=row.finalPrice}
      if(discountChanged){row.discount=enteredDiscount;if(!priceChanged&&pNum(row.price)>0){row.finalPrice=pNum(row.price)*(1-enteredDiscount/100);row.finalPriceMax=pNum(row.priceMax||row.price)*(1-enteredDiscount/100)}}
      row.syncState='pending';row.syncQueuedAt=Number(result.queuedAt)||Date.now();row.syncSentAt=0;row.syncError='';
      const cached=priceCache.get(row.market);
      if(cached){
        cached.pendingCount=(cached.rows||[]).filter(item=>item.syncState==='pending').length;
        cached.sentCount=(cached.rows||[]).filter(item=>item.syncState==='sent').length;
        cached.nextSyncAt=Number(result.nextSyncAt)||Number(cached.nextSyncAt)||0;
      }
      priceExpanded=null;paintPrices();
      setPriceStatus('Изменение сохранено · ожидает сеанса WB'+(Number(result.nextSyncAt)>Date.now()?' в '+priceTimeLabel(result.nextSyncAt):''),'ok');
      return;
    }
    if(row.market==='Ozon'){
      const price=inputNumber('priceEditCurrent'),oldPrice=inputNumber('priceEditOld');
      if(!(price>0))throw new Error('Введите цену больше 0');
      if(Number.isFinite(oldPrice)&&oldPrice>0&&oldPrice<=price)throw new Error('Цена до скидки должна быть выше текущей цены или 0');
      if(!confirm('Отправить новую цену Ozon для «'+String(row.name||row.sku)+'»?'))return;
      await remotePriceUpdate({market:'Ozon',accountId:row.accountId,sku:row.sku,price,oldPrice:Number.isFinite(oldPrice)?Math.max(0,oldPrice):0,minPrice:row.minPrice,currency:row.currency});
      row.price=price;row.finalPrice=price;row.oldPrice=Number.isFinite(oldPrice)?Math.max(0,oldPrice):0;
      bumpPriceEpoch('Ozon');
      const cached=priceCache.get('Ozon');if(cached){cached.stale=true;cached.fetchedAt=Number(cached.fetchedAt)||Date.now()}
      priceExpanded=null;paintPrices();setPriceStatus('Ozon подтвердил обновление цены. Нажмите ↻ для проверки.','ok');
    }
  }catch(error){
    alert((stopSaved?'Порог стопа сохранён. ':'')+priceErrorText(error));
  }finally{
    if(button&&document.body.contains(button)){button.disabled=false;button.textContent='Сохранить';}
  }
};

window.ozonProtectionRows=()=>activeRows();
window.ozonProtectionSaved=function(items,enabled){
 for(const row of activeRows())if(row.market==='Ozon'&&items.some(x=>x.accountId===row.accountId&&x.sku===row.sku))row.ozonProtection={enabled,price:Number(items.find(x=>x.accountId===row.accountId&&x.sku===row.sku).price),currency:row.currency,status:enabled?'pending':'off',message:'',checkedAt:0};
 paintPrices();
};
window.priceTabRestore=function(){
  setPriceTabs();
  const input=document.getElementById('priceSearch');if(input)input.value=priceUi.q;
};
window.priceTabRestore();
})();
