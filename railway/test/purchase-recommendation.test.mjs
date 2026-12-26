import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const html=readFileSync(new URL('../../index.html',import.meta.url),'utf8');
const sourceLines=html.split('\n');
const constants=sourceLines.find(line=>line.startsWith('const MIN_PURCHASE_COVER_DAYS='));
const coverFunction=sourceLines.find(line=>line.startsWith('function purchaseCoverDays()'));
const batchFunction=sourceLines.find(line=>line.startsWith('function fullPurchaseBatchQty('));
const costFunction=sourceLines.find(line=>line.startsWith('function purchasePlanCostSummary('));

test('purchase planning period never drops below 25 days',()=>{
  for(const [saved,expected] of [[undefined,25],[10,25],[25,25],[40,40],[999,180]]){
    const context={state:{settings:{purchaseCoverDays:saved}}};
    vm.runInNewContext(`${constants}\n${coverFunction}\nresult=purchaseCoverDays()`,context);
    assert.equal(context.result,expected);
  }
});

test('recommends a full 25-day batch when stock coverage is below 25 days',()=>{
  const context={};
  vm.runInNewContext(`${constants}\nfunction purchaseCoverDays(){return 25}\n${batchFunction}`,context);
  assert.equal(context.fullPurchaseBatchQty(2,48,0,25),50);
  assert.equal(context.fullPurchaseBatchQty(2,0,49,25),50);
  assert.equal(context.fullPurchaseBatchQty(2,50,0,25),0);
  assert.equal(context.fullPurchaseBatchQty(2,48,50,25),0);
  assert.equal(context.fullPurchaseBatchQty(0,0,0,25),1);
});

test('purchase plan cost includes only positions with a known purchase price',()=>{
  const context={};
  vm.runInNewContext(`${costFunction}\nresult=purchasePlanCostSummary([{unitCost:100,estimatedCost:500},{unitCost:0,estimatedCost:0},{unitCost:200,estimatedCost:600}])`,context);
  assert.equal(context.result.total,1100);
  assert.equal(context.result.missing,1);
});

test('purchase plan reuses calculated rows and collapses without a full redraw',()=>{
  assert.match(html,/rows=Array\.isArray\(cached\)\?cached:purchaseRecommendations\(\)/);
  assert.match(html,/body\.hidden=!expanded/);
  assert.match(html,/document\.querySelectorAll\('\.purchase-plan-check'\)\.forEach\(x=>x\.checked=true\)/);
  assert.match(html,/available=Math\.max\(0,\(Number\(product\.stock\)\|\|0\)-\(reservedByProduct\.get\(productId\)\|\|0\)\)/);
});

function recommendationFixture(){
 const state={settings:{purchaseCoverDays:25},products:[{id:'p',name:'Новый товар',stock:0}],purchases:[],reservations:[],kaspiOrderFeed:[],wbOrderFeed:[],ozonOrderFeed:[]};
 const ctx=vm.createContext({state,Date,Map,Infinity,prod:id=>state.products.find(p=>p.id===id),isBundleProduct:p=>p?.kind==='bundle',bundleComponents:p=>p?.components||[],stockProducts:()=>state.products.filter(p=>p.kind!=='bundle'),reportPeriodStart:()=>Math.floor(Date.now()/86400000)*86400000-24*86400000,reportPeriodEnd:()=>Math.floor(Date.now()/86400000)*86400000+86400000,marketplaceLifecycleStage:(_market,status)=>status==='CANCELLED'?'cancelled':'delivery',productAvailableStock:p=>Math.max(0,p.stock-state.reservations.filter(r=>r.active&&r.productId===p.id).reduce((n,r)=>n+r.qty,0)),purchaseRemainingDeliveryDays:()=>5});
 const fn=name=>sourceLines.find(l=>l.startsWith('function '+name+'('));
 vm.runInContext([constants,coverFunction,batchFunction,...['purchaseStatus','purchaseWarehouseQty','purchaseInboundTimeline','purchaseDemandByProduct','purchaseDemandQty','purchaseForecast','purchaseLastUnitCost','purchaseRecommendation'].map(fn),html.slice(html.indexOf('function purchaseRecommendations(){'),html.indexOf('\nfunction fifoLots('))].join('\n'),ctx);
 return{state,ctx,single:()=>ctx.purchaseRecommendation(state.products[0]),all:()=>ctx.purchaseRecommendations()};
}
test('no-sale empty products get an editable minimum recommendation from both calculation paths without mutating business data',()=>{
 const f=recommendationFixture(),before=structuredClone(f.state);for(const row of [f.single(),f.all()[0]]){assert.equal(row.qty,1);assert.equal(row.demand,0);assert.equal(row.daily,0);assert.equal(row.noDemand,true);assert.equal(row.days,0);assert.equal(row.estimatedCost,0)}assert.deepEqual(f.state,before);
});
test('stock, reserved stock and arriving goods control zero-demand recommendations without pretending there were sales',()=>{
 const f=recommendationFixture();f.state.products[0].stock=1;assert.equal(f.single(),null);assert.equal(f.all().length,0);
 f.state.reservations=[{active:true,productId:'p',qty:1}];assert.equal(f.all()[0].qty,1);
 for(const status of ['to_forwarder','to_me','at_warehouse']){f.state.purchases=[{productId:'p',status,qty:3}];assert.equal(f.single(),null);assert.equal(f.all().length,0)}
 f.state.purchases=[{productId:'p',status:'at_warehouse',qty:3,warehouseWrittenOffQty:3}];assert.equal(f.single().qty,1);assert.equal(f.all()[0].qty,1);
});
test('ordinary demand keeps full-batch math and bundles remain excluded',()=>{
 const f=recommendationFixture();f.state.kaspiOrderFeed=[{market:'Kaspi',productId:'p',qty:10,creationDate:Date.now()}];assert.equal(f.single().qty,10);assert.equal(f.all()[0].qty,10);assert.equal(f.all()[0].noDemand,false);
 f.state.products.push({id:'bundle',kind:'bundle',components:[{productId:'p',qty:2}]});assert.equal(f.all().length,1);f.state.products[0].stock=10;assert.equal(f.all().length,0);
});
test('the actual purchase row explains zero demand without Infinity or a fabricated daily forecast',()=>{
 const f=recommendationFixture(),box={innerHTML:''};Object.assign(f.ctx,{document:{getElementById:id=>id==='purchasePlan'?box:null},purchasePlanSelection:new Set(),purchasePlanCollapsed:false,syncPurchasePlanSelection(){},fmt:String,esc:String});
 vm.runInContext(sourceLines.find(l=>l.startsWith('function renderPurchasePlan()')),f.ctx);f.ctx.renderPurchasePlan();assert.match(box.innerHTML,/Купить 1/);assert.match(box.innerHTML,/продаж за 25 дн. нет/);assert.doesNotMatch(box.innerHTML,/Infinity|NaN|продажи 0\.0\/день/);
});

test('forecast looks back past stockouts to collect the full configured number of days',()=>{
 const f=recommendationFixture(),D=86400000,today=Math.floor(Date.now()/D)*D,start=today-36*D;
 f.state.settings.purchaseCoverDays=37;f.ctx.reportPeriodStart=()=>start;f.ctx.reportPeriodEnd=()=>today+D;
 const product=f.state.products[0];product.stock=10;
 const movement=(date,before,after)=>({productId:'p',date,type:'инвентаризация',qty:after-before,stockBalance:{version:1,productId:'p',date,type:'инвентаризация',scope:'sale',qty:after-before,before,after}});
 f.state.movements=[movement(start+10*D,5,0),movement(start+20*D,0,10)];
 f.state.kaspiOrderFeed=[{productId:'p',creationDate:start+3*D,qty:27},{productId:'p',creationDate:start-10*D,qty:10},{productId:'p',creationDate:start-11*D,qty:99}];
 const forecast=f.ctx.purchaseForecast(product,f.ctx.purchaseDemandByProduct(37),37);
 assert.equal(forecast.days,37);assert.equal(forecast.spanDays,47);assert.equal(f.ctx.purchaseDemandByProduct(37).requestedAfter,start-10*D);assert.equal(forecast.daily,1);assert.equal(forecast.required(7),7);
 for(const row of [f.single(),f.all()[0]]){assert.equal(row.sampleDays,37);assert.equal(row.spanDays,47);assert.equal(row.daily,1);assert.equal(row.qty,37);}
 // An order on a day of apparent zero stock is evidence against excluding that day.
 f.state.kaspiOrderFeed.push({productId:'p',creationDate:start+14*D,qty:1});
 assert.equal(f.ctx.purchaseForecast(product,f.ctx.purchaseDemandByProduct(37),37).spanDays,46);
 f.state.kaspiOrderFeed[1].fulfillment='FBO';
 assert.equal(f.ctx.purchaseForecast(product,f.ctx.purchaseDemandByProduct(37),37).spanDays,37);
 delete f.state.kaspiOrderFeed[1].fulfillment;
 // Unknown or broken history is not treated as zero stock.
 f.ctx.purchaseOrderCoverageStart=start;
 assert.equal(f.ctx.purchaseForecast(product,f.ctx.purchaseDemandByProduct(37),37).days,28);
 f.state.movements[1].stockBalanceInvalidated=true;
 assert.equal(f.ctx.purchaseForecast(product,f.ctx.purchaseDemandByProduct(37),37).days,37);
});

test('a confirmed zero balance for all of today extends the window one day; requesting older data is not repeated',()=>{
 const f=recommendationFixture(),D=86400000,today=Math.floor(Date.now()/D)*D,start=today-36*D;
 f.state.settings.purchaseCoverDays=37;f.ctx.reportPeriodStart=()=>start;f.ctx.reportPeriodEnd=()=>today+D;
 f.state.movements=[{productId:'p',date:today,type:'инвентаризация',qty:-1,stockBalance:{version:1,productId:'p',date:today,type:'инвентаризация',scope:'sale',qty:-1,before:1,after:0}}];
 const forecast=f.ctx.purchaseForecast(f.state.products[0],f.ctx.purchaseDemandByProduct(37),37);
 assert.equal(forecast.days,37);assert.equal(forecast.spanDays,38);
 const fn=sourceLines.find(l=>l.startsWith('function orderFeedAfterTimestamp('));
 Object.assign(f.ctx,{orderPeriodMode:'today',purchaseOrderCoverageStart:0,purchaseOrderAttemptedStart:Infinity,purchaseOrderAttemptedAt:0});
 vm.runInContext(fn,f.ctx);
 // Simulate a longer history gap, and confirm a warm cache uses the ordinary recent query.
 const oldest=today-60*D;f.ctx.purchaseDemandByProduct=()=>({requestedAfter:oldest});
 assert.equal(f.ctx.orderFeedAfterTimestamp(),oldest);
 f.ctx.purchaseOrderCoverageStart=oldest;
 assert.ok(f.ctx.orderFeedAfterTimestamp()>oldest);
});

test('compact row keeps exact buy amount, stock, history, estimated price and shortage information',()=>{
 const box={innerHTML:''},button={};
 const row={productId:'p',product:{name:'Кока колла'},qty:162,available:0,daily:4.38,days:0,stockDays:0,sampleDays:37,spanDays:52,unitCost:59,estimatedCost:9585,timeline:[{status:'to_forwarder',qty:150,days:22}],nextArrivalDays:22};
 const ctx={document:{getElementById:id=>id==='purchasePlan'?box:button},purchaseCoverDays:()=>37,purchaseRecommendations:()=>[row],purchasePlanSelection:new Set(),purchasePlanCollapsed:false,syncPurchasePlanSelection(){},fmt:n=>n+' ₸',esc:String};
 vm.runInNewContext(sourceLines.find(l=>l.startsWith('function renderPurchasePlan()')),ctx);
 ctx.renderPurchasePlan();
 assert.match(box.innerHTML,/purchase-recommendation-card/);
 assert.match(box.innerHTML,/Своб. 0 · Прод. 4.4\/д · Запас 0.0 дн. · 52 кал. дн./);
 assert.match(box.innerHTML,/≈ 9585 ₸ · 59 ₸\/шт./);
 assert.match(box.innerHTML,/⚠ В пути 150 шт. · 22 дн. · не хватит/);
 assert.match(box.innerHTML,/Купить 162/);
 row.timeline.push({status:'to_me',qty:25,days:21},{status:'at_warehouse',qty:7,days:0});
 ctx.renderPurchasePlan();
 assert.match(box.innerHTML,/В пути 175 шт. · 21–22 дн. · На складе 7 шт./);
 assert.equal((box.innerHTML.match(/В пути/g)||[]).length,1);
 assert.doesNotMatch(box.innerHTML,/К складу/);

 assert.doesNotMatch(box.innerHTML,/закупка полной партией|Текущего остатка хватит|примерно/);
 row.unitCost=0;row.spanDays=37;row.timeline=[];row.nextArrivalDays=Infinity;
 ctx.renderPurchasePlan();
 assert.match(box.innerHTML,/Нет закупочной цены/);
 assert.doesNotMatch(box.innerHTML,/кал. дн.|purchase-rec-risk/);
 const css=readFileSync(new URL('../../ads-bordeaux.css',import.meta.url),'utf8');
 assert.match(css,/purchase-recommendation-card\{display:grid;grid-template-columns:20px minmax\(0,1fr\) auto/);
 assert.match(css,/purchase-rec-stats,#purchases .purchase-rec-price,#purchases .purchase-rec-delivery\{grid-column:1\/-1/);
});
