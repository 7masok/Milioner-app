import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const source=readFileSync(new URL('../../stock-alerts-rescue-v1.js',import.meta.url),'utf8');
const lines=source.split('\n');
const html=readFileSync(new URL('../../index.html',import.meta.url),'utf8');
const demandFunctions=html.split('\n').filter(l=>['function purchaseDemandByProduct(', 'function purchaseForecast('].some(prefix=>l.startsWith(prefix))).join('\n');
const activeFunction=lines.find(line=>line.startsWith('function activeAlertsFrom('));
const unreadFunction=lines.find(line=>line.startsWith('function unreadAlertsFrom('));

test('reading a stock alert clears only the unread badge, not the active list',()=>{
  const context={};
  vm.runInNewContext(`${lines.find(line=>line.startsWith('function alertIdentity('))}\n${lines.find(line=>line.startsWith('function isHiddenRecord('))}\n${activeFunction}\n${unreadFunction}`,context);
  const rows=[{p:{id:'a'}},{p:{id:'b'}}];
  const active=context.activeAlertsFrom(rows,{});
  assert.equal(active.length,2);
  assert.equal(context.unreadAlertsFrom(active,{a:{seen:true}}).length,1);
  assert.equal(context.activeAlertsFrom(rows,{a:{dismissed:true}}).length,1);
});

test('stock bell alerts only when sale stock is zero and warehouse stock can be released',()=>{
  const predicate=lines.find(line=>line.startsWith('function shouldAlertWarehouseRelease('));
  const context={};
  vm.runInNewContext(predicate,context);
  assert.equal(context.shouldAlertWarehouseRelease(0,5),true);
  assert.equal(context.shouldAlertWarehouseRelease(1,5),false);
  assert.equal(context.shouldAlertWarehouseRelease(0,0),false);
  assert.doesNotMatch(source,/openStockAlertPurchase/);
  assert.doesNotMatch(source,/>Закупить</);
  assert.match(source,/>Выставить со склада</);
});

function restockFixture(){
 const context={};const start=source.indexOf('function reserveRestockAlerts('),end=source.indexOf('function reserveAlertRows(',start);
 vm.runInNewContext(lines.find(l=>l.startsWith('function safeNum('))+'\n'+source.slice(start,end),context);
 const state={products:[{id:'a',name:'Товар А',stock:0}],reservations:[{id:'r',source:'Kaspi',externalKey:'Kaspi:o:e',productId:'a',qty:2,date:100,active:true}],purchases:[{id:'lot',shipmentId:'ship',productId:'a',qty:5,status:'at_warehouse',warehouseReceivedAt:200}],kaspiOrderFeed:[{orderId:'o',entryId:'e',market:'Kaspi',code:'123',productId:'a',qty:2,creationDate:100}]};
 return {state,build:context.reserveRestockAlerts,context};
}
test('receipt for a waiting reservation creates a separate alert with exact order and quantity without changing stock',()=>{
 const f=restockFixture(),before=structuredClone(f.state),rows=f.build(f.state);assert.equal(rows.length,1);assert.equal(rows[0].kind,'reserve-restock');assert.equal(rows[0].orders[0].code,'123');assert.equal(rows[0].orders[0].orderId,'o');assert.equal(rows[0].orders[0].available,2);assert.deepEqual(f.state,before);
});
test('reminder survives full and partial release, with the same identity so reading it does not re-alert',()=>{
 const f=restockFixture(),id=f.build(f.state)[0].alertId;f.state.products[0].stock=2;f.state.purchases[0].qty=3;f.state.purchases.push({...f.state.purchases[0],id:'released',qty:2,status:'received',receivedAt:250});assert.equal(f.build(f.state)[0].alertId,id);
 f.state.products[0].stock=5;f.state.purchases=[{...f.state.purchases[0],qty:5,status:'received',receivedAt:250}];assert.equal(f.build(f.state)[0].alertId,id);f.state.reservations[0].active=false;assert.equal(f.build(f.state).length,0);
});
test('in-transit purchase, no stock, cancelled reservation and orders created after arrival do not alert',()=>{
 for(const mutate of [s=>s.purchases[0].status='to_me',s=>s.purchases=[],s=>s.reservations[0].active=false,s=>s.reservations[0].date=300]){const f=restockFixture();mutate(f.state);assert.equal(f.build(f.state).length,0)}
 const f=restockFixture();f.context.marketplaceLifecycleStage=()=> 'cancelled';assert.equal(f.build(f.state).length,0);f.context.marketplaceLifecycleStage=()=> 'delivery';assert.equal(f.build(f.state).length,0);
});
test('an already sufficient original stock does not create a restock reminder',()=>{const f=restockFixture();f.state.products[0].stock=20;assert.equal(f.build(f.state).length,0)});
test('a partial arrival allocates scarce units to older reservations and does not promise a complete shipment',()=>{
 const f=restockFixture();f.state.purchases[0].qty=1;f.state.reservations.push({...f.state.reservations[0],id:'r2',externalKey:'Kaspi:o2:e2',date:110});f.state.kaspiOrderFeed.push({market:'Kaspi',orderId:'o2',entryId:'e2',code:'456'});const rows=f.build(f.state);assert.equal(rows[0].orders.length,1);assert.equal(rows[0].orders[0].available,1);assert.equal(rows[0].orders[0].qty,2);assert.equal(rows[0].orders[0].code,'123');
});
test('bundle reservation uses physical component quantities; WB2 is kept as a distinct account',()=>{
 const f=restockFixture();f.state.products.push({id:'bundle',kind:'bundle',name:'Набор',components:[{productId:'a',qty:3}]});f.state.reservations[0]={...f.state.reservations[0],source:'WB2',externalKey:'WB2:o:e',productId:'bundle',qty:1};f.state.wbOrderFeed=[{market:'WB2',orderId:'o',entryId:'e',code:'WB-2'}];const rows=f.build(f.state);assert.equal(rows[0].orders[0].qty,3);assert.equal(rows[0].orders[0].source,'WB2');assert.equal(rows[0].orders[0].bundle,'Набор');
});
test('a new shipment creates a fresh unread identity and two receipts at the same arrival time are summed',()=>{
 const f=restockFixture(),id=f.build(f.state)[0].alertId;f.state.purchases.push({...f.state.purchases[0],id:'lot2',shipmentId:'ship2',warehouseReceivedAt:300});assert.notEqual(f.build(f.state)[0].alertId,id);
 f.state.products[0].stock=10;f.state.purchases[0].status='received';f.state.purchases[1].status='received';f.state.purchases[1].warehouseReceivedAt=200;assert.equal(f.build(f.state).length,1);
});
test('hiding an ordinary warehouse alert does not hide the order reminder for that same product',()=>{
 const ctx={};vm.runInNewContext(lines.find(l=>l.startsWith('function alertIdentity('))+'\n'+lines.find(l=>l.startsWith('function isHiddenRecord('))+'\n'+activeFunction+'\n'+unreadFunction,ctx);const rows=[{p:{id:'a'}},{p:{id:'a'},alertId:'reserve-restock:a:lot'}];assert.equal(ctx.activeAlertsFrom(rows,{a:true}).length,1);assert.equal(ctx.unreadAlertsFrom(rows,{a:true}).length,1);assert.equal(ctx.unreadAlertsFrom(rows,{'reserve-restock:a:lot':true}).length,1);
});

test('same-day receipt uses the recorded arrival time rather than midnight and remains stable when released',()=>{
 const f=restockFixture();f.state.reservations[0].date=150;f.state.purchases[0].warehouseReceivedAt=100;f.state.purchases[0].receiptRecordedAt=200;const rows=f.build(f.state);assert.equal(rows.length,1);f.state.purchases[0].status='received';f.state.purchases[0].receivedAt=300;f.state.products[0].stock=5;assert.equal(f.build(f.state)[0].alertId,rows[0].alertId);
});
test('opening a notification sets exact marketplace, order search and creation-date range without warehouse writes',()=>{
 const start=source.indexOf('window.openRestockedReserveOrder=function'),end=source.indexOf('\n};',start)+3,inputs={orderSearch:{value:''}},snapshot={products:[{id:'a',stock:5}],reservations:[],kaspiOrderFeed:[{market:'Kaspi',orderId:'o',code:'123',creationDate:100}]},before=structuredClone(snapshot);let rendered=0;
 const ctx={window:{},state:snapshot,document:{getElementById:id=>inputs[id],querySelectorAll:()=>[]},closeModal(){},openView(){},normalizeName:s=>String(s).toLowerCase(),orderDateValue:()=> '2026-10-18',renderOrderPeriodControls(){},renderMarketplaceOrders(){rendered++},setTimeout(){},alert(){throw Error('navigation failed')}};
 vm.runInNewContext(source.slice(start,end),ctx);ctx.window.openRestockedReserveOrder('Kaspi','o','123');assert.equal(ctx.selectedOrderMarket,'Kaspi');assert.equal(ctx.orderSearchText,'123');assert.equal(ctx.orderCustomFrom,'2026-10-18');assert.equal(ctx.orderCustomTo,ctx.orderCustomFrom);assert.equal(ctx.unmatchedOrderFilter,false);assert.equal(inputs.orderSearch.value,'123');assert.equal(rendered,1);assert.deepEqual(snapshot,before);
});

test('notification links safely encode apostrophes from shipment names and order codes',()=>{const ctx={};vm.runInNewContext(lines.find(l=>l.startsWith('function encodedAlertArg(')),ctx);assert.equal(ctx.encodedAlertArg("Китай 'поставка'"),encodeURIComponent("Китай 'поставка'").replace(/'/g,'%27'));assert.ok(!ctx.encodedAlertArg("12'3").includes("'"));});

function notificationFixture({shared={},legacy={},reserve=false}={}){
 const stored=new Map([['milioner_warehouse_release_hidden_v1',JSON.stringify(legacy)]]),state={settings:structuredClone(shared),products:[{id:'a',name:"Товар 'А'",stock:0}],purchases:[{id:'lot',productId:'a',qty:3,status:'at_warehouse',warehouseReceivedAt:200}],reservations:reserve?[{id:'r',source:'Kaspi',externalKey:'Kaspi:o:e',productId:'a',qty:1,date:100,active:true}]:[],kaspiOrderFeed:reserve?[{market:'Kaspi',orderId:'o',entryId:'e',code:'123',creationDate:100}]:[]};let sheet='',saves=0;
 const ctx=vm.createContext({window:{},state,warehouseRemoteReady:true,homeOrdersSettled:true,document:{readyState:'loading',addEventListener(){},getElementById:id=>id==='stockAlertStyle'?{}:null,querySelector:()=>null},localStorage:{getItem:key=>stored.get(key)||null,setItem:(key,value)=>stored.set(key,value)},setTimeout(){},setInterval(){},Date,console,prod:id=>state.products.find(p=>p.id===id),stockProducts:()=>state.products,isBundleProduct:()=>false,reserved:p=>state.reservations.filter(r=>r.active&&r.productId===p.id).reduce((n,r)=>n+r.qty,0),productAvailableStock:p=>Math.max(0,p.stock-state.reservations.filter(r=>r.active&&r.productId===p.id).reduce((n,r)=>n+r.qty,0)),purchaseWarehouseQty:x=>x.status==='at_warehouse'?Math.max(0,x.qty-(x.warehouseWrittenOffQty||0)):0,purchaseAtWarehouseQty:id=>state.purchases.filter(r=>r.productId===id&&r.status==='at_warehouse').reduce((n,r)=>n+r.qty,0),showSheet:s=>sheet=s,save:()=>saves++,closeModal(){},requireWarehouseEditReady:()=>true,alert(){assert.fail('the bell must open a recoverable list instead of a browser alert')}});
 Object.assign(ctx,{purchaseCoverDays:()=>state.settings.purchaseCoverDays||37,reportPeriodStart:n=>Date.now()-n*86400000,reportPeriodEnd:()=>Date.now()+1,marketplaceLifecycleStage:(_market,status)=>status==='CANCELLED'?'cancelled':'new',bundleComponents:p=>p?.components||[]});
 vm.runInContext(demandFunctions,ctx);
 vm.runInContext(source.replace(/\}\)\(\);\s*$/,'window.testApi={activeAlerts,hiddenAlertEntries,readHidden};})();'),ctx);
 return{ctx,state,stored,window:ctx.window,get sheet(){return sheet},get saves(){return saves}};
}
test('hiding the last stock alert keeps Hidden accessible, and Restore returns the active reminder without changing stock',()=>{
 const f=notificationFixture(),physical=JSON.stringify({products:f.state.products,purchases:f.state.purchases,reservations:f.state.reservations});f.window.hideStockAlert('a');
 assert.equal(f.window.testApi.activeAlerts().length,0);assert.equal(f.window.testApi.hiddenAlertEntries().length,1);assert.match(f.sheet,/Скрытые · 1/);assert.match(f.sheet,/нет активных предупреждений/);
 f.window.openStockAlerts('hidden');assert.match(f.sheet,/Вернуть/);assert.match(f.sheet,/Товар &#39;А&#39;/);f.window.restoreHiddenStockAlert('a');assert.equal(f.window.testApi.activeAlerts().length,1);assert.equal(f.window.testApi.hiddenAlertEntries().length,0);assert.equal(f.state.settings.warehouseReleaseAlertDismissals.a.dismissed,false);
 assert.equal(JSON.stringify({products:f.state.products,purchases:f.state.purchases,reservations:f.state.reservations}),physical);
});
test('legacy hidden alerts restore on this device and cannot be rehidden by old local storage on another device',()=>{
 const f=notificationFixture({legacy:{a:{dismissed:true,at:1}}});f.window.openStockAlerts();assert.match(f.sheet,/Скрытые · 1/);f.window.restoreHiddenStockAlert('a');assert.equal(f.window.testApi.activeAlerts().length,1);
 const another=notificationFixture({shared:f.state.settings,legacy:{a:{dismissed:true,at:1}}});assert.equal(another.window.testApi.activeAlerts().length,1);assert.equal(another.window.testApi.hiddenAlertEntries().length,0);
});
test('restoring resolved or deleted hidden alerts does not fabricate a new active warning',()=>{
 for(const deleted of [false,true]){const f=notificationFixture({shared:{warehouseReleaseAlertDismissals:{a:{dismissed:true,name:'Старый товар'}}}});f.state.purchases=[];if(deleted)f.state.products=[];f.window.openStockAlerts('hidden');assert.match(f.sheet,/сейчас не требуется/);f.window.restoreHiddenStockAlert('a');assert.equal(f.window.testApi.activeAlerts().length,0);assert.equal(f.window.testApi.hiddenAlertEntries().length,0);assert.match(f.sheet,/Активные · 0/)}
});
test('reserved-restock reminders have their own restorable identity and closed reservations never reappear',()=>{
 const f=notificationFixture({reserve:true}),reminder=f.window.testApi.activeAlerts().find(x=>x.kind==='reserve-restock'),id=reminder.alertId;f.window.hideReserveRestockAlert(encodeURIComponent(id));assert.equal(f.window.testApi.hiddenAlertEntries()[0].id,id);assert.match(f.sheet,/Скрытые · 1/);
 f.window.restoreHiddenStockAlert(encodeURIComponent(id));assert.ok(f.window.testApi.activeAlerts().some(x=>x.alertId===id));f.window.hideReserveRestockAlert(encodeURIComponent(id));f.state.reservations[0].active=false;f.window.restoreHiddenStockAlert(encodeURIComponent(id));assert.ok(f.window.testApi.activeAlerts().every(x=>x.kind!=='reserve-restock'));
});

test('Новые предупреждения выше прежних после просмотра, заголовок выбирает товар',()=>{
 const f=notificationFixture();
 f.state.settings.warehouseReleaseAlertAcknowledged={a:{seen:true,at:100}};
 f.state.products.push({id:'z',name:'Яблоко',stock:0});
 f.state.purchases.push({id:'lot2',productId:'z',qty:4,status:'at_warehouse'});
 for(let i=0;i<2;i++){
  f.window.openStockAlerts();
  assert.ok(f.sheet.indexOf('data-release-id="z"')>=0);
  assert.ok(f.sheet.indexOf('data-release-id="z"')<f.sheet.indexOf('data-release-id="a"'));
  assert.match(f.sheet,/class="release-title"><input[^>]+><span>Яблоко<\/span><\/label>/);
  assert.match(f.sheet,/На складе <b>4 шт/);
  assert.doesNotMatch(f.sheet,/Товар закончился в продаже/);
 }
});

function weekFixture(){
 const f=notificationFixture();
 f.ctx.marketplaceLifecycleStage=(m,status)=>status==='CANCELLED'?'cancelled':'new';
 f.ctx.purchaseWarehouseQty=x=>x.status==='at_warehouse'?x.qty-(x.warehouseWrittenOffQty||0):0;
 const order={productId:'a',creationDate:Date.now()-60000,qty:5};
 f.state.products[0].stock=3;
 f.state.reservations=[{productId:'a',qty:1,active:true}];
 f.state.purchases=[{productId:'a',status:'at_warehouse',qty:3,warehouseWrittenOffQty:1},{productId:'a',status:'to_me',qty:99}];
 f.state.kaspiOrderFeed=[order,{...order,status:'CANCELLED',qty:50},{...order,creationDate:Date.now()-8*86400000,qty:10},{...order,creationDate:Date.now()-38*86400000,qty:80}];
 f.state.wbOrderFeed=[{...order,market:'WB2'}];
 return f;
}
test('recount uses the purchase planning period, including orders older than seven days, and projects seven days',()=>{
 const f=weekFixture();f.state.products[0].stock=5;
 f.window.openStockAlerts('recount');
 assert.match(f.sheet,/Пересчёт · 0/);
 f.state.ozonOrderFeed=[{market:'Ozon',productId:'a',qty:17,creationDate:Date.now()-500}];
 f.window.openStockAlerts('recount');
 assert.match(f.sheet,/Пересчёт · 1/);
 assert.match(f.sheet,/4 дн\./);
 assert.match(f.sheet,/Свободно <b>4 шт/);
 assert.match(f.sheet,/Нужно на 7 дн\. <b>7 шт/);
 assert.match(f.sheet,/Не хватает <b>3 шт/);
 assert.match(f.sheet,/Посчитал/);
 assert.doesNotMatch(f.sheet,/Выставить со склада/);
});
test('37-day purchase rate matches the screenshot and changes with the configured period, not the last week',()=>{
 const f=weekFixture(),now=Date.now();
 f.state.products[0].stock=47;f.state.reservations=[{productId:'a',qty:13,active:true}];f.state.purchases=[];f.state.wbOrderFeed=[];f.state.kaspiOrderFeed=[{productId:'a',qty:45,creationDate:now-86400000},{productId:'a',qty:66,creationDate:now-15*86400000}];
 const forecast=f.ctx.purchaseForecast(f.state.products[0],f.ctx.purchaseDemandByProduct(37),37);
 assert.equal(forecast.daily,3);assert.equal(forecast.required(7),21);assert.equal(forecast.stockDays(34).toFixed(1),'11.3');
 f.window.openStockAlerts('recount');assert.match(f.sheet,/Пересчёт · 0/);
 f.state.products[0].stock=30;f.window.openStockAlerts('recount');assert.match(f.sheet,/Нужно на 7 дн\. <b>21 шт/);
 assert.match(f.sheet,/5,7 дн\./);
 f.state.settings.purchaseCoverDays=25;f.window.openStockAlerts('recount');assert.match(f.sheet,/Нужно на 7 дн\. <b>32 шт/);
});
test('a product without orders this week still has a nonzero seven-day requirement from procurement history',()=>{
 const f=weekFixture(),now=Date.now();f.state.products[0].stock=4;f.state.reservations=[];f.state.purchases=[];f.state.wbOrderFeed=[];f.state.kaspiOrderFeed=[{productId:'a',qty:37,creationDate:now-20*86400000}];
 f.window.openStockAlerts('recount');assert.match(f.sheet,/Пересчёт · 1/);assert.match(f.sheet,/Нужно на 7 дн\. <b>7 шт/);assert.match(f.sheet,/Не хватает <b>3 шт/);
});
test('stock of 0 through 3 requires recount even without recent orders; reservations count but unreleased warehouse stock and in-transit units never suppress recount',()=>{
 const f=weekFixture();
 f.state.products=[{id:'zero',name:'Ноль',stock:0},{id:'one',name:'Один',stock:1},{id:'two',name:'Два',stock:2},{id:'three',name:'Три',stock:4},{id:'four',name:'Четыре',stock:4},{id:'warehouse',name:'На складе есть',stock:1}];
 f.state.kaspiOrderFeed=[];f.state.wbOrderFeed=[];f.state.ozonOrderFeed=[];
 f.state.purchases=[{productId:'warehouse',status:'at_warehouse',qty:3},{productId:'one',status:'to_me',qty:90}];
 f.state.reservations=[{productId:'three',qty:1,active:true}];
 f.window.openStockAlerts('recount');
 assert.match(f.sheet,/Пересчёт · 5/);
 for(const name of ['Ноль','Один','Два','Три','На складе есть'])assert.match(f.sheet,new RegExp(name));
 assert.doesNotMatch(f.sheet,/Четыре|Infinity|∞|NaN|Не хватает <b>-/);
 assert.match(f.sheet,/Не хватает <b>0 шт/);
 f.window.confirmWeekCount('three',4,0,1);
 assert.match(f.sheet,/Пересчёт · 4/);
 // A stock snapshot fluctuation without an actual purchase does not erase the count.
 f.state.products[3].stock=5;
 f.window.openStockAlerts('recount');
 f.state.products[3].stock=4;f.window.openStockAlerts('recount');
 assert.match(f.sheet,/Пересчёт · 4/);
});
test('all physical warehouse placements are eligible independently of visible catalog and store filters',()=>{
 const f=weekFixture();f.state.products=[{id:'a',name:'Товар А',stock:1},{id:'inferno:b',name:'Товар Б',stock:2},{id:'c',name:'Товар В',stock:3,stockWarehouseKey:'loc-extra'},{id:'group',name:'Группа размеров',stock:0,kind:'variant-group'},{id:'disabled',name:'Отключён',stock:0,stockWarehouseDisabled:true}];
 f.state.reservations=[];f.state.purchases=[];f.state.kaspiOrderFeed=[];f.state.wbOrderFeed=[];f.state.ozonOrderFeed=[];
 f.ctx.stockProducts=()=>[f.state.products[0]];
 f.ctx.productWarehouses=()=>[{key:'main',name:'Основной'},{key:'inferno',name:'Инферно'},{key:'loc-extra',name:'Запасной'}];
 f.ctx.warehousePlacementActive=p=>!p.stockWarehouseDisabled;
 f.window.openStockAlerts('recount');
 assert.match(f.sheet,/Пересчёт · 3/);assert.match(f.sheet,/Все склады · 3/);assert.match(f.sheet,/Запасной · 1/);
 for(const name of ['Товар А','Товар Б','Товар В'])assert.match(f.sheet,new RegExp(name));assert.doesNotMatch(f.sheet,/Группа размеров|Отключён/);
 f.window.setRecountWarehouse('inferno');assert.match(f.sheet,/Товар Б/);assert.doesNotMatch(f.sheet,/Товар А|Товар В/);
 f.window.confirmWeekCount('inferno%3Ab',2,0,0);assert.match(f.sheet,/Нет товаров для пересчёта/);assert.match(f.sheet,/Пересчёт · 2/);
 f.window.openStockAlerts('recount-history');assert.match(f.sheet,/Товар Б/);
 f.window.setRecountWarehouse('main','recount-history');assert.doesNotMatch(f.sheet,/Товар Б/);
 f.window.setRecountWarehouse('all');assert.match(f.sheet,/Товар А/);assert.match(f.sheet,/Товар В/);assert.doesNotMatch(f.sheet,/Товар Б/);
});
test('a confirmed shortage remains counted through ordinary sales, reserves, rising need, zero and new days',()=>{
 const f=weekFixture(),now=Date.now();
 f.state.purchases=[];f.state.reservations=[];f.state.kaspiOrderFeed=[];f.state.wbOrderFeed=[];f.state.ozonOrderFeed=[];f.state.products[0].stock=3;
 f.window.confirmWeekCount('a',3,0,0);assert.match(f.sheet,/Пересчёт · 0/);
 const mark=structuredClone(f.state.settings.warehouseWeekCounts.a);
 f.state.products[0].stock=2;f.window.openStockAlerts('recount');assert.match(f.sheet,/Пересчёт · 0/);
 f.state.kaspiOrderFeed=[{productId:'a',qty:37,creationDate:now-1000}];
 f.state.reservations=[{productId:'a',qty:1,active:true}];f.window.openStockAlerts('recount');assert.match(f.sheet,/Пересчёт · 0/);
 f.state.products[0].stock=0;f.window.openStockAlerts('recount');assert.match(f.sheet,/Пересчёт · 0/);
 for(const offset of [86400000,8*86400000]){
  f.ctx.Date=class extends Date{static now(){return now+offset}};
  f.window.openStockAlerts('recount');assert.match(f.sheet,/Пересчёт · 0/);
  assert.deepEqual(structuredClone(f.state.settings.warehouseWeekCounts.a),mark);
 }
 assert.match(f.sheet,/История за 7 дней · 0/);
});
test('the screenshot case stays counted after two further sales with the same reserve',()=>{
 const f=weekFixture(),now=Date.now();
 f.state.products[0].stock=13;f.state.purchases=[];f.state.reservations=[{productId:'a',qty:2,active:true}];
 f.state.wbOrderFeed=[];f.state.ozonOrderFeed=[];f.state.kaspiOrderFeed=[{productId:'a',qty:60,creationDate:now-1000}];
 f.window.openStockAlerts('recount');assert.match(f.sheet,/Нужно на 7 дн\. <b>12 шт/);
 f.window.confirmWeekCount('a',13,0,2);assert.match(f.sheet,/Пересчёт · 0/);
 f.state.products[0].stock=11;f.ctx.Date=class extends Date{static now(){return now+86400000}};
 f.window.openStockAlerts('recount');assert.match(f.sheet,/Пересчёт · 0/);assert.match(f.sheet,/История за 7 дней · 1/);
});
test('higher stock without a recorded purchase and later stockout do not start a new recount cycle',()=>{
 const f=weekFixture();
 f.state.products[0].stock=2;
 const physical=()=>JSON.stringify([f.state.products,f.state.purchases,f.state.reservations]);
 const before=physical();
 f.window.confirmWeekCount('a',2,2,1);
 assert.equal(physical(),before);
 assert.match(f.sheet,/Пересчёт · 0/);
 f.state.products[0].stock=5;
 f.window.openStockAlerts('recount');
 assert.ok(f.state.settings.warehouseWeekCounts.a);
 f.state.products[0].stock=0;f.state.purchases=[{productId:'a',status:'at_warehouse',qty:150}];
 f.window.openStockAlerts('recount');
 assert.match(f.sheet,/Пересчёт · 0/);
 f.state.products[0].stock=0;
 f.state.purchases=[];
 f.window.openStockAlerts('recount');
 assert.match(f.sheet,/Пересчёт · 0/);
 f.window.resetWeekCounts();
 assert.match(f.sheet,/Пересчёт · 1/);
});
test('reset restores all current zero/low-stock checks and restarts visible history without deleting inventory or other notifications',()=>{
 const f=weekFixture(),now=Date.now();
 f.state.products[0].stock=2;
 f.state.products.push({id:'b',name:'Нулевой запас',stock:0},{id:'c',name:'Запас достаточный',stock:10},{id:'d',name:'Без заказов',stock:0});
 f.state.kaspiOrderFeed.push({productId:'b',creationDate:now-60000,qty:5},{productId:'c',creationDate:now-60000,qty:2});
 f.state.settings.warehouseWeekCounts={a:{name:'Товар А',at:now-3000,free:3,book:2,reserve:1,warehouse:2},b:{name:'Нулевой запас',at:now-2000,free:0},c:{name:'Запас достаточный',at:now-1000,free:1},d:{name:'Без заказов',at:now-3000,free:0}};
 f.state.settings.warehouseReleaseAlertDismissals={x:{dismissed:true,at:1}};
 f.state.settings.packagingExample={enabled:true};
 f.state.movements=[{id:'audit',type:'инвентаризация',productId:'a',date:now-200,qty:1,extra:'было 1, стало 2'}];
 const physical=()=>JSON.stringify([f.state.products,f.state.purchases,f.state.reservations,f.state.movements]);
 const before=physical();
 f.window.openStockAlerts('recount');
 assert.match(f.sheet,/Пересчёт · 0/);
 assert.match(f.sheet,/onclick="resetWeekCounts\(\)">Сброс/);
 assert.match(f.sheet,/История за 7 дней · 5/);
 f.window.resetWeekCounts();
 assert.equal(physical(),before);
 assert.equal(Object.keys(f.state.settings.warehouseWeekCounts).length,0);
 assert.match(f.sheet,/Пересчёт · 3/);
 assert.match(f.sheet,/Нулевой запас/);
 assert.match(f.sheet,/Нет запаса/);
 assert.match(f.sheet,/Не хватает <b>1 шт/);
 assert.doesNotMatch(f.sheet,/Запас достаточный/);
 assert.match(f.sheet,/Без заказов/);
 assert.match(f.sheet,/История за 7 дней · 0/);
 assert.equal(f.state.settings.warehouseReleaseAlertDismissals.x.dismissed,true);
 assert.equal(f.state.settings.packagingExample.enabled,true);
 // Old confirmations can reappear after a stale snapshot arrives from another device.
 f.state.settings.warehouseWeekCounts.b={name:'Нулевой запас',at:now-2000,free:0};
 f.window.openStockAlerts('recount');
 assert.match(f.sheet,/Пересчёт · 3/);
 assert.equal(f.state.settings.warehouseWeekCounts.b,undefined);
 // Fresh acknowledgements work again and old entries remain hidden after stale sync.
 assert.match(f.sheet,/История за 7 дней · 0/);
 f.window.confirmWeekCount('b',0,0,0);
 assert.match(f.sheet,/Пересчёт · 2/);
 assert.match(f.sheet,/История за 7 дней · 1/);
 f.window.resetWeekCounts();
 assert.match(f.sheet,/Пересчёт · 3/);
 assert.match(f.sheet,/История за 7 дней · 0/);
 assert.equal(physical(),before);
 f.window.openStockAlerts('recount-history');
 assert.doesNotMatch(f.sheet,/onclick="resetWeekCounts/);
 assert.doesNotMatch(f.sheet,/Посчитал · без изменения остатка/);
 assert.doesNotMatch(f.sheet,/было 1/);
 assert.equal(f.state.movements[0].id,'audit');
});
test('new inventory events start the next history and an older snapshot cannot restore a reset',()=>{
 const f=weekFixture(),now=Date.now();
 f.state.movements=[{id:'old',type:'инвентаризация',productId:'a',date:now-1000,qty:1,extra:'было 1, стало 2'}];
 f.window.resetWeekCounts();
 const cutoff=f.state.settings.warehouseCountHistoryResetAt;
 f.ctx.id=()=> 'after-reset';
 f.window.recordWarehouseCountMatch(f.state.products[0],2);
 f.window.openStockAlerts('recount-history');
 assert.match(f.sheet,/2 → 2 шт/);
 assert.doesNotMatch(f.sheet,/1 → 2 шт/);
 const merge=html.split('\n').find(l=>l.startsWith('function mergeWarehouseSnapshots('));
 const c=vm.createContext({WAREHOUSE_ARRAY_FIELDS:[],normalizeWarehouseSnapshot:s=>s,mergeWbLinkInvalidations:()=>[],mergeObject3:(_b,r,l)=>({...r,...l})});
 vm.runInContext(merge,c);
 const snapshot=settings=>({settings,products:[],kaspiBaselineAt:null});
 const result=c.mergeWarehouseSnapshots(snapshot({warehouseCountHistoryResetAt:cutoff-2}),snapshot({warehouseCountHistoryResetAt:cutoff}),snapshot({warehouseCountHistoryResetAt:cutoff-1}));
 assert.equal(result.settings.warehouseCountHistoryResetAt,cutoff);
 assert.equal(f.state.movements.length,1);
});
test('reset is safe until the warehouse and order snapshots are ready',()=>{
 const f=weekFixture(),legacy={a:{at:Date.now()-1000,free:3}};
 f.state.settings.warehouseWeekCounts=legacy;
 for(const key of ['warehouseRemoteReady','homeOrdersSettled']){
  f.ctx[key]=false;const saves=f.saves;
  f.window.resetWeekCounts();
  assert.equal(f.saves,saves);assert.equal(f.state.settings.warehouseWeekCounts,legacy);
  f.ctx[key]=true;
 }
 f.ctx.requireWarehouseEditReady=()=>false;
 f.window.resetWeekCounts();
 assert.equal(f.state.settings.warehouseWeekCounts,legacy);
 assert.equal(f.state.settings.warehouseWeekCountsResetAt,undefined);
});

test('week history retains acknowledgement after recovery, does not change stock, and ignores a repeated tap',()=>{
 const f=weekFixture();f.state.products[0].stock=2;
 const physical=JSON.stringify([f.state.products,f.state.purchases,f.state.reservations]);
 f.window.confirmWeekCount('a',2,2,1);
 f.window.confirmWeekCount('a',2,2,1);
 assert.equal(JSON.stringify([f.state.products,f.state.purchases,f.state.reservations]),physical);
 assert.equal(Object.keys(f.state.settings.warehouseCountHistory).length,1);
 f.window.openStockAlerts('recount');assert.match(f.sheet,/История за 7 дней · 1/);
 f.state.products[0].stock=8;f.window.openStockAlerts('recount');
 assert.ok(f.state.settings.warehouseWeekCounts.a);
 f.window.openStockAlerts('recount-history');
 assert.match(f.sheet,/Посчитал · без изменения остатка/);
 assert.match(f.sheet,/Товар &#39;А&#39;/);
 assert.match(f.sheet,/По учёту 2 · на складе 2 · резерв 1 · Свободно 1 шт/);
 assert.match(f.sheet,/К пересчёту/);
});
test('history includes retained old acknowledgements, deduplicated real inventory and no-change warehouse counts',()=>{
 const f=weekFixture(),now=Date.now();
 f.state.settings.warehouseWeekCounts={a:{at:now-1000,free:4},expired:{at:now-8*86400000,free:9}};
 f.state.movements=[
 {id:'old',type:'инвентаризация',productId:'a',date:now-8*86400000,qty:1,extra:'было 1, стало 2'},
 {id:'sale',type:'инвентаризация',productId:'a',date:now-2000,qty:2,extra:'было 3, стало 5'},
 {id:'wh',type:'инвентаризация',productId:'a',date:now-500,qty:-1,stockScope:'at_warehouse',stockBalance:{before:5,after:4}},
 {id:'other',type:'приход',productId:'a',date:now,qty:8}];
 f.state.movements.push({...f.state.movements[2]});
 f.ctx.id=()=> 'match1';
 f.window.recordWarehouseCountMatch(f.state.products[0],2);
 f.ctx.warehouseLastCloudSnapshot={movements:[f.state.movements[1]],settings:{warehouseWeekCounts:{a:f.state.settings.warehouseWeekCounts.a}}};
 f.window.openStockAlerts('recount-history');
 assert.match(f.sheet,/3 → 5 шт\. · \+2 шт\./);
 assert.equal((f.sheet.match(/5 → 4 шт/g)||[]).length,1);
 assert.match(f.sheet,/2 → 2 шт\. · 0 шт\./);
 assert.match(f.sheet,/Свободно 4 шт/);
 assert.match(f.sheet,/ожидает сохранения/);
 assert.doesNotMatch(f.sheet,/1 → 2 шт/);
 assert.doesNotMatch(f.sheet,/Свободно 9 шт/);
 assert.equal((f.sheet.match(/class="item count-history-card"/g)||[]).length,4);
});

test('recount inventory stays in notification sheet and returns to recount after confirmation, without navigating',()=>{
 const f=weekFixture();let modalOpen=true,inventory=false,rendered=0,opened=[];
 const button={isConnected:true},sheet={dataset:{},contains:b=>b===button};
 const previousGet=f.ctx.document.getElementById;
 f.ctx.document.getElementById=id=>id==='sheet'?sheet:id==='modal'?{classList:{contains:()=>modalOpen}}:id==='sizeInventorySave'&&inventory?button:previousGet(id);
 f.ctx.inventoryForm=(pid,scope)=>{opened.push([pid,scope]);inventory=true;return 'Инвентаризация'}; f.ctx.openModal=()=>assert.fail('automatic default scope must not be used');
 f.ctx.openView=()=>assert.fail('must not navigate away from the original tab');
 f.ctx.render=()=>{rendered++};
 f.state.products[0].stock=2;
 f.window.openStockAlerts('recount');
 assert.equal(sheet.dataset.stockAlertPinned,'1');
 f.window.openStockAlertProduct('a','recount');
 assert.deepEqual(opened,[['a','sale']]);assert.equal(sheet.dataset.stockAlertInventoryReturn,'recount');
 assert.equal(f.window.finishStockAlertInventory(button),true);
 assert.equal(rendered,1);assert.match(f.sheet,/Пересчёт · 1/);assert.equal(sheet.dataset.stockAlertPinned,'1');
 assert.equal(sheet.dataset.stockAlertInventoryReturn,undefined);
 f.window.openStockAlertProduct('a','active');assert.deepEqual(opened.at(-1),['a','sale']);
 f.window.openStockAlertProduct('a','recount');modalOpen=false;
 assert.equal(f.window.finishStockAlertInventory(button),false);assert.equal(rendered,1);
});

test('packaging has an independent notification tab and opening it does not acknowledge other notices',()=>{
 const f=notificationFixture();
 f.window.packagingAlertRows=()=>[{p:{id:'pack'},low:true,acknowledged:false}];
 f.window.packagingAlertPanel=()=>'<button>Ок</button>';
 f.window.openStockAlerts('packaging');
 assert.match(f.sheet,/Упаковка · 1/);
 assert.match(f.sheet,/<button>Ок<\/button>/);
 assert.doesNotMatch(f.sheet,/Выставить со склада/);
 assert.equal(f.saves,0);
 assert.equal(f.state.settings.warehouseReleaseAlertAcknowledged,undefined);
});

test('recount sort renders date, name and available quantity in both directions without changing stock',()=>{
 const f=weekFixture(),now=Date.now(),key='milioner_recount_first_seen_v1';
 f.state.products=[{id:'a',name:'Яблоко',stock:1},{id:'inferno:b',name:'Банан',stock:3},{id:'c',name:'Абрикос',stock:2}];
 f.state.reservations=[{productId:'c',qty:2,active:true}];f.state.purchases=[];f.state.kaspiOrderFeed=[];f.state.wbOrderFeed=[];f.state.ozonOrderFeed=[];
 f.stored.set(key,JSON.stringify({'recount:a:low':now-1000,'recount:inferno:b:low':now-3000,'recount:c:zero':now-2000}));
 f.window.openStockAlerts('recount');
 const order=(...names)=>{const indexes=names.map(name=>f.sheet.indexOf(name));assert.ok(indexes.every((x,i)=>x>=0&&(!i||x>indexes[i-1])),f.sheet)};
 const before=JSON.stringify(f.state),saves=f.saves;
 assert.match(f.sheet,/По дате/);assert.match(f.sheet,/По алфавиту/);assert.match(f.sheet,/По количеству \(свободно\)/);
 order('Яблоко','Абрикос','Банан');f.window.toggleRecountSortDirection();order('Банан','Абрикос','Яблоко');
 f.window.setRecountSort('name');order('Абрикос','Банан','Яблоко');f.window.toggleRecountSortDirection();order('Яблоко','Банан','Абрикос');
 f.window.setRecountSort('qty');order('Абрикос','Яблоко','Банан');f.window.toggleRecountSortDirection();order('Банан','Яблоко','Абрикос');
 assert.equal(JSON.stringify(f.state),before);assert.equal(f.saves,saves);
 f.window.setRecountWarehouse('main');order('Яблоко','Абрикос');assert.doesNotMatch(f.sheet,/Банан/);
 f.window.openStockAlerts('recount-history');assert.doesNotMatch(f.sheet,/count-sort-tools/);
 f.window.setRecountWarehouse('all');order('Банан','Яблоко','Абрикос');
 assert.match(f.sheet,/value="qty" selected/);
 assert.equal(JSON.parse(f.stored.get('milioner_recount_sort_v1')).direction,'desc');
});

test('recount date keeps first observed time, removes resolved alerts and records a new shortage',()=>{
 const f=weekFixture(),now=Date.now(),key='milioner_recount_first_seen_v1';
 f.state.products=[{id:'a',name:'А',stock:1},{id:'b',name:'Б',stock:5}];
 f.state.reservations=[];f.state.purchases=[];f.state.kaspiOrderFeed=[];f.state.wbOrderFeed=[];f.state.ozonOrderFeed=[];
 f.stored.set(key,JSON.stringify({'recount:a:low':now-60000}));
 f.window.openStockAlerts('recount');
 assert.equal(JSON.parse(f.stored.get(key))['recount:a:low'],now-60000);
 f.state.products[1].stock=2;f.window.openStockAlerts('recount');
 const times=JSON.parse(f.stored.get(key));assert.ok(times['recount:b:low']>=now);assert.equal(times['recount:a:low'],now-60000);
 f.state.products[0].stock=5;f.window.openStockAlerts('recount');assert.equal(JSON.parse(f.stored.get(key))['recount:a:low'],undefined);
 f.state.products[0].stock=1;f.window.openStockAlerts('recount');assert.ok(JSON.parse(f.stored.get(key))['recount:a:low']>=now);
});

test('recount and its history share a search by name, article or barcode without changing warehouse filters',()=>{
 const f=weekFixture(),now=Date.now();
 f.state.products=[{id:'a',name:'Ёлка зелёная',stock:2,wb:'SKU-100',barcode:'123456789'},{id:'inferno:b',name:'Синяя Ёлка',stock:1,wb:'SKU-200'}, {id:'c',name:'Другой товар',stock:1}];
 f.state.reservations=[];f.state.purchases=[];f.state.kaspiOrderFeed=[];f.state.wbOrderFeed=[];f.state.ozonOrderFeed=[];
 f.state.settings.warehouseCountHistory={
  old:{kind:'inventory',productId:'a',name:'Старое название',at:now-1000,warehouseKey:'main',scope:'sale',before:2,after:2},
  gone:{kind:'inventory',productId:'gone',name:'Удалённый товар',at:now-2000,warehouseKey:'main',scope:'sale',before:1,after:0},
  other:{kind:'inventory',productId:'inferno:b',name:'Синяя Ёлка',at:now-3000,warehouseKey:'inferno',scope:'sale',before:1,after:1}
 };
 f.window.openStockAlerts('recount');
 assert.match(f.sheet,/id="countSearch"/);assert.match(f.sheet,/Очистить поиск/);
 const saves=f.saves,before=JSON.stringify(f.state);
 const rows=[{dataset:{countSearch:'елка зеленая sku-100 123456789'}},{dataset:{countSearch:'синяя елка sku-200'}},{dataset:{countSearch:'другой товар'}}],empty={},input={value:'ЕЛКА зеленая'};
 const sheet={querySelectorAll:()=>rows,dataset:{}};f.ctx.document.getElementById=id=>id==='sheet'?sheet:id==='countSearchEmpty'?empty:id==='countSearch'?input:id==='stockAlertStyle'?{}:null;
 const initial=f.sheet;
 f.window.filterRecountSearch(input.value);assert.deepEqual(rows.map(x=>x.hidden),[false,true,true]);assert.equal(empty.hidden,true);assert.equal(f.sheet,initial);
 f.window.filterRecountSearch('SKU-200');assert.deepEqual(rows.map(x=>x.hidden),[true,false,true]);
 f.window.filterRecountSearch('123456789');assert.deepEqual(rows.map(x=>x.hidden),[false,true,true]);
 f.window.filterRecountSearch('нет совпадений');assert.equal(empty.hidden,false);
 f.window.clearRecountSearch();assert.equal(input.value,'');assert.deepEqual(rows.map(x=>x.hidden),[false,false,false]);assert.equal(f.saves,saves);assert.equal(JSON.stringify(f.state),before);
 f.window.filterRecountSearch('123456789');f.window.openStockAlerts('recount-history');
 assert.match(f.sheet,/value="123456789"/);assert.match(f.sheet,/data-count-search="старое название елка зеленая[^"]*123456789"/);
 assert.match(f.sheet,/data-count-search="удаленный товар" hidden/);
 assert.match(f.sheet,/data-count-search="синяя елка[^"]*" hidden/);
 f.window.filterRecountSearch('удалённый');f.window.openStockAlerts('recount-history');assert.match(f.sheet,/data-count-search="удаленный товар"><div/);
 f.window.setRecountWarehouse('inferno','recount-history');assert.doesNotMatch(f.sheet,/старое название|удаленный товар/i);assert.match(f.sheet,/id="countSearchEmpty">Товары не найдены/);
 f.window.openStockAlerts('active');assert.doesNotMatch(f.sheet,/id="countSearch"/);
});

test('history Edit opens current inventory in the recorded scope and returns to the history without altering the old event',()=>{
 const f=weekFixture(),now=Date.now();f.state.products[0].stock=6;f.state.reservations=[];f.state.purchases=[];f.state.kaspiOrderFeed=[];f.state.wbOrderFeed=[];f.state.ozonOrderFeed=[];
 f.state.settings.warehouseCountHistory={
  sale:{kind:'inventory',productId:'a',name:'Товар на продаже',at:now-1,warehouseKey:'main',scope:'sale',before:2,after:3},
  storage:{kind:'inventory',productId:'a',name:'Товар на складе',at:now-2,warehouseKey:'main',scope:'at_warehouse',before:1,after:1},
  wrong:{kind:'inventory',productId:'a',name:'Другое размещение',at:now-3,warehouseKey:'inferno',scope:'sale',before:1,after:0},
  deleted:{kind:'inventory',productId:'deleted',name:'Удалённый товар',at:now-4,warehouseKey:'main',scope:'sale',before:1,after:0}
 };
 const opened=[],button={isConnected:true},sheet={dataset:{},contains:b=>b===button};
 const prevGet=f.ctx.document.getElementById;
 let inventory=false,modalOpen=true;
 f.ctx.document.getElementById=id=>id==='sheet'?sheet:id==='modal'?{classList:{contains:()=>modalOpen}}:id==='sizeInventorySave'&&inventory?button:prevGet(id);
 f.ctx.inventoryForm=(pid,scope)=>{opened.push([pid,scope,f.state.products.find(p=>p.id===pid).stock]);inventory=true;return 'Инвентаризация'};
 f.ctx.render=()=>{};f.ctx.openModal=()=>assert.fail('history must open explicit scope');
 f.window.openStockAlerts('recount-history');
 assert.equal((f.sheet.match(/>Изменить<\/button>/g)||[]).length,2);
 assert.match(f.sheet,/editCountHistory\('sale'\)/);assert.match(f.sheet,/editCountHistory\('storage'\)/);
 const before=structuredClone(f.state),saves=f.saves;
 f.window.editCountHistory('sale');assert.deepEqual(opened,[['a','sale',6]]);assert.equal(sheet.dataset.stockAlertInventoryReturn,'recount-history');
 assert.equal(sheet.dataset.stockAlertPinned,'1');assert.equal(f.window.finishStockAlertInventory(button),true);assert.match(f.sheet,/К пересчёту/);assert.match(f.sheet,/Товар на продаже/);
 f.window.editCountHistory('storage');assert.deepEqual(opened[1],['a','at_warehouse',6]);assert.equal(sheet.dataset.stockAlertInventoryReturn,'recount-history');
 modalOpen=false;assert.equal(f.window.finishStockAlertInventory(button),false);
 assert.equal(f.saves,saves);assert.deepEqual(f.state,before);
 const errors=[];f.ctx.alert=msg=>errors.push(msg);
 f.window.editCountHistory('deleted');f.window.editCountHistory('wrong');assert.equal(errors.length,2);assert.equal(opened.length,2);
 f.ctx.warehouseLastCloudSnapshot={settings:{warehouseCountHistory:{}},movements:[]};f.window.openStockAlerts('recount-history');assert.doesNotMatch(f.sheet,/>Изменить<\/button>/);
});

test('warehouse receipts never hide or reopen a sale recount; old acknowledgements keep their sale snapshot',()=>{
 const f=weekFixture(),now=Date.now();
 f.state.products[0].stock=2;
 f.state.purchases=[{productId:'a',status:'at_warehouse',qty:100}];
 f.window.openStockAlerts('recount');
 assert.match(f.sheet,/Пересчёт · 1/);assert.match(f.sheet,/На складе <b>100 шт/);assert.match(f.sheet,/Свободно <b>1 шт/);
 // A legacy confirmation was taken with the old, combined calculation.
 const legacy={at:now-1000,book:2,reserve:1,warehouse:100,free:101,qty:4};
 f.state.settings.warehouseWeekCounts={a:legacy};
 f.window.openStockAlerts('recount');assert.match(f.sheet,/Пересчёт · 0/);
 f.state.purchases[0].qty=200;f.window.openStockAlerts('recount');assert.match(f.sheet,/Пересчёт · 0/);
 assert.equal(f.state.settings.warehouseWeekCounts.a.free,101);
 f.state.products[0].stock=1;f.window.openStockAlerts('recount');assert.match(f.sheet,/Пересчёт · 0/);
 assert.equal(f.state.settings.warehouseWeekCounts.a.free,101);
 f.state.products[0].stock=10;f.window.openStockAlerts('recount');assert.match(f.sheet,/Пересчёт · 0/);
 f.state.products[0].stock=3;f.window.openStockAlerts('recount');assert.match(f.sheet,/Пересчёт · 0/);
 f.window.resetWeekCounts();assert.match(f.sheet,/Пересчёт · 1/);
 // A warehouse-only change between render and acknowledgement is irrelevant.
 f.state.purchases[0].qty=201;f.window.confirmWeekCount('a',3,200,1);
 assert.match(f.sheet,/Пересчёт · 0/);assert.equal(f.state.settings.warehouseWeekCounts.a.free,2);
 assert.equal(f.state.settings.warehouseWeekCounts.a.warehouse,201);
});

test('sale inventory from recount closes that episode in the same save without duplicate history',()=>{
 const f=weekFixture(),now=Date.now(),p=f.state.products[0];
 const get=f.ctx.document.getElementById;
 f.ctx.document.getElementById=id=>id==='sheet'?{dataset:{stockAlertInventoryReturn:'recount'}}:get(id);
 f.state.products[0].stock=1;
 f.state.movements=[{id:'counted',type:'инвентаризация',productId:'a',date:now,qty:-2,extra:'было 3, стало 1'}];
 const before=JSON.stringify([f.state.products,f.state.purchases,f.state.reservations,f.state.movements]),saves=f.saves;
 f.window.recordCompletedSaleRecount(p,now);
 assert.equal(f.saves,saves);
 assert.equal(JSON.stringify([f.state.products,f.state.purchases,f.state.reservations,f.state.movements]),before);
 assert.equal(f.state.settings.warehouseWeekCounts.a.kind,'inventory');
 f.window.openStockAlerts('recount');assert.match(f.sheet,/Пересчёт · 0/);
 f.window.openStockAlerts('recount-history');assert.match(f.sheet,/Инвентаризация · в продаже/);
 assert.doesNotMatch(f.sheet,/Посчитал · без изменения остатка/);
 assert.equal((f.sheet.match(/count-history-card"/g)||[]).length,1);
 f.state.products[0].stock=0;f.window.openStockAlerts('recount');assert.match(f.sheet,/Пересчёт · 0/);
 // Unrelated inventory does not assign recount acknowledgement.
 f.ctx.document.getElementById=id=>id==='sheet'?{dataset:{}}:get(id);
 f.state.settings.warehouseWeekCounts={};
 f.window.recordCompletedSaleRecount(p,now);
 assert.equal(f.state.settings.warehouseWeekCounts.a,undefined);
 assert.match(html,/window\.recordCompletedSaleRecount\?\.\(p,now\)/);
});

test('restores every already-counted product after last reset without recounting or changing stock',()=>{
 const f=weekFixture(),now=Date.now(),cutoff=now-2*86400000,at=now-86400000;
 f.state.products=[{id:'a',name:'Две отвертки черный',stock:11},{id:'b',name:'Другой посчитанный',stock:0},
  {id:'c',name:'Инвентаризация продажи',stock:2},{id:'old',name:'До сброса',stock:0},
  {id:'inferno:a',name:'Две отвертки черный',stock:0},{id:'wh',name:'Только на складе',stock:0}];
 f.state.reservations=[{productId:'a',qty:2,active:true}];f.state.purchases=[];f.state.wbOrderFeed=[];f.state.ozonOrderFeed=[];
 f.state.kaspiOrderFeed=[{productId:'a',qty:60,creationDate:now-1000}];
 f.state.settings.warehouseWeekCountsResetAt=cutoff;f.state.settings.warehouseCountHistoryResetAt=cutoff;
 f.state.settings.warehouseCountHistory={
  ['ack:a:'+at]:{kind:'ack',productId:'a',name:'Две отвертки черный',at,book:13,reserve:2,free:11,warehouseKey:'main',historyResetAt:cutoff},
  ['ack:b:'+at]:{kind:'ack',productId:'b',name:'Другой посчитанный',at,book:0,free:0,warehouseKey:'main',historyResetAt:cutoff},
  ['ack:old:'+(cutoff-100)]:{kind:'ack',productId:'old',at:cutoff-100,book:0,warehouseKey:'main'}
 };
 f.state.movements=[{id:'ship1',type:'Отгрузка WB',productId:'a',qty:-1,date:at+1000},
  {id:'ship2',type:'Отгрузка WB',productId:'a',qty:-1,date:at+2000},
  {id:'inventory-c',type:'инвентаризация',productId:'c',date:at,qty:-1,extra:'было 3, стало 2'},
  {id:'old-inventory',type:'инвентаризация',productId:'old',date:cutoff-50,qty:0,extra:'было 0, стало 0'},
  {id:'physical-warehouse',type:'инвентаризация',productId:'wh',date:at,qty:0,stockScope:'at_warehouse'}];
 const before=JSON.stringify([f.state.products,f.state.purchases,f.state.reservations,f.state.movements]);
 f.window.openStockAlerts('recount');
 assert.match(f.sheet,/Пересчёт · 3/);assert.match(f.sheet,/До сброса/);assert.match(f.sheet,/Только на складе/);
 assert.equal((f.sheet.match(/Две отвертки черный/g)||[]).length>0,true); // separate Inferno placement remains
 assert.deepEqual(Object.keys(f.state.settings.warehouseWeekCounts).sort(),['a','b','c']);
 assert.equal(f.state.settings.warehouseWeekCounts.a.at,at);
 assert.equal(f.state.settings.warehouseWeekCounts.c.kind,'inventory');
 assert.equal(JSON.stringify([f.state.products,f.state.purchases,f.state.reservations,f.state.movements]),before);
 f.window.openStockAlerts('recount-history');assert.match(f.sheet,/Посчитал · без изменения остатка/);
 f.window.resetWeekCounts();assert.match(f.sheet,/Пересчёт · 6/);
 assert.deepEqual(Object.keys(f.state.settings.warehouseWeekCounts),[]);
 assert.equal(JSON.stringify([f.state.products,f.state.purchases,f.state.reservations,f.state.movements]),before);
});

test('confirmed purchase in sale starts the next cycle, even when the app was closed until stock fell',()=>{
 const f=weekFixture(),now=Date.now();
 f.state.products[0].stock=3;f.state.purchases=[];f.state.reservations=[];f.state.kaspiOrderFeed=[];f.state.wbOrderFeed=[];f.state.ozonOrderFeed=[];
 f.state.movements=[];
 f.window.confirmWeekCount('a',3,0,0);assert.match(f.sheet,/Пересчёт · 0/);
 const first=structuredClone(f.state.settings.warehouseWeekCounts.a);
 const receipt=now+100000,sold=receipt+100000;
 f.state.movements=[{id:'receipt',productId:'a',type:'приход',date:receipt,qty:97,extra:'в продажу · поставка 501'},
  {id:'sale',productId:'a',type:'продажа',date:sold,qty:-98}];
 f.state.products[0].stock=2;
 f.ctx.Date=class extends Date{static now(){return sold+1000}};
 f.window.openStockAlerts('recount');assert.match(f.sheet,/Пересчёт · 1/);
 const physical=JSON.stringify([f.state.products,f.state.movements,f.state.purchases,f.state.reservations]);
 f.window.confirmWeekCount('a',2,0,0);assert.match(f.sheet,/Пересчёт · 0/);
 assert.equal(JSON.stringify([f.state.products,f.state.movements,f.state.purchases,f.state.reservations]),physical);
 assert.ok(f.state.settings.warehouseWeekCounts.a.at>first.at);
 f.window.openStockAlerts('recount-history');assert.equal((f.sheet.match(/Посчитал · без изменения остатка/g)||[]).length,2);
 f.state.products[0].stock=1;f.window.openStockAlerts('recount');assert.match(f.sheet,/Пересчёт · 0/);
 // Even if the active marker is lost, only the newest actual count restores.
 f.state.settings.warehouseWeekCounts={};f.window.openStockAlerts('recount');assert.match(f.sheet,/Пересчёт · 0/);
});
test('with stock replenished the list stays clear until it is low again; a lost prior count cannot suppress the next batch',()=>{
 const f=weekFixture(),now=Date.now();
 f.state.products[0].stock=2;f.state.reservations=[];f.state.purchases=[];f.state.kaspiOrderFeed=[];f.state.wbOrderFeed=[];f.state.ozonOrderFeed=[];
 f.window.confirmWeekCount('a',2,0,0);
 const first=f.state.settings.warehouseWeekCounts.a.at;
 f.state.settings.warehouseWeekCounts={};
 f.ctx.Date=class extends Date{static now(){return now+20000}};
 f.state.movements=[{id:'new',productId:'a',type:'приход',date:now+10000,qty:30,extra:'из склада в продажу'}];
 f.state.products[0].stock=32;f.window.openStockAlerts('recount');assert.match(f.sheet,/Пересчёт · 0/);
 f.state.products[0].stock=3;f.window.openStockAlerts('recount');assert.match(f.sheet,/Пересчёт · 1/);
 assert.equal(f.state.settings.warehouseWeekCounts.a,undefined);
 f.window.openStockAlerts('recount-history');
 assert.match(f.sheet,/Посчитал · без изменения остатка/);
 assert.ok(first>0);
});
test('warehouse receipt, return, FBO pseudo-arrival, inventory correction and another product cannot reopen a confirmed sale count',()=>{
 const f=weekFixture(),now=Date.now();
 f.state.products[0].stock=2;f.state.purchases=[];f.state.reservations=[];f.state.kaspiOrderFeed=[];f.state.wbOrderFeed=[];f.state.ozonOrderFeed=[];
 f.window.confirmWeekCount('a',2,0,0);
 f.state.purchases=[{id:'new-storage',productId:'a',status:'at_warehouse',qty:30,warehouseReceivedAt:now+1000}];
 f.state.movements=[
  {id:'warehouse',type:'приход',productId:'a',qty:30,date:now+1000,stockScope:'at_warehouse'},
  {id:'return',type:'возврат',productId:'a',qty:1,date:now+2000},
  {id:'fbo-in-1',type:'приход',productId:'a',qty:10,date:now+3000,extra:'со склада для отправки · FBO WB3'},
  {id:'old-fbo',type:'приход',productId:'a',qty:10,date:now+4000,extra:'со склада для отправки Ozon FBO'},
  {id:'found',type:'излишек',productId:'a',qty:1,date:now+5000},
  {id:'other',type:'приход',productId:'different',qty:20,date:now+6000}];
 f.ctx.Date=class extends Date{static now(){return now+10000}};
 f.window.openStockAlerts('recount');assert.match(f.sheet,/Пересчёт · 0/);
 f.state.products[0].stock=0;f.window.openStockAlerts('recount');assert.match(f.sheet,/Пересчёт · 0/);
 f.window.openStockAlerts('recount-history');assert.equal((f.sheet.match(/Посчитал · без изменения остатка/g)||[]).length,1);
});

function fastRecountFixture(){
 const f=weekFixture();
 f.state.products=[{id:'a',name:'А',stock:2},{id:'b',name:'Б',stock:2}];
 f.state.reservations=[];f.state.purchases=[];f.state.kaspiOrderFeed=[];f.state.wbOrderFeed=[];f.state.ozonOrderFeed=[];
 const cards=new Map(),total={textContent:''},history={textContent:''},empty={textContent:'',hidden:true},
  warehouseButtons=['all','main','inferno'].map(key=>({dataset:{recountWarehouse:key},textContent:''}));
 for(const p of f.state.products){
  const card={dataset:{recountId:p.id},hidden:false,remove(){cards.delete(p.id);button.isConnected=false}};
  const button={isConnected:true,closest:()=>card};card.button=button;cards.set(p.id,card);
 }
 const sheet={dataset:{},contains:card=>[...cards.values()].includes(card),
  querySelector:sel=>sel==='[data-recount-total]'?total:sel==='.count-history-nav'?history:sel==='#countSearchEmpty'?empty:null,
  querySelectorAll:sel=>sel==='[data-recount-warehouse]'?warehouseButtons:sel==='[data-count-search]'?[...cards.values()]:[]};
 const get=f.ctx.document.getElementById;
 f.ctx.document.getElementById=id=>id==='sheet'?sheet:get(id);
 let dirty=0,queued=0,forecasts=0,timer=0;
 f.ctx.markWarehouseDirty=()=>{dirty++;return true};f.ctx.scheduleWarehouseSave=()=>queued++;
 const demand=f.ctx.purchaseDemandByProduct;
 f.ctx.purchaseDemandByProduct=(...args)=>{forecasts++;return demand(...args)};
 f.ctx.setTimeout=()=>++timer;f.ctx.clearTimeout=()=>{};
 f.window.openStockAlerts('recount');
 return {f,cards,total,history,empty,warehouseButtons,get dirty(){return dirty},get queued(){return queued},get forecasts(){return forecasts}};
}
test('one tap removes only its rendered card and updates counts without another global forecast or full save',()=>{
 const t=fastRecountFixture(),{f,cards}=t,initial=t.forecasts,saves=f.saves,markup=f.sheet;
 const stocks=JSON.stringify([f.state.products,f.state.purchases,f.state.reservations,f.state.movements]);
 const button=cards.get('a').button;
 f.window.confirmWeekCount('a',2,0,0,button);
 assert.equal(cards.size,1);assert.equal(cards.has('a'),false);
 assert.equal(t.total.textContent,'Пересчёт · 1');assert.equal(t.history.textContent,'История за 7 дней · 1');
 assert.equal(t.warehouseButtons[0].textContent,'Все склады · 1');assert.equal(t.warehouseButtons[1].textContent,'Основной · 1');
 assert.equal(t.forecasts,initial);assert.equal(f.saves,saves);assert.equal(f.sheet,markup);
 assert.equal(t.dirty,1);assert.equal(t.queued,1);
 f.window.confirmWeekCount('a',2,0,0,button);assert.equal(t.queued,1);
 f.window.confirmWeekCount('b',2,0,0,cards.get('b').button);
 assert.equal(t.total.textContent,'Пересчёт · 0');assert.equal(t.history.textContent,'История за 7 дней · 2');
 assert.equal(t.empty.textContent,'Нет товаров для пересчёта.');assert.equal(t.empty.hidden,false);
 assert.equal(t.forecasts,initial);assert.equal(t.queued,2);
 assert.equal(Object.keys(f.state.settings.warehouseCountHistory).length,2);
 assert.equal(JSON.stringify([f.state.products,f.state.purchases,f.state.reservations,f.state.movements]),stocks);
});
test('fast count detects a changed stock or new batch, keeps the stale card unconfirmed and refreshes normally',()=>{
 for(const change of [f=>f.state.products[0].stock=1,
  f=>{f.state.movements=[{id:'new',productId:'a',type:'приход',date:Date.now(),qty:3,extra:'в продажу · поставка'}]},
  f=>f.state.reservations=[{productId:'a',qty:1,active:true}]]){
  const t=fastRecountFixture(),{f,cards}=t,initial=t.forecasts;
  const messages=[];f.ctx.alert=msg=>messages.push(msg);change(f);
  f.window.confirmWeekCount('a',2,0,0,cards.get('a').button);
  assert.equal(messages.length,1);assert.match(messages[0],/Остаток изменился/);
  assert.equal(f.state.settings.warehouseWeekCounts?.a,undefined);assert.equal(t.queued,0);
  assert.ok(t.forecasts>initial);
 }
});

function recountSettingsFixture(){
 const f=weekFixture();
 f.ctx.productWarehouses=()=>[{key:'main',name:'Основной'},{key:'inferno',name:'Инферно'},{key:'loc-bay',name:'Байстор'}];
 f.state.products=[{id:'a',name:'Основной товар',stock:1},{id:'b',name:'Инферно товар',stock:1,stockWarehouseKey:'inferno'},{id:'c',name:'Байстор товар',stock:0,stockWarehouseKey:'loc-bay'}];
 f.state.reservations=[];f.state.purchases=[];f.state.kaspiOrderFeed=[];f.state.wbOrderFeed=[];f.state.ozonOrderFeed=[];
 const setting=(key,checked,original)=>({dataset:{recountSetting:key},checked,defaultChecked:original});
 const submit=(...boxes)=>f.window.saveRecountWarehouseSettings({querySelectorAll:()=>boxes});
 return {f,setting,submit};
}
test('recount gear lets users independently disable warehouses, keeping other alerts and stock unchanged',()=>{
 const {f,setting,submit}=recountSettingsFixture();
 f.state.purchases=[{id:'available',productId:'c',status:'at_warehouse',qty:5}];
 const physical=JSON.stringify([f.state.products,f.state.purchases,f.state.movements,f.state.reservations]);
 const bell={style:{},setAttribute(){}},badge={hidden:true,textContent:''},get=f.ctx.document.getElementById;
 f.ctx.document.querySelector=()=>({});f.ctx.document.getElementById=id=>id==='stockAlertBell'?bell:id==='stockAlertCount'?badge:get(id);
 f.window.openStockAlerts('recount');
 assert.match(f.sheet,/Пересчёт · 3/);assert.match(f.sheet,/Активные · 1/);assert.match(f.sheet,/aria-label="Настройки пересчёта"/);
 f.window.openRecountWarehouseSettings();
 assert.equal((f.sheet.match(/data-recount-setting="[^"]+" checked/g)||[]).length,3);
 submit(setting('inferno',false,true),setting('loc-bay',false,true),setting('main',true,true));
 assert.match(f.sheet,/Пересчёт · 1/);assert.match(f.sheet,/Активные · 1/);assert.match(bell.title,/Уведомления: 2,/);
 assert.doesNotMatch(f.sheet,/data-recount-id="[bc]"/);
 assert.equal(f.state.settings.warehouseRecountNotifications.inferno,false);
 assert.equal(f.state.settings.warehouseRecountNotifications['loc-bay'],false);
 f.window.openRecountWarehouseSettings();
 assert.match(f.sheet,/data-recount-setting="main" checked/);
 assert.match(f.sheet,/data-recount-setting="loc-bay"><span/);
 f.window.openStockAlerts('active');assert.match(f.sheet,/Байстор товар/);
 assert.equal(JSON.stringify([f.state.products,f.state.purchases,f.state.movements,f.state.reservations]),physical);
});
test('disabled warehouses preserve history, checked cycles, and re-enabled uncounted deficits; new warehouses default on',()=>{
 const {f,setting,submit}=recountSettingsFixture();
 f.window.confirmWeekCount('b',1,0,0);
 const before=JSON.stringify(f.state.settings.warehouseWeekCounts),history=JSON.stringify(f.state.settings.warehouseCountHistory);
 f.window.setRecountWarehouse('inferno');
 f.window.openRecountWarehouseSettings();submit(setting('inferno',false,true),setting('loc-bay',false,true));
 assert.match(f.sheet,/Все склады · 1/);
 f.window.openStockAlerts('recount-history');assert.match(f.sheet,/Инферно товар/);assert.match(f.sheet,/Посчитал · без изменения остатка/);
 assert.equal(JSON.stringify(f.state.settings.warehouseWeekCounts),before);assert.equal(JSON.stringify(f.state.settings.warehouseCountHistory),history);
 f.window.openRecountWarehouseSettings();submit(setting('inferno',true,false),setting('loc-bay',true,false));
 assert.match(f.sheet,/Пересчёт · 2/);assert.doesNotMatch(f.sheet,/data-recount-id="b"/);assert.match(f.sheet,/data-recount-id="c"/);
 f.state.movements=[{id:'new',productId:'b',type:'приход',qty:10,date:Date.now()+1000}];const now=Date.now();
 f.ctx.Date=class extends Date{static now(){return now+2000}};
 f.window.openStockAlerts('recount');assert.match(f.sheet,/data-recount-id="b"/);
 f.ctx.productWarehouses=()=>[{key:'main',name:'Основной'},{key:'inferno',name:'Инферно'},{key:'loc-bay',name:'Байстор'},{key:'loc-new',name:'Новый'}];
 f.state.products.push({id:'d',name:'Новый товар',stock:0,stockWarehouseKey:'loc-new'});
 f.window.openStockAlerts('recount');assert.match(f.sheet,/data-recount-id="d"/);
});
test('all warehouses can be disabled and settings restored from shared snapshot; stale untouched checkboxes do not override another device',()=>{
 const {f,setting,submit}=recountSettingsFixture();
 f.window.openRecountWarehouseSettings();
 submit(setting('main',false,true),setting('inferno',false,true),setting('loc-bay',false,true));
 assert.match(f.sheet,/Пересчёт · 0/);assert.match(f.sheet,/отключены для всех складов/);
 const second=recountSettingsFixture();second.f.state.settings=structuredClone(f.state.settings);
 second.f.window.openStockAlerts('recount');assert.match(second.f.sheet,/Пересчёт · 0/);
 second.f.window.openRecountWarehouseSettings();
 second.f.state.settings.warehouseRecountNotifications.main=true;
 second.submit(second.setting('main',false,false),second.setting('inferno',true,false));
 assert.equal(second.f.state.settings.warehouseRecountNotifications.main,true);assert.match(second.f.sheet,/Пересчёт · 2/);
});
