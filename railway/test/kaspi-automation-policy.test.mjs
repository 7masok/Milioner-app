import assert from 'node:assert/strict';
import test from 'node:test';
import {allocateAssisted,kaspiDelivery2026,optedIn,pricePlan,weeklyDecision} from '../src/kaspi-automation-policy.js';

test('automation is per account+campaign, explicit and default OFF',()=>{
  const row={accountId:'5',campaignId:'8'};
  assert.equal(optedIn({},row),false);
  assert.equal(optedIn({kaspiAutomationCampaigns:{'5:8':false}},row),false);
  assert.equal(optedIn({kaspiAutomationCampaigns:{'8:8':true}},row),false);
  assert.equal(optedIn({kaspiAutomationCampaigns:{'5:8':true}},row),true);
});
test('weekly bid follows profit change, not rating or a 30-cap',()=>{
  assert.equal(weeklyDecision(100,200,50).bid,53);
  assert.equal(weeklyDecision(200,100,4).bid,3);
  assert.equal(weeklyDecision(-200,-100,40).bid,40);
  assert.equal(weeklyDecision(200,200,30).bid,30);
  assert.equal(weeklyDecision(null,200,30).bid,30);
});
test('whole-order price tier and margin including advertising',()=>{
  assert.equal(kaspiDelivery2026(990),57);
  assert.equal(kaspiDelivery2026(1000),173);
  const low={price:1100,stock:6,metrics:{cost:500,automationFeeRate:.1,automationSpend:100,automationAdUnit:30,
    orders:0,totalQty:0,bid:3,score:2}};
  assert.equal(pricePlan(low)?.nextPrice,990);
  assert.equal(pricePlan({...low,metrics:{...low.metrics,cost:800}}),null);
  assert.equal(pricePlan({...low,price:990,metrics:{...low.metrics,cost:600}})?.nextPrice,953);
  const productive={...low,price:990,metrics:{...low.metrics,totalQty:4,totalProfit:500,automationAdUnit:25}};
  assert.equal(pricePlan(productive)?.nextPrice,999);
  assert.equal(pricePlan({...low,metrics:{...low.metrics,automationFeeRate:null}}),null);
});
test('attribution dedupes order aliases, reallocates line profit and excludes ambiguous claims',()=>{
  const order={lines:[{productId:'a',profit:100},{productId:'b',profit:300}]};
  const orders=new Map([['code',order],['id',order]]);
  const a={productId:'a',lines:[{orders:1,orderCodes:['code','id']}]};
  const b={productId:'b',lines:[{orders:1,orderCodes:['code']}]};
  const result=allocateAssisted([{products:new Map([['a',a]])}],orders);
  assert.deepEqual([...result.adjustment],[['a',300],['b',-300]]);
  assert.equal(result.unknown.size,0);
  const ambiguous=allocateAssisted([{products:new Map([['a',a],['b',b]])}],orders);
  assert.equal(ambiguous.adjustment.size,0);
  assert.deepEqual([...ambiguous.unknown],['a','b']);
  assert.equal(allocateAssisted([{products:new Map([['a',{productId:'a',lines:[{orders:1}]}]])}],orders).unknown.has('a'),true);
});

test('mandatory Kaspi test needs 0–3 distinct orders and 28 confirmed stock days, never ad clicks',async()=>{
 const {mandatoryPricePlan}=await import('../src/kaspi-automation-policy.js');
 const candidate={price:990,stock:10,metrics:{cost:160,automationFeeRate:.15}};
 assert.equal(mandatoryPricePlan(candidate,0,28).nextPrice,373);
 assert.equal(mandatoryPricePlan(candidate,3,28).nextPrice,373);
 for(const [orders,days] of [[4,28],[null,28],[0,27]])assert.equal(mandatoryPricePlan(candidate,orders,days),null);
 assert.equal(mandatoryPricePlan({...candidate,price:300},0,28),null);
 assert.equal(mandatoryPricePlan({...candidate,price:1900,metrics:{cost:600,automationFeeRate:.15}},1,28).nextPrice,1263);
});

test('Kaspi price retries resume from durable attempt and coalesce missed daily slots',async()=>{
 const {dailyPriceAttempt}=await import('../src/kaspi-automation-policy.js');
 const day='2026-12-17',next='2026-12-18',now=500000;
 let previous;
 for(const delay of [5,15,30,60,60]){
   previous=dailyPriceAttempt(day,JSON.parse(JSON.stringify(previous||null)),now);
   assert.equal(previous.retryAt-now,delay*60000);
 }
 assert.equal(dailyPriceAttempt(next,previous,now).retryAt-now,5*60000);
});
