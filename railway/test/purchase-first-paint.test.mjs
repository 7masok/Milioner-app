import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const html=readFileSync(new URL('../../index.html',import.meta.url),'utf8');
const render=html.slice(html.indexOf('let purchaseWarehouseBootstrapSettled='),html.indexOf('function openCustomPurchaseStatus('));

function fixture(){
  const plan={hidden:false},content={hidden:true},status={textContent:'Загружаем закупки…'},list={};
  const elements={purchaseWarehouseContent:content,purchaseWarehouseStatus:status,purchaseList:list,purchasePlan:plan};
  const calls=[];
  const ctx=vm.createContext({
    warehouseRemoteReady:false,hasCache:true,revision:'cached',state:{purchases:[]},
    document:{getElementById:id=>elements[id],documentElement:{hasAttribute:()=>ctx.hasCache}},
    purchaseShipmentGroups(){calls.push(ctx.revision);return []},
    normalizeName:String,sortPurchaseGroups:rows=>rows,purchaseStatusFilter:'all',purchaseDelayOnly:false,
    fmt:String,isRealPurchase:()=>true,purchaseCartStageSummary:()=>({qty:0,value:0}),
    renderPurchaseWorkflowBar(){calls.push('stages')},renderPurchasePlan(){calls.push('plan')},
  });
  vm.runInContext(render,ctx);
  return {ctx,content,status,list,plan,calls};
}

test('opening purchases waits for the warehouse instead of rendering cached stages',()=>{
  assert.match(html,/<div id="purchaseWarehouseContent" hidden>/);
  const {ctx,content,status,list,calls}=fixture();
  ctx.renderPurchases();
  assert.equal(content.hidden,true);
  assert.equal(status.hidden,false);
  assert.equal(status.textContent,'Загружаем закупки…');
  assert.deepEqual(calls,[]);
  ctx.warehouseRemoteReady=true;
  ctx.revision='confirmed';
  ctx.renderPurchases({listOnly:true});
  assert.equal(content.hidden,false);
  assert.equal(status.hidden,true);
  assert.equal(list.innerHTML,'<div class="empty">Закупок пока нет</div>');
  assert.deepEqual(calls,['confirmed','stages','plan']);
});

test('failed confirmation labels saved purchases or displays retry if there is no cache',()=>{
  for(const hasCache of [true,false]){
    const {ctx,content,status,calls}=fixture();
    ctx.hasCache=hasCache;
    vm.runInContext('purchaseWarehouseBootstrapSettled=true',ctx);
    ctx.renderPurchases();
    assert.equal(content.hidden,!hasCache);
    assert.equal(status.hidden,false);
    assert.match(status.textContent,hasCache?/сохранённые закупки/:/Обновите страницу/);
    assert.deepEqual(calls,hasCache?['cached','stages','plan']:[]);
  }
});

test('collapsed purchases show only the first product and expandable remaining count, including cart and received rows',()=>{
  const {ctx,list,plan}=fixture();
  const rows=[{productId:'a',qty:7,status:'to_forwarder',workflowStageId:'cart',buyTotal:700},
    {productId:'b',qty:19,status:'to_forwarder',workflowStageId:'cart',buyTotal:1900},
    {productId:'c',qty:3,status:'received',remainingQty:1,workflowStageId:'received',buyTotal:300,delivery:60}];
  const groups=[{key:'cart',status:'to_forwarder',rows:rows.slice(0,2)},{key:'received',status:'received',rows:[rows[2]]}];
  const before=JSON.stringify(rows);
  Object.assign(ctx,{warehouseRemoteReady:true,state:{purchases:rows},purchaseShipmentGroups:()=>groups,
    purchaseGroupDelayDays:()=>0,normalizeName:s=>String(s).toLowerCase(),purchaseStatus:x=>x.status,purchaseStageOnRoad:()=>false,
    purchaseWorkflow:()=>[{id:'cart',name:'Корзина'},{id:'received',name:'В продаже'}],purchaseWorkflowStage:x=>x.workflowStageId,
    purchasePage:1,PURCHASE_PAGE_SIZE:20,window:{},purchaseShipmentTotals:g=>({qty:g.rows.reduce((n,x)=>n+x.qty,0)}),
    productNameById:id=>({a:'Модель А',b:'Модель Б',c:'Модель В'}[id]),
    esc:String,purchaseSharedDeliveryButton:()=>'',purchaseCopyAmount:()=>'',expandedPurchaseCards:new Set(),expandedPurchaseProductLists:new Set(),purchaseRowsCartFigures:g=>({qty:g.reduce((n,x)=>n+x.qty,0),value:g.reduce((n,x)=>n+x.buyTotal,0)})});
  const carrierCalls=[];
  const cards=groups.map(()=>({dataset:{},querySelector:()=>null,insertAdjacentHTML(){}}));
  list.querySelectorAll=()=>cards;
  ctx.window.amanShipmentHtml=(key,items,expanded)=>{carrierCalls.push({key,expanded});return '';};
  ctx.renderPurchases();
  assert.deepEqual(carrierCalls.splice(0),[{key:'cart',expanded:false},{key:'received',expanded:false}]);
  assert.match(list.innerHTML,/Модель А<\/b><span class="purchase-collapsed-qty">7 шт\.<\/span>/);
  assert.doesNotMatch(list.innerHTML,/Модель Б/);
  assert.match(list.innerHTML,/purchase-more-items[^>]*>ещё 1 поз. ⌄/);
  assert.match(list.innerHTML,/aria-expanded="false"/);
  assert.match(list.innerHTML,/Модель В<\/b><span class="purchase-collapsed-qty">3 шт\.<\/span><i>продажа/);
  assert.match(list.innerHTML,/26 шт\./);
  const toggle=html.split('\n').find(l=>l.startsWith('function togglePurchaseProductList('));
  vm.runInContext(toggle,ctx);
  assert.match(list.innerHTML,/onclick="event.stopPropagation\(\);togglePurchaseProductList\('cart'\)"/);
  ctx.togglePurchaseProductList('cart');
  assert.equal(ctx.expandedPurchaseCards.size,0);
  assert.deepEqual(carrierCalls.splice(0),[{key:'cart',expanded:false},{key:'received',expanded:false}]);
  assert.match(list.innerHTML,/Модель Б<\/b><span class="purchase-collapsed-qty">19 шт\.<\/span>/);
  assert.match(list.innerHTML,/purchase-more-items[^>]*aria-expanded="true"[^>]*>Свернуть ⌃/);
  assert.doesNotMatch(list.innerHTML,/Изменить поставку|class="purchase-quick-stage"/);
  ctx.togglePurchaseProductList('cart');
  assert.doesNotMatch(list.innerHTML,/Модель Б/);
  assert.deepEqual(carrierCalls.splice(0),[{key:'cart',expanded:false},{key:'received',expanded:false}]);
  ctx.expandedPurchaseCards.add("cart");
  ctx.renderPurchases({listOnly:true});
  assert.deepEqual(carrierCalls.splice(0),[{key:'cart',expanded:true},{key:'received',expanded:false}]);
  list.querySelectorAll=()=>[];
  assert.match(list.innerHTML,/aria-expanded="true"/);
  assert.match(list.innerHTML,/Модель А<\/div>/);
  assert.match(list.innerHTML,/Модель Б<\/div>/);
  const sharedButton=html.slice(html.indexOf('function purchaseSharedDeliveryButton('),html.indexOf('function filterSharedDeliveryPurchases('));
  vm.runInContext(sharedButton,ctx);
  ctx.renderPurchases({listOnly:true});
  const actions=list.innerHTML.match(/<div class="purchase-compact-actions">([\s\S]*?)<\/div>/)?.[1];
  assert.ok(actions);
  assert.match(actions,/openEditPurchaseShipment\('cart'\)[^>]*>Изменить<\/button>/);
  assert.match(actions,/openPurchaseSharedDelivery\('cart'\)[^>]*>Общ. доставка<\/button>/);
  assert.match(actions,/exportPurchasePdf\('saved','cart',this\)[^>]*>PDF<\/button>/);
  assert.equal((actions.match(/<button /g)||[]).length,3);
  // Only the shipment header carries the repeated stage badge.
  const productMarkup=list.innerHTML.match(/<div class="purchase-compact-product">([\s\S]*?)<\/div><\/div><\/div>/)?.[1];
  assert.ok(productMarkup);
  assert.doesNotMatch(productMarkup,/<span class="badge/);
  ctx.window.amanRebindButtonHtml=()=>'<button class="btn aman-rebind-button">Aman Trans</button>';
  ctx.renderPurchases({listOnly:true});
  assert.match(list.innerHTML,/<div class="purchase-compact-actions">[^]*?PDF<\/button><span data-aman-rebind-slot><button class="btn aman-rebind-button">Aman Trans<\/button>/);
  // A partial shipment keeps different row statuses instead of hiding important information.
  rows[1].status='received';rows[1].workflowStageId='received';
  ctx.renderPurchases({listOnly:true});
  assert.match(list.innerHTML,/Частично в продаже/);
  assert.match(list.innerHTML,/Модель Б<\/div><span class="badge ok">В продаже/);
  rows[1].status='to_forwarder';rows[1].workflowStageId='cart';
  const delay={textContent:'',pressed:'',classList:{toggle(){}},setAttribute(name,value){this.pressed=value}};
  const oldGet=ctx.document.getElementById;
  ctx.document.getElementById=id=>id==='purchaseDelayFilter'?delay:oldGet(id);
  ctx.renderPurchases({listOnly:true});
  assert.equal(delay.textContent,'Опаздывают · 0');assert.equal(delay.pressed,'false');
  ctx.purchaseDelayOnly=true;ctx.renderPurchases({listOnly:true});
  assert.equal(delay.textContent,'Опаздывают · 0');assert.equal(delay.pressed,'true');assert.match(list.innerHTML,/Нет опаздывающих поставок/);
  ctx.purchaseGroupDelayDays=g=>g.key==='cart'?3:0;
  ctx.renderPurchases({listOnly:true});
  assert.equal(delay.textContent,'Опаздывают · 1');assert.doesNotMatch(list.innerHTML,/Модель В/);
  ctx.purchaseDelayOnly=false;ctx.purchaseGroupDelayDays=()=>0;ctx.renderPurchases({listOnly:true});
  assert.match(html,/purchase-sort-toolbar .purchase-delay-filter\{display:block/);

  assert.match(html,/purchase-compact-actions\{display:grid;grid-template-columns:minmax\(0,1fr\) minmax\(0,1.22fr\) minmax\(0,.52fr\)/);
  assert.match(list.innerHTML,/Закуп <b>700<\/b>/);
  assert.match(list.innerHTML,/Без дост. <b>100<\/b>\/шт/);

  assert.doesNotMatch(list.innerHTML,/purchase-more-items/);
  ctx.expandedPurchaseCards.clear();
  const get=ctx.document.getElementById;
  ctx.document.getElementById=id=>id==='purchaseSearch'?{value:'Модель Б'}:get(id);
  ctx.renderPurchases({listOnly:true});
  assert.match(list.innerHTML,/Модель А/);
  assert.doesNotMatch(list.innerHTML,/Модель Б/);
  assert.match(list.innerHTML,/совпадение внутри/);
  ctx.expandedPurchaseCards.add('cart');
  ctx.renderPurchases({listOnly:true});
  assert.match(list.innerHTML,/purchase-price-line hit[^>]*><div class="top"><div class="name">Модель Б/);
  assert.equal(plan.hidden,true);
  // Match an actual saved WB size barcode, including on a non-first item.
  vm.runInContext(html.split('\n').find(line=>line.startsWith('function productSearchHaystack(')),ctx);
  ctx.state.products=[{id:'a',name:'Модель А'},{id:'b',name:'Модель Б',wbVariant:{barcode:'2001234567890'}},{id:'c',name:'Модель В',wb2Aliases:['2034567890123']}];
  const input={value:'2001234567890'};ctx.document.getElementById=id=>id==='purchaseSearch'?input:get(id);
  ctx.renderPurchases({listOnly:true});assert.match(list.innerHTML,/purchase-price-line hit[^>]*><div class="top"><div class="name">Модель Б/);
  assert.doesNotMatch(list.innerHTML,/Модель В/);assert.equal(plan.hidden,true);
  input.value='2034567890123';ctx.renderPurchases({listOnly:true});assert.match(list.innerHTML,/Модель В/);assert.doesNotMatch(list.innerHTML,/Модель А/);
  ctx.amanPurchaseTrack=items=>items[0].productId==='a'?'YT7664553369119':'';
  input.value='YT7664553369119';ctx.renderPurchases({listOnly:true});assert.match(list.innerHTML,/Модель А/);assert.doesNotMatch(list.innerHTML,/Модель В/);
  input.value='';ctx.renderPurchases({listOnly:true});assert.equal(plan.hidden,false);assert.match(list.innerHTML,/Модель В/);
  assert.equal(JSON.stringify(rows),before);
});

test('FBO split lots stay in the original shipment but display one product and actual destination, not extra purchases',()=>{
  const {ctx,list}=fixture();
  const quantities=[10,20,10,10,20,10,10,10];
  const rows=quantities.map((qty,i)=>({id:'lot-'+i,shipmentId:'407',productId:'p',qty,buyTotal:qty*600,delivery:qty*85,status:i?'received':'at_warehouse',remainingQty:0}));
  const movements=rows.slice(1).map(x=>({id:'out-'+x.id,type:'FBO Ozon',qty:-x.qty,productId:'p',fifoLots:[{purchaseId:x.id,warehousePurchaseId:'lot-0',qty:x.qty}]}));
  const reservations=[{active:true,source:'FBO',productId:'p',warehouseLots:[{purchaseId:'lot-0',qty:4}]},{active:false,source:'FBO',warehouseLots:[{purchaseId:'lot-0',qty:8}]}];
  const groups=[{key:'407',status:'at_warehouse',rows}];
  Object.assign(ctx,{warehouseRemoteReady:true,state:{purchases:rows,movements,reservations},purchaseShipmentGroups:()=>groups,
    purchaseGroupDelayDays:()=>0,normalizeName:s=>String(s).toLowerCase(),purchaseStatus:x=>x.status,purchaseStageOnRoad:()=>false,
    purchaseWorkflow:()=>[{id:'arrived',name:'Поступило ко мне'}],purchaseWorkflowStage:()=> 'arrived',
    purchasePage:1,PURCHASE_PAGE_SIZE:20,window:{},purchaseShipmentTotals:g=>({qty:g.rows.reduce((n,x)=>n+x.qty,0),buy:g.rows.reduce((n,x)=>n+x.buyTotal,0),delivery:g.rows.reduce((n,x)=>n+x.delivery,0)}),
    productNameById:()=> 'Вольтметр 220',esc:String,purchaseSharedDeliveryButton:()=>'',purchaseCopyAmount:()=>'',expandedPurchaseCards:new Set(),expandedPurchaseProductLists:new Set()});
  list.querySelectorAll=()=>[];
  const before=JSON.stringify(ctx.state);
  ctx.renderPurchases();
  assert.equal((list.innerHTML.match(/Вольтметр 220/g)||[]).length,1);
  assert.match(list.innerHTML,/100 шт\./);
  assert.match(list.innerHTML,/На складе 10 шт\. · Резерв FBO 4 шт\. · Отправлено Ozon FBO 90 шт\./);
  assert.match(list.innerHTML,/Частично отправлено FBO/);
  assert.doesNotMatch(list.innerHTML,/<i>продажа|Частично в продаже|purchase-more-items/);
  ctx.expandedPurchaseCards.add('407');
  ctx.renderPurchases({listOnly:true});
  assert.equal((list.innerHTML.match(/Вольтметр 220/g)||[]).length,1);
  assert.match(list.innerHTML,/1 поз\. · 100 шт\./);
  assert.match(list.innerHTML,/Закупка  <b>60000<\/b> · доставка  <b>8500<\/b>/);
  assert.equal(JSON.stringify(ctx.state),before);
  // Sale-stock FBO consumption is not proof that the original purchase was sent directly from warehouse.
  ctx.state.movements=[{id:'sale-out',type:'FBO Ozon',qty:-20,fifoLots:[{purchaseId:'lot-1',qty:20}]}];
  const display=ctx.purchaseDisplayComposition(rows,ctx.purchaseFboDisplayIndex());
  assert.equal(display[0].displayFbo,0);
  assert.match(display[0].displayDetails,/Введено в продажу 90 шт\./);
  // Different purchase prices stay distinct, even for identical product IDs.
  rows[1].buyTotal+=20;
  assert.equal(ctx.purchaseDisplayComposition(rows,ctx.purchaseFboDisplayIndex()).length,2);
});
