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

async function firstThirtyClosingFixture() {
 const {advanceCapBidTest,firstThirtyBidCandidate}=await import('../src/kaspi-weekly.js');
 const day=86400000,hour=3600000;
 const startAt=Date.parse('2026-12-08T00:00:00+05:00'),endAt=startAt+14*day;
 const entry={id:startAt-hour,startedAt:startAt-hour,kind:'first30',startAt,endAt,
  accountId:'1',campaignId:'2',sku:'A',productId:'p',before:15,after:30,baseline:{profit:1000}};
 const base={accountId:'1',campaignId:'2',sku:'A'};
 const connection={accountId:'1',bidChanges:[{...base,at:entry.startedAt,bid:30}],confirmedDays:[]};
 const periods=[], writes=[];
 let live=30, now=endAt, profit=1500, incomplete=false, priceChanges=[], failAfterWrite=false;
 const deps={
  marketing:{
   products:async()=>({products:[{sku:'A',bid:live}]}),
   setBid:async(input)=>{
    writes.push(input.bid);
    assert.equal(connection.bidChanges.some(change=>change.at>=input.unchangedSince
     && !(input.ignoreTestRollback&&change.bidTestRollback===input.ignoreTestRollback)),false);
    live=input.bid;
    connection.bidChanges.push({...base,at:now,bid:live,
     bidTestRollback:input.bidTestRollback,bidTestResume:input.bidTestResume});
    if(failAfterWrite)throw Error('restart after provider applied the bid');
    return {ok:true};
   }
  },
  reportFor:async(_now,{from,to})=>{
   periods.push({from,to});
   return {incomplete,weeklyTotals:{products:[{productId:'p',profit,orderCount:10}]}};
  },
  priceChangesFor:async()=>priceChanges,
  update:async(_test,patch)=>{Object.assign(entry,patch);return true}
 };
 return {entry,periods,writes,connection,
  run:()=>advanceCapBidTest({...entry},connection,now,new Map(),null,deps),
  next:()=>{now+=hour+1},
  confirm:()=>{connection.confirmedDays=Array.from({length:14},(_,index)=>
   new Date(startAt+index*day+5*hour).toISOString().slice(0,10));},
  incomplete:v=>{incomplete=v},
  profit:v=>{profit=v},
  changePrice:()=>{priceChanges=[{productId:'p'}]},
  crash:v=>{failAfterWrite=v},
  manual:bid=>{live=bid;connection.bidChanges.push({...base,at:now,bid})},
  eligible:()=>firstThirtyBidCandidate({stock:1,price:1,metrics:{bid:15,bidProposal:{testBid:30},clicks:50,cpc:15,totalProfit:2000}},[entry],true)};
}

test('late Kaspi report restores the old bid immediately and scores the original 14 days once complete',async()=>{
 const f=await firstThirtyClosingFixture();
 await f.run();
 assert.deepEqual(f.writes,[15]);
 assert.ok(f.entry.restoredAt);
 assert.equal(f.entry.decision,undefined);
 assert.equal(f.eligible(),false);
 f.next(); f.confirm(); f.incomplete(true);
 await f.run();
 assert.deepEqual(f.writes,[15]);
 assert.equal(f.entry.decision,undefined);
 f.next(); f.incomplete(false);
 await f.run();
 assert.deepEqual(f.periods,[{from:'2026-12-08',to:'2026-12-21'},{from:'2026-12-08',to:'2026-12-21'}]);
 assert.deepEqual(f.writes,[15,30]);
 assert.equal(f.entry.decision.reason,'kept');
 assert.equal(f.entry.decision.outcome.profit,1500);
 assert.equal(f.eligible(),false);
});

test('late unprofitable result keeps the restored bid and is recorded without another write',async()=>{
 const f=await firstThirtyClosingFixture();
 await f.run();
 f.next();f.confirm();f.profit(900);
 await f.run();
 assert.deepEqual(f.writes,[15]);
 assert.equal(f.entry.decision.reason,'restored');
 assert.equal(f.entry.decision.outcome.profit,900);
});

test('late profit never overwrites a manual bid while waiting, even the same old bid',async()=>{
 for(const manualBid of [15,18,30]){
  const f=await firstThirtyClosingFixture();
  await f.run();
  f.next(); f.manual(manualBid); f.confirm();
  await f.run();
  assert.deepEqual(f.writes,[15]);
  assert.equal(f.entry.decision.reason,'manual');
  assert.equal(f.entry.decision.bid,manualBid);
 }
});

test('same-period price change is inconclusive, not a measured loss or another test',async()=>{
 const f=await firstThirtyClosingFixture();
 f.confirm(); f.changePrice();
 await f.run();
 assert.deepEqual(f.writes,[15]);
 assert.equal(f.entry.decision.reason,'inconclusive');
 assert.equal(f.entry.decision.outcome,null);
 assert.equal(f.eligible(),false);
});

test('a restart after either bid write does not duplicate the write or lose the verdict',async()=>{
 const f=await firstThirtyClosingFixture();
 f.crash(true);
 await assert.rejects(f.run(),/restart/);
 f.next();f.crash(false);
 await f.run();
 assert.ok(f.entry.restoredAt);
 assert.equal(f.entry.decision,undefined);
 assert.deepEqual(f.writes,[15]);
 f.next();f.confirm();f.crash(true);
 await assert.rejects(f.run(),/restart/);
 f.next();f.crash(false);
 await f.run();
 assert.deepEqual(f.writes,[15,30]);
 assert.equal(f.entry.decision.reason,'kept');
});
