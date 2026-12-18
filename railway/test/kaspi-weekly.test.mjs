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
 const weak=row('low',50,2), strong=row('high',50,6), stale=row('few',49,12);
 const noAds=row('never'), orderCounts=new Map([['low',5],['high',6],['few',7]]);
 const plan=pickDailyPriceCandidates({entries:[noAds,weak,strong,stale],inStock:new Set(['never']),
   orderCounts,mandatory:true,random:true,choose:()=>0});
 assert.equal(plan.mandatory.productId,'never');
 assert.equal(plan.mandatory.minProfit,100);
 assert.equal(plan.random.productId,'low');
 assert.equal(plan.random.nextPrice,711);
 assert.equal(pickDailyPriceCandidates({entries:[weak,strong,stale],inStock:new Set(),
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

test('price raises keep the same profit, extend once at 30–40%, and roll back a second loss',async()=>{
 const {raisedPriceTestDecision}=await import('../src/kaspi-weekly.js');
 for(const [after,first,second] of [[1100,'keep','keep'],[1000,'keep','keep'],[700,'keep','keep'],
  [699.99,'extend','rollback'],[650,'extend','rollback'],[600,'extend','rollback'],[599.99,'rollback','rollback']]){
  assert.equal(raisedPriceTestDecision({before:1000,after},false),first, String(after));
  assert.equal(raisedPriceTestDecision({before:1000,after},true),second, String(after));
 }
 assert.equal(raisedPriceTestDecision(null,false),null);
 assert.equal(raisedPriceTestDecision({before:0,after:0},true),'keep');
 assert.equal(raisedPriceTestDecision({before:0,after:-1},true),'rollback');
});

test('Kaspi worker retains the original 14-day baseline across one restart-safe extension',async()=>{
 const {finishTests,kaspiReportWeek}=await import('../src/kaspi-weekly.js');
 const day=86400000;
 const at=Date.parse('2026-12-01T00:00:00+05:00');
 const first=at+15*day, second=first+14*day;
 const raised={productId:'a',accountId:'1',campaignId:'20',startedAt:at+1000,fetchedAt:at+2000,
  before:900,after:990,automatic:true,days:14,exposureTracked:true,priceTestKind:'random'};
 const week=kaspiReportWeek(raised.startedAt).week;
 const connection={accountId:'1',confirmedDays:Array.from({length:55},(_,i)=>
  new Date(at+(i-15)*day+5*3600000).toISOString().slice(0,10))};
 for(const [finalProfit,expected,reason] of [[650,900,'profit-rollback'],[1000,990,'profit-kept']]){
  let state={kaspiPriceTests:{a:{...raised}},kaspiAutomationCampaigns:{'1:20':true},
   kaspiWeeklyReports:{[week]:{priceTests:[{...raised}]}}};
  let price=990, evaluation=[], writes=[];
  const deps={
   edit:fn=>fn(state,{}), feed:async()=>({lastFetchedAt:at+2000}),
   report:async(now,{test,from,to})=>{
    evaluation.push({from,to,baseline:test.baselineStartAt,exposure:test.exposureStartAt,days:test.days});
    return {before:1000,after:now===first?650:finalProfit};
   },
   applyPrice:async(_client,id,previous,target)=>{
    assert.equal(id,'a');
    if(price!==previous)return false;
    if(price!==target)writes.push(target);
    price=target;
    return true;
   }
  };
  await finishTests(structuredClone(state),connection,first,deps);
  assert.equal(price,990);
  assert.equal(state.kaspiPriceTests.a.extensionStartedAt,first);
  assert.equal(state.kaspiWeeklyReports[week].priceTests[0].extensionStartedAt,first);
  state=JSON.parse(JSON.stringify(state));
  await finishTests(structuredClone(state),connection,second-1,deps);
  assert.equal(evaluation.length,1);
  await finishTests(structuredClone(state),connection,second,deps);
  assert.equal(price,expected);
  assert.equal(evaluation[0].baseline,at-14*day);
  assert.equal(evaluation[1].baseline,evaluation[0].baseline);
  assert.equal(evaluation[1].exposure,first);
  assert.equal(evaluation[1].days,14);
  assert.deepEqual(writes,expected===990?[]:[900]);
  assert.equal(state.kaspiWeeklyReports[week].priceTests[0].decision.reason,reason);
  await finishTests(structuredClone(state),connection,second+day,deps);
  assert.equal(evaluation.length,2);
 }
});

test('Kaspi price raise retries missing facts and never overwrites a manually set price',async()=>{
 const {finishTests}=await import('../src/kaspi-weekly.js');
 const day=86400000, at=Date.parse('2026-12-01T00:00:00+05:00');
 const first=at+15*day;
 let state={kaspiAutomationCampaigns:{'1:2':true},kaspiPriceTests:{a:{
  productId:'a',accountId:'1',campaignId:'2',automatic:true,days:14,startedAt:at,before:900,after:990
 }}};
 let changes=0;
 const deps={edit:fn=>fn(state,{}),feed:async()=>({lastFetchedAt:at+100}),report:async()=>null,
  applyPrice:async()=>{changes++;return false;}};
 const connection={accountId:'1',confirmedDays:Array.from({length:40},(_,i)=>
  new Date(at+(i-15)*day+5*3600000).toISOString().slice(0,10))};
 await finishTests(structuredClone(state),connection,first,deps);
 const retry=state.kaspiPriceTests.a.retryAt;
 assert.ok(retry>first);
 assert.equal(changes,0);
 await finishTests(structuredClone(state),connection,retry,{...deps,report:async()=>({before:1000,after:650})});
 assert.equal(state.kaspiPriceTests.a.decision.reason,'price-changed');
 assert.equal(state.kaspiPriceTests.a.extensionStartedAt,undefined);
 assert.equal(changes,1);
});
