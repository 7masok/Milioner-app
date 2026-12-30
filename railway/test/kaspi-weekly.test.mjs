import test from 'node:test';
import assert from 'node:assert/strict';
import {chooseWeeklyPrice} from '../src/kaspi-weekly.js';

test('one weekly price test prioritizes poor conversion at minimum bid and skips unsafe candidates',()=>{
  const candidate = (productId, metrics, overrides) => ({
    productId, price:990, stock:10,
    metrics:{bid:3,views:120,clicks:50,orders:0,testPriceFloor:400,...metrics}, ...overrides,
  });
  const minimumBid = candidate('minimum');
  const higherBid = candidate('higher',{bid:30,views:900});
  const missingCost = candidate('no-cost',{views:2200,testPriceFloor:undefined});
  const prelim = candidate('pending',{views:2000,totalPreliminary:true});
  const outOfStock = candidate('sold-out',{views:2500},{stock:0});
  const belowFloor = candidate('thin-margin',{views:1800,testPriceFloor:990});
  assert.equal(chooseWeeklyPrice([higherBid,minimumBid,missingCost,prelim,outOfStock,belowFloor]),minimumBid);
  assert.equal(chooseWeeklyPrice([missingCost,prelim,outOfStock,belowFloor]),undefined);
});

test('Monday in Almaty closes the preceding Monday–Sunday report period',async()=>{
 const {kaspiReportWeek}=await import('../src/kaspi-weekly.js');
 const week=kaspiReportWeek(Date.parse('2026-11-29T19:00:00Z'));
 assert.equal(week.from,'2026-11-23');
 assert.equal(week.to,'2026-11-29');
 assert.deepEqual(kaspiReportWeek(Date.parse('2026-12-02T08:00:00Z')),week);
 assert.notEqual(kaspiReportWeek(Date.parse('2026-11-29T18:59:59Z')).week,week.week);
});

test('Kaspi product history combines the retained and archived weeks and reads price changes', async () => {
 const {PGlite}=await import('@electric-sql/pglite');
 const {archiveKaspiWeeks,archiveKaspiPrices,changedKaspiPrices,readKaspiProductWeeks}
  =await import('../src/kaspi-weekly-history.js');
 const db=new PGlite();
 try {
  await db.exec(`CREATE TABLE business_dashboard_cache(cache_key TEXT PRIMARY KEY,version TEXT,source_revision TEXT,payload JSONB,generated_at BIGINT);
   CREATE TABLE warehouse_state(id INTEGER PRIMARY KEY,payload TEXT);`);
  const week={week:1,from:'2026-11-16',to:'2026-11-22',updatedAt:1,
   totals:{products:[{productId:'p',profit:50,qty:1}]},
   priceTest:{productId:'p',startedAt:2,before:900,after:650}};
  const recent={week:2,from:'2026-11-23',to:'2026-11-29',updatedAt:2,
   comparison:{from:week.from,to:week.to,totals:{products:[{productId:'p',profit:40}]}},
   totals:{products:[{productId:'p',profit:75,qty:2,bids:[15,18]},{productId:'q',profit:1}]},
   weekBidChanges:[{productId:'p',at:3,bid:15,before:18,sku:'A'}],
   actions:[{productId:'p',at:4,bid:12,status:'skipped'}],
   prices:{p:650},pricesCapturedAt:5};
  await archiveKaspiWeeks(db,[week]);
  await db.query('INSERT INTO warehouse_state VALUES(1,$1)',[JSON.stringify({settings:{
   kaspiWeeklyReports:{2:recent},kaspiPriceTests:{p:{...week.priceTest,decision:{at:9,applied:true,winner:650}}}
  }})]);
  const changes=changedKaspiPrices([{id:'p',kaspiPrice:900},{id:'q',kaspiPrice:100}],
   [{id:'p',kaspi:'A',kaspiPrice:650},{id:'q',kaspiAliases:true,kaspiPrice:80}]);
  await archiveKaspiPrices(db,changes,10,6);
  const history=await readKaspiProductWeeks('p',db);
  assert.deepEqual(history.weeks.map(row=>row.profit),[75,50]);
  assert.deepEqual(history.weeks[0].bids,[15,18]);
  assert.deepEqual(history.bids.map(row=>row.bid),[15]);
  assert.deepEqual(history.prices,[{price:650,at:5,dateKnown:true}]);
  assert.equal(history.tests[0].decision.winner,650);
  assert.deepEqual(history.priceChanges.map(row=>({...row,at:Number(row.at)})),[{before:900,price:650,at:6}]);
  assert.equal((await readKaspiProductWeeks('q',db)).priceChanges.length,0);
 } finally {await db.close();}
});

test('daily price starts survive retries, coexist with older tests and retain each start in product history', async()=>{
 const {startDailyTest,dailySlotTaken,kaspiReportWeek}=await import('../src/kaspi-weekly.js');
 const {kaspiProductWeeks}=await import('../src/kaspi-weekly-history.js');
 const now=Date.parse('2026-12-02T23:58:00+05:00'), next=now+3*60000;
 const settings={kaspiPriceTests:{old:{productId:'old',days:7,weekly:true,automatic:true,startedAt:now-86400000}}};
 const candidate=productId=>({productId,price:790,name:productId,metrics:{testPriceFloor:490}});
 let writes=0;
 const start=(productId,at,ok=true)=>startDailyTest(settings,candidate(productId),'1',at,async()=>{writes++;return ok});
 assert.equal(await start('old',now),null);
 assert.equal(writes,0);
 assert.equal(await start('a',now,false),null);
 assert.equal(dailySlotTaken(settings,now),false);
 assert.equal((await start('a',now)).days,14);
 assert.equal(await start('b',now+60000),null);
 assert.equal(writes,2);
 assert.equal(dailySlotTaken(settings,next),false);
 assert.equal(await start('a',next),null);
 assert.equal((await start('b',next)).days,14);
 assert.equal(settings.kaspiPriceTests.old.days,7);
 const report=settings.kaspiWeeklyReports[kaspiReportWeek(next).week];
 assert.equal(report.priceTests.length,2);
 assert.equal(kaspiProductWeeks([report],'a',null).tests[0].startedAt,now);
});

test('a cap bid test only raises profitable products at their own cap and with enough observed orders',async()=>{
 const {capBidCandidate,capBidWinner}=await import('../src/kaspi-weekly.js');
 const metrics={bid:36,clicks:50,orders:5,matchedOrders:5,totalProfit:800,maxCpc:45,cpc:35};
 const product={metrics,price:1290,stock:6};
 assert.equal(capBidCandidate(product,36),true);
 assert.equal(capBidCandidate(product,30),false);
 for(const override of [{clicks:49},{orders:4},{matchedOrders:4},{maxCpc:39},{totalProfit:100},{totalPreliminary:true}])
  assert.equal(capBidCandidate({...product,metrics:{...metrics,...override}},36),false);
 const test={before:36,after:39,baseline:{profit:800}};
 assert.equal(capBidWinner(test,{profit:801}),39);
 assert.equal(capBidWinner(test,{profit:800}),36);
 assert.equal(capBidWinner(test,null),36);
 assert.equal(capBidWinner(test,{profit:-500}),36);
 const historicalTest={...test,baseline:{profit:-2000}};
 assert.equal(capBidWinner(historicalTest,{profit:-500}),36);
 assert.equal(capBidWinner(historicalTest,{profit:0}),36);
});

test('the first 30-tenge jump uses a Monday experiment and a completed jump is never repeated',async()=>{
 const {firstThirtyBidCandidate,capBidWinner}=await import('../src/kaspi-weekly.js');
 const row={stock:4,price:990,metrics:{bid:18,bidProposal:{testBid:30},clicks:100,cpc:15,totalProfit:3000}};
 assert.equal(firstThirtyBidCandidate(row,[],true),true);
 assert.equal(firstThirtyBidCandidate(row,[],false),false);
 assert.equal(firstThirtyBidCandidate(row,[{kind:'first30',startedAt:1,decision:{reason:'restored'}}],true),false);
 assert.equal(firstThirtyBidCandidate({...row,metrics:{...row.metrics,totalProfit:1400}},[],true),false);
 assert.equal(capBidWinner({before:18,after:30,baseline:{profit:3000}},{profit:2500}),18);
});

test('unfinished Kaspi weekly jobs recover through Tuesday, but finished jobs are never retried',async()=>{
  const {kaspiReportWeek,kaspiWeeklyAttemptState}=await import('../src/kaspi-weekly.js');
  const monday=Date.parse('2026-12-21T09:00:00+05:00');
  const {week}=kaspiReportWeek(monday);
  const tuesday=Date.parse('2026-12-22T17:59:00+05:00');
  assert.equal(kaspiReportWeek(tuesday).week,week);
  assert.equal(kaspiWeeklyAttemptState(week,tuesday,undefined).status,'ready');
  assert.equal(kaspiWeeklyAttemptState(week,tuesday,{status:'waiting',reason:'coverage'}).status,'ready');
  for(const status of ['done','legacy','missed']){
    assert.deepEqual(kaspiWeeklyAttemptState(week,tuesday,{status,actions:[]},0),{status:'finished'});
  }
  assert.equal(kaspiWeeklyAttemptState(week,tuesday+60000,{status:'running'}).status,'expired');
});

test('Kaspi weekly retry survives restart, backs off, and honors the provider retry time',async()=>{
  const {kaspiReportWeek,kaspiWeeklyAttemptState}=await import('../src/kaspi-weekly.js');
  let now=Date.parse('2026-12-21T09:00:00+05:00');
  const {week}=kaspiReportWeek(now);
  let saved;
  for(const [index,minutes] of [5,15,30,60,60].entries()){
    saved=JSON.parse(JSON.stringify(kaspiWeeklyAttemptState(week,now,saved,0)));
    assert.deepEqual(saved,{status:'running',reason:'retry',retryAttempts:index+1,retryAt:now+minutes*60000});
    assert.equal(kaspiWeeklyAttemptState(week,saved.retryAt-1,saved).status,'backoff');
    now=saved.retryAt;
    assert.equal(kaspiWeeklyAttemptState(week,now,saved).status,'ready');
  }
  const provider=now+90*60000;
  assert.equal(kaspiWeeklyAttemptState(week,now,saved,provider).retryAt,provider);
  const end=Date.parse('2026-12-22T18:00:00+05:00');
  assert.equal(kaspiWeeklyAttemptState(week,end-1,undefined,end+90000).retryAt,end);
  assert.equal(kaspiWeeklyAttemptState(week,end,saved,0).status,'expired');
});

test('mandatory and random use separate persisted slots in the same Almaty day', async()=>{
 const {startDailyTest,dailySlotTaken,pickDailyPriceCandidates}=await import('../src/kaspi-weekly.js');
 const at=Date.parse('2026-12-18T10:00:00+05:00');
 const row=(productId,clicks,orders)=>({productId,price:790,stock:9,metrics:{cost:160,automationFeeRate:.16,clicks,orders}});
 const weak=row('low',50,6), strong=row('high'), stale=row('few',49,12);
 const noAds=row('never'), orderCounts=new Map([['low',10],['high',11],['few',7]]);
 const plan=pickDailyPriceCandidates({entries:[noAds,weak,strong,stale],inStock:new Set(['never']),
   orderCounts,mandatory:true,random:true,choose:()=>0});
 assert.equal(plan.mandatory.productId,'never');
 assert.equal(plan.mandatory.minProfit,100);
 assert.equal(plan.random.productId,'low');
 assert.equal(plan.random.nextPrice,711);
 assert.equal(pickDailyPriceCandidates({entries:[weak,stale,strong],inStock:new Set(),
   orderCounts,mandatory:true,random:true,choose:()=>.99}).random.nextPrice,869);
 const settings={};
 assert.equal(await startDailyTest(settings,plan.mandatory,'1',at,async()=>false),null);
 assert.equal(dailySlotTaken(settings,at,'mandatory'),false);
 assert.equal((await startDailyTest(settings,plan.mandatory,'1',at,async()=>true)).mandatory,true);
 const restarted=JSON.parse(JSON.stringify(settings));
 assert.equal(dailySlotTaken(restarted,at,'mandatory'),true);
 assert.equal(dailySlotTaken(restarted,at,'random'),false);
 assert.equal((await startDailyTest(restarted,plan.random,'1',at,async()=>true)).priceTestKind,'random');
 assert.equal(await startDailyTest(restarted,{...plan.random,productId:'high'},'1',at,async()=>true),null);
 assert.equal(dailySlotTaken(restarted,at+86400000,'random'),false);
 // A completed run from the old version never blocks the new random slot.
 const old={kaspiDailyPriceRun:{day:'2026-12-18',done:true}};
 assert.equal(dailySlotTaken(old,at,'mandatory'),true);
 assert.equal(dailySlotTaken(old,at,'random'),false);
});

test('failed +10% goes directly to −10%; restart keeps original comparison and restores original if both lose',async()=>{
 const {reconcilePriceCycle,priceTestWindows,kaspiReportWeek,dailySlotTaken}=await import('../src/kaspi-weekly.js');
 const base=Date.parse('2026-12-01T06:00:00Z'), now=base+15*86400000;
 const raise={productId:'p',name:'P',accountId:'a',campaignId:'1',before:1000,after:1100,days:14,startedAt:base,
  weekly:true,automatic:true,priceTestKind:'random',selectionOrders:10};
 let settings={kaspiPriceTests:{p:raise},kaspiWeeklyReports:{[kaspiReportWeek(base).week]:{priceTests:[{...raise}]}}};
 const before=priceTestWindows(raise).baseline;
 const terms={cost:200,automationFeeRate:.15};
 const outcome={before:1000,after:800,beforeOrders:8,afterOrders:5,priceTerms:terms,basis:'orders'};
 const writes=[];
 const applyPrice=async(...args)=>{writes.push(args);return true;};
 // A technical failure creates neither a decision nor a duplicate phase.
 await assert.rejects(reconcilePriceCycle(settings,raise,outcome,now,{baseline:before,lower:900,
  applyPrice:async()=>{throw Error('database temporarily unavailable');}}),/temporarily unavailable/);
 assert.equal(raise.decision,undefined);
 await reconcilePriceCycle(settings,raise,outcome,now,{baseline:before,lower:900,applyPrice});
 assert.deepEqual(writes,[[1100,900,200]]);
 assert.equal(raise.decision.reason,'test-opposite-price');
 assert.equal(settings.kaspiWeeklyReports[kaspiReportWeek(base).week].priceTests[0].decision.winner,900);
 settings=JSON.parse(JSON.stringify(settings));
 const lower=settings.kaspiPriceTests.p;
 assert.equal(lower.fetchedAt,undefined);
 assert.equal(lower.before,1100);
 assert.equal(lower.cycleBase.price,1000);
 assert.equal(priceTestWindows(lower).baseline,before);
 assert.equal(dailySlotTaken(settings,now,'random'),false);
 const close=now+16*86400000;
 await reconcilePriceCycle(settings,lower,{...outcome,after:900},close,{baseline:before,lower:null,applyPrice});
 assert.deepEqual(writes.at(-1),[900,1000,undefined]);
 assert.equal(lower.decision.reason,'net-profit-restored');
 assert.deepEqual(lower.retestGuard,{price:1000,at:close,cost:200,fee:.15,orders:10});
});

test('price cycle uses summed profit, preserves ties, and cannot waive the margin or a manual edit',async()=>{
 const {oppositePricePlan,priceCycleChoice,priceCycleRetestBlocked}=await import('../src/kaspi-automation-policy.js');
 const {reconcilePriceCycle}=await import('../src/kaspi-weekly.js');
 const test={productId:'p',startedAt:1,before:1000,after:1100};
 const metrics={cost:200,automationFeeRate:.15};
 assert.equal(oppositePricePlan(1000,metrics),900);
 assert.equal(oppositePricePlan(1000,{...metrics,cost:600}),null);
 assert.equal(priceCycleChoice(test,{before:200,after:200},900).price,1100);
 assert.equal(priceCycleChoice(test,{before:200,after:199},null).price,1000);
 assert.equal(priceCycleChoice(test,null,900),null);
 const second={...test,after:900,cycleBase:{price:1000,start:10,orders:10}};
 assert.equal(priceCycleChoice(second,{before:200,after:250},null).price,900);
 assert.equal(priceCycleChoice(second,{before:200,after:200},null).price,900);
 const previous={retestGuard:{price:1000,cost:200,fee:.15,orders:10,at:50}};
 const row={price:1000,metrics};
 assert.equal(priceCycleRetestBlocked(previous,row,20,40),true);
 assert.equal(priceCycleRetestBlocked(previous,row,14,60),true);
 assert.equal(priceCycleRetestBlocked(previous,row,15,60),false);
 assert.equal(priceCycleRetestBlocked(previous,{...row,metrics:{...metrics,cost:210}},10,40),false);
 const settings={kaspiPriceTests:{p:test}};
 await reconcilePriceCycle(settings,test,{before:200,after:150,priceTerms:metrics},2,{baseline:1,lower:900,
  applyPrice:async(previous)=>previous===1090});
 assert.equal(test.decision.applied,false);
 assert.equal(settings.kaspiPriceTests.p,test);
});

test('random price directions rely on actual orders and stop at the delivery boundary', async()=>{
 const {randomPricePlan}=await import('../src/kaspi-automation-policy.js');
 const row=(price,fee=.12,cost=160)=>({price,stock:8,metrics:{cost,automationFeeRate:fee}});
 assert.equal(randomPricePlan(row(980),3),null);
 assert.equal(randomPricePlan(row(980),4).nextPrice,882);
 assert.equal(randomPricePlan(row(980),10).nextPrice,882);
 assert.equal(randomPricePlan(row(900),11).nextPrice,990);
 assert.equal(randomPricePlan(row(980),11).nextPrice,999);
 assert.equal(randomPricePlan(row(990),11).nextPrice,999);
 assert.equal(randomPricePlan(row(999),10).nextPrice,900);
 assert.deepEqual([randomPricePlan(row(999),11).nextPrice,randomPricePlan(row(999),11).crossesDelivery],[1199,true]);
 assert.equal(randomPricePlan(row(999,.5),11),null);
 assert.equal(randomPricePlan(row(999,.12,650),11),null);
 assert.equal(randomPricePlan(row(1199),11).nextPrice,1318);
});

test('a successful 999 test can anchor the next comparison; an unprofitable crossing restores 999',async()=>{
 const {startDailyTest,priceTestWindows,reconcilePriceCycle}=await import('../src/kaspi-weekly.js');
 const at=Date.parse('2026-12-01T09:00:00+05:00'), day=86400000;
 const prior={productId:'p',before:980,after:999,startedAt:at,fetchedAt:at,days:14,
   decision:{at:at+15*day,reason:'net-profit-kept',applied:true}};
 const settings={kaspiPriceTests:{p:prior}};
 const next=await startDailyTest(settings,{productId:'p',price:999,nextPrice:1199,crossesDelivery:true,
   priceTestKind:'random',orderCount:11},'a',at+16*day,async()=>true);
 assert.ok(next.crossesDelivery);
 const reloaded=JSON.parse(JSON.stringify(settings)).kaspiPriceTests.p;
 const baseline=priceTestWindows(prior).exposureStart;
 assert.equal(priceTestWindows(reloaded).baseline,baseline);
 assert.equal(reloaded.deliveryBaseline.priorStartedAt,prior.startedAt);
 const writes=[];
 await reconcilePriceCycle(settings,reloaded,{before:1000,after:999},at+32*day,{
   baseline,lower:900,applyPrice:async(...args)=>{writes.push(args);return true;}});
 assert.deepEqual(writes,[[1199,999,undefined]]);
 assert.equal(reloaded.decision.reason,'net-profit-restored');
});

test('weekly plans hold only affected products and preserve all existing write protections',async()=>{
 const {buildWeeklyBidPlans}=await import('../src/kaspi-weekly.js');
 const now=Date.parse('2027-01-04T10:00:00+05:00');
 const rows=['good','bad','out','price','feed','ambiguous'].map(productId=>({productId,sku:productId,metrics:{bid:39},stock:productId==='out'?0:10,price:990}));
 const report={incomplete:true,automationIncomplete:false,weeklyTotals:{products:rows.map(({productId})=>({productId,automationProfit:productId==='bad'?null:200,automationHold:productId==='bad'?'Нет себестоимости':null}))}};
 const comparison={...report,weeklyTotals:{products:rows.map(({productId})=>({productId,automationProfit:100}))}};
 const data={entries:rows,campaignsByProduct:new Map(rows.map(({productId})=>[productId,productId==='ambiguous'?2:1])),
  report,comparison,feed:{ready:true,lastFetchedAt:now,missingOffers:[{productId:'feed'}]},priceChanges:[{productId:'price'}],settings:{},now};
 const plans=buildWeeklyBidPlans(data);
 assert.deepEqual(plans.map(({productId,plannedBid})=>[productId,plannedBid]),[['good',42],['bad',39],['out',39],['price',39],['feed',39]]);
 assert.equal(plans[1].reason,'Нет себестоимости');
 assert.match(plans[2].reason,/остатка/);
 assert.match(plans[3].reason,/Цена менялась/);
 assert.match(plans[4].reason,/выгрузке/);
 assert.ok(buildWeeklyBidPlans({...data,comparison:null}).every(row=>row.bid===row.plannedBid));
 assert.ok(buildWeeklyBidPlans({...data,report:{...report,automationIncomplete:true,automationIssues:{globalReasons:['История заказов неполная']}}}).every(row=>row.bid===row.plannedBid));
 assert.ok(buildWeeklyBidPlans({...data,feed:{...data.feed,lastFetchedAt:undefined}}).every(row=>row.bid===row.plannedBid));
});

test('daily price selection joins verified advertisement product code to seller offer without guessing',async()=>{
 const {resolveDailyPriceOffer,pickDailyPriceCandidates}=await import('../src/kaspi-weekly.js');
 const feed=[{sku:'seller-123',productId:'p',stock:10,name:'Товар'}];
 const campaign={products:new Map([['ad',{sku:'market-456',productId:'p'}]])};
 const row={sku:'market-456'};
 const resolved=resolveDailyPriceOffer(row,campaign,feed,new Set());
 assert.deepEqual(resolved,{offer:feed[0]});
 assert.equal(resolveDailyPriceOffer(row,campaign,feed,new Set(['seller-123'])).reason,'offer-missing-in-feed');
 assert.equal(resolveDailyPriceOffer(row,campaign,[...feed,{sku:'another',productId:'p',stock:10}],new Set()).reason,'multiple-seller-offers');
 assert.equal(resolveDailyPriceOffer(row,campaign,[...feed,{sku:'market-456',productId:'wrong',stock:10}],new Set()).reason,'conflicting-seller-sku');
 assert.equal(resolveDailyPriceOffer(row,{products:new Map([['ad',{sku:row.sku,productId:''}]])},feed,new Set()).reason,'unlinked-or-conflicting-ad-sku');
 assert.equal(resolveDailyPriceOffer(row,null,feed,new Set()).reason,'no-seller-offer');
 const skipped=[];
 const plan=pickDailyPriceCandidates({entries:[{...resolved.offer,advertisingSku:row.sku,price:990,metrics:{cost:180,automationFeeRate:.12}}],
   inStock:new Set(),orderCounts:new Map([['p',12]]),mandatory:true,random:true,choose:()=>0,onSkip:(row,reason,orders)=>skipped.push([row.productId,reason,orders])});
 assert.equal(plan.random.nextPrice,999);
 assert.deepEqual(skipped,[['p','mandatory-four-or-more-orders',12]]);
});

test('completed cap tests use own numeric profit despite an unrelated identified ad expense',async()=>{
 const {bidTestOutcome}=await import('../src/kaspi-weekly.js');
 const report={incomplete:true,automationIncomplete:false,automationIssues:{unmatchedAdRows:[{sku:'foreign'}]},
   weeklyTotals:{products:[{productId:'p',profit:123,orderCount:4,orders:2,clicks:10}]}};
 assert.deepEqual(bidTestOutcome(report,'p','own'),{profit:123,orders:4,adOrders:2,clicks:10});
 assert.equal(bidTestOutcome(report,'p','foreign'),null);
 assert.equal(bidTestOutcome({...report,automationIncomplete:true},'p','own'),null);
});
