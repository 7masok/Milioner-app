import test from 'node:test';
import assert from 'node:assert/strict';
import {kaspiGuardForecast,matchKaspiGuardProduct,kaspiGuardTransition,runKaspiStockGuard,stockGuardBlocked,stockGuardContaminated,syncStockGuardWindows} from '../src/kaspi-stock-bid-guard.js';
import {stopKaspiStockTests,startDailyTest,buildWeeklyBidPlans,kaspiReportWeek} from '../src/kaspi-weekly.js';
import {demandWindow} from '../src/wb-ad-inventory.js';
const DAY=86400000,now=Date.parse('2027-01-02T07:00:00Z');
const p={id:'p',name:'P',kaspi:'seller',wb:'wb-seller',stock:8};
const q={id:'q',name:'Q',kaspi:'other',stock:100};
const order=(market,sku,qty,status='sold')=>({market,sku,qty,status,state:'',day:demandWindow(now)+DAY});
test('shared stock uses sale and arrived lots only, all orders, reservations, writeoffs, cancellation and exact threshold',()=>{
 const state={products:[p,q],purchases:[
  {productId:'p',status:'received',qty:100},
  {productId:'p',status:'at_warehouse',qty:20,warehouseWrittenOffQty:3},
  {productId:'p',status:'to_me',qty:130},
  {productId:'q',status:'at_warehouse',qty:100}],
  reservations:[{productId:'p',active:true,qty:2},{productId:'p',active:true,source:'FBO',qty:0,warehouseQty:5},
   {productId:'p',active:false,qty:99}]};
 const orders=[order('Kaspi','seller',60),order('WB','wb-seller',30),order('Kaspi','seller',99,'cancelled'),order('Kaspi','other',30)];
 let forecast=kaspiGuardForecast(state,orders,now).get('p');
 assert.equal(forecast.available,18);assert.equal(forecast.sale,6);assert.equal(forecast.daily,3);assert.equal(forecast.low,true);
 state.purchases[1].qty+=3;
 forecast=kaspiGuardForecast(state,orders,now).get('p');
 assert.equal(forecast.available,21);assert.equal(forecast.low,false);
 state.reservations[0].qty=10;
 assert.equal(kaspiGuardForecast(state,orders,now).get('p').available,13);
 assert.equal(kaspiGuardForecast({products:[{...p,stock:null}]},orders,now).has('p'),false);
});
test('only proven stockout days excluded; no demand with positive stock not automatically lowered',()=>{
 const date=demandWindow(now)+10*DAY+100;
 const movement=(at,before,after)=>({productId:'p',date:at,type:'инвентаризация',qty:after-before,stockBalance:{version:1,productId:'p',date:at,type:'инвентаризация',scope:'sale',before,after,qty:after-before}});
 const state={products:[p],movements:[movement(date,8,0),movement(date+5*DAY,0,8)]};
 const f=kaspiGuardForecast(state,[order('Kaspi','seller',30)],now).get('p');
 assert.equal(f.available,8);assert.ok(f.daily>1);assert.equal(kaspiGuardForecast({products:[p]},[],now).get('p').low,false);
 assert.equal(kaspiGuardForecast({products:[{...p,stock:0}]},[],now).get('p').low,true);
});
test('receipt time is from real delivery, not transit, return, corrective lots or transfer',()=>{
 const state={products:[p],purchases:[
  {productId:'p',qty:20,status:'at_warehouse',receiptRecordedAt:now-10},
  {productId:'p',qty:10,status:'to_me',receiptRecordedAt:now},
  {productId:'p',qty:2,status:'received',receiptRecordedAt:now,inventoryAdjustment:true},
  {productId:'p',qty:2,status:'received',receiptRecordedAt:now,returnAdjustment:true},
  {productId:'p',qty:2,status:'at_warehouse',receiptRecordedAt:now,relocation:true}]};
 assert.equal(kaspiGuardForecast(state,[],now).get('p').receiptAt,now-10);
});
test('exact ad SKU and verified Kaspi merchant identities, ambiguous and manual unlinks fail closed',()=>{
 const state={products:[p,q],settings:{}};
 assert.equal(matchKaspiGuardProduct(state,[],'seller'),'p');
 assert.equal(matchKaspiGuardProduct(state,[{productCode:'123',merchantSkus:['seller']}],'123'),'p');
 assert.equal(matchKaspiGuardProduct(state,[{productCode:'123',merchantSkus:['seller','other']}],'123'),null);
 state.settings.kaspiAdProductLinks={'["sku","123"]':'q'};
 assert.equal(matchKaspiGuardProduct(state,[],'123'),'q');
 state.settings.kaspiAdProductLinks={'["sku","123"]':''};
 assert.equal(matchKaspiGuardProduct(state,[{productCode:'123',merchantSkus:['seller']}],'123'),null);
});
test('guard transition stores original bid, no lowering healthy product, no recovery until actual receipt and sale stock; manual changes preserved',()=>{
 const low={low:true,available:8,sale:8,receiptAt:0}, high={low:false,available:20,sale:20,receiptAt:0};
 assert.equal(kaspiGuardTransition(null,high,39,now).action,'none');
 const record=kaspiGuardTransition(null,low,39,now).hold;
 assert.deepEqual(kaspiGuardTransition(record,low,39,now+1),{action:'lower',bid:3});
 assert.equal(kaspiGuardTransition(record,low,3,now+1).action,'held');
 let hold={...record,phase:'held'};
 assert.equal(kaspiGuardTransition(hold,high,3,now+1).action,'wait');
 assert.equal(kaspiGuardTransition(hold,{...high,sale:0,receiptAt:now+1},3,now+2).action,'wait');
 assert.equal(kaspiGuardTransition(hold,{...high,receiptAt:now+1},3,now+2).action,'prepare-restore');
 assert.deepEqual(kaspiGuardTransition({...hold,phase:'restoring'},{...high,receiptAt:now+1},3,now+2),{action:'restore',bid:39});
 assert.equal(kaspiGuardTransition({...hold,phase:'restoring'},high,39,now+2).action,'release');
 assert.equal(kaspiGuardTransition(hold,low,18,now+2).action,'manual');
 assert.equal(kaspiGuardTransition({...hold,phase:'manual'},{...high,receiptAt:now+1},18,now+2).action,'release');
 assert.equal(kaspiGuardTransition({...hold,before:3},{...high,receiptAt:now+1},3,now+2).action,'release');
});
test('worker writes intention before bid change, stores receipt, protects ongoing experiments, restores guarded prior bid once',async()=>{
 let storage={kaspiAutomationCampaigns:{'42:7':true,'42:8':false},kaspiPriceTests:{p:{productId:'p',automatic:true,startedAt:now-DAY,before:900,after:990}},kaspiCapBidTests:{p:[{productId:'p',id:1,startedAt:now-DAY,before:36,after:39}]},kaspiWeeklyRun:{bids:[{productId:'p'},{productId:'q'}]}};
 let live=39, forecast={available:8,sale:8,daily:4,receiptAt:0,low:true};const writes=[],reads=[];
 const ctx={db:{},connection:{accountId:'42',connected:true},edit:async fn=>fn(storage),stopTests:stopKaspiStockTests,
  read:async()=>({state:{settings:{},products:[p,q]},forecasts:new Map([['p',forecast]]),identities:[]}),
  marketing:{products:async input=>{reads.push(input.campaignId);return{products:[{sku:'seller',bid:live}]}},
   setBid:async input=>{const hold=Object.values(storage.kaspiStockBidGuards)[0];assert.ok(hold);assert.equal(input.expectedBid,live);writes.push(input.bid);live=input.bid;return{ok:true}}}};
 const cycle=at=>runKaspiStockGuard({...ctx,now:at,settings:structuredClone(storage)});
 await cycle(now);
 assert.deepEqual(writes,[3]);assert.deepEqual(reads,['7']);assert.equal(Object.values(storage.kaspiStockBidGuards)[0].before,39);
 assert.equal(Object.values(storage.kaspiStockBidGuards)[0].phase,'held');assert.equal(stockGuardBlocked(storage,'p'),true);
 assert.equal(storage.kaspiPriceTests.p.decision.reason,'stock-guard');assert.equal(storage.kaspiCapBidTests.p[0].decision.reason,'stock-guard');
 assert.deepEqual(storage.kaspiWeeklyRun.bids,[{productId:'q'}]);
 let priceWrite=false;assert.equal(await startDailyTest(storage,{productId:'p',priceTestKind:'random'},'42',now+DAY,()=>{priceWrite=true}),null);assert.equal(priceWrite,false);
 await cycle(now+60000);assert.deepEqual(writes,[3]);
 forecast={available:100,sale:100,daily:4,receiptAt:0,low:false};
 await cycle(now+11*60000);assert.deepEqual(writes,[3]);assert.equal(stockGuardBlocked(storage,'p'),true);
 forecast.receiptAt=now+12*60000;
 await cycle(now+22*60000);assert.deepEqual(writes,[3,39]);assert.equal(stockGuardBlocked(storage,'p'),false);
 await cycle(now+33*60000);assert.deepEqual(writes,[3,39]);
 assert.equal(storage.kaspiStockGuardWindows.p.length,1);assert.equal(storage.kaspiStockGuardWindows.p[0].startedAt,now);assert.equal(storage.kaspiStockGuardWindows.p[0].endedAt,now+22*60000);
});
test('uncertain write is reconciled rather than duplicated; manual decision or opt-out never overwritten',async()=>{
 let storage={kaspiAutomationCampaigns:{'42:7':true}},live=36,calls=0;
 let forecast={low:true,available:1,daily:1,sale:1,receiptAt:0};
 const ctx={db:{},connection:{accountId:'42',connected:true},edit:async fn=>fn(storage),stopTests:stopKaspiStockTests,
  read:async()=>({state:{settings:{},products:[p]},forecasts:new Map([['p',forecast]]),identities:[]}),
  marketing:{products:async()=>({products:[{sku:'seller',bid:live}]}),setBid:async()=>{calls++;live=3;throw Error('response lost')}}};
 const cycle=at=>runKaspiStockGuard({...ctx,now:at,settings:structuredClone(storage)});
 await cycle(now);
 assert.match(Object.values(storage.kaspiStockBidGuards)[0].lastError,/response lost/);
 assert.equal(stockGuardBlocked(storage,'p'),true);assert.equal(Object.values(storage.kaspiStockBidGuards)[0].phase,'lowering');
 await cycle(now+11*60000);assert.equal(calls,1);assert.equal(Object.values(storage.kaspiStockBidGuards)[0].phase,'held');
 live=12;
 await cycle(now+22*60000);assert.equal(Object.values(storage.kaspiStockBidGuards)[0].phase,'manual');assert.equal(calls,1);
 forecast={low:false,sale:40,available:40,daily:1,receiptAt:now+1};
 storage.kaspiAutomationCampaigns['42:7']=false;
 await cycle(now+33*60000);assert.equal(calls,1);
 storage.kaspiAutomationCampaigns['42:7']=true;
 await cycle(now+44*60000);assert.equal(calls,1);assert.equal(stockGuardBlocked(storage,'p'),false);
});
test('weekly bid plan holds protected products independently of profit',()=>{
 const row={productId:'p',sku:'seller',accountId:'42',campaignId:'7',stock:20,price:900,metrics:{bid:30}};
 const totals={weeklyTotals:{products:[{productId:'p',automationProfit:100}]}};
 const plans=buildWeeklyBidPlans({entries:[row],campaignsByProduct:new Map([['p',1]]),report:totals,comparison:totals,feed:null,priceChanges:[],settings:{kaspiStockGuardRisks:{p:{low:true}}},now});
 assert.equal(plans[0].plannedBid,30);assert.equal(plans[0].reason,'Защита запаса 7 дней');
});

test('guarded days are not used for later automatic price or weekly bid decisions; full clean windows resume normally',async()=>{
 const from=now-DAY,endedAt=now-1000,settings={kaspiStockGuardWindows:{p:[{startedAt:from,endedAt}]}};
 assert.equal(stockGuardBlocked(settings,'p'),false);
 assert.equal(stockGuardContaminated(settings,'p',now-28*DAY,now),true);
 assert.equal(stockGuardContaminated(settings,'p',now,now+28*DAY),false);
 assert.equal(stockGuardContaminated(settings,'q',now-28*DAY,now),false);
 const price={productId:'p',price:900,nextPrice:800,priceTestKind:'random',campaignId:'7'};
 settings.kaspiAutomationCampaigns={'42:7':true};
 let wrote=0;
 assert.equal(await startDailyTest(settings,price,'42',now+DAY,async()=>{wrote++;return true}),null);
 assert.equal(wrote,0);
 assert.ok(await startDailyTest(settings,price,'42',now+30*DAY,async()=>{wrote++;return true}));
 assert.equal(wrote,1);
 const row={productId:'p',sku:'seller',accountId:'42',campaignId:'7',stock:20,price:900,metrics:{bid:30}};
 const totals={weeklyTotals:{products:[{productId:'p',automationProfit:100}]}},week=kaspiReportWeek(now).week;
 settings.kaspiStockGuardWindows.p=[{startedAt:week-3*DAY,endedAt:week-DAY}];
 const plans=buildWeeklyBidPlans({entries:[row],campaignsByProduct:new Map([['p',1]]),report:totals,comparison:totals,feed:null,priceChanges:[],settings,now});
 assert.equal(plans[0].plannedBid,30);assert.equal(plans[0].reason,'Период защиты запаса: сравнение недостоверно');
});
test('demand excludes even nonzero sales for protected days, and restore requires enough for original demand',()=>{
 const day=demandWindow(now)+DAY;
 const settings={kaspiStockGuardWindows:{p:[{startedAt:day+10,endedAt:day+2*DAY}]}};
 const forecast=kaspiGuardForecast({products:[{...p,stock:20}],settings},[order('Kaspi','seller',99),{...order('Kaspi','seller',28),day:day-DAY}],now).get('p');
 // Two calendar days touched by the guard are excluded.
 assert.equal(forecast.daily,1);
 const hold={phase:'held',before:36,startedAt:now-10,daily:4};
 assert.equal(kaspiGuardTransition(hold,{...forecast,sale:20,receiptAt:now-1},3,now).action,'wait');
 assert.equal(kaspiGuardTransition(hold,{...forecast,available:28,sale:28,receiptAt:now-1},3,now).action,'prepare-restore');
});

import {createKaspiMarketingService} from '../src/kaspi-marketing.js';
test('guard writes require fresh provider read rather than cached bid; confirmed receipts carry guard source',async()=>{
 let data={account:{id:42},cookies:[]},live=39,writes=0,reads=0;
 const service=createKaspiMarketingService({read:async()=>structuredClone(data),write:async value=>{data=structuredClone(value)},now:()=>now,
  fetchImpl:async(url,options)=>{
   if(options.method==='GET'){reads++;return Response.json({result:'Ok',data:[{sku:'seller',bid:live}]});}
   assert.equal(options.method,'PUT');writes++;const body=JSON.parse(options.body);assert.deepEqual(body.skuList,['seller']);live=body.bid;
   return Response.json({result:'Ok',data:[{sku:'seller',bid:live}]});
  }});
 const input={accountId:'42',campaignId:'7',sku:'seller',bid:3,expectedBid:39,stockGuard:true};
 await service.products({accountId:'42',campaignId:'7',from:'2027-01-02',to:'2027-01-02'});
 live=21;
 assert.deepEqual(await service.setBid(input),{ok:true,skipped:true});assert.equal(writes,0);assert.equal(reads,2);
 assert.equal((await service.setBid({...input,expectedBid:21})).ok,true);assert.equal(writes,1);
 assert.equal((await service.state()).bidChanges.at(-1).source,'stock-guard');
});
