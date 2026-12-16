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
  const productive={...low,price:990,metrics:{...low.metrics,totalQty:1,totalProfit:500,automationAdUnit:25,priceRaiseHistory:{sales:4,profit:500,adClicks:50,adOrders:1}}};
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

test('Kaspi price raise requires four distinct sales in complete history and a usable ad funnel',()=>{
  const priceRaiseHistory={sales:4,profit:200,adClicks:50,adOrders:1};
  const metrics={cost:100,bid:3,score:2,totalQty:1,totalProfit:200,automationFeeRate:.1,automationSpend:10,
    automationAdUnit:10,priceRaiseHistory};
  const row={price:390,stock:5,metrics};
  assert.equal(pricePlan(row)?.nextPrice,429);
  for(const gap of [{sales:1},{sales:3},{profit:0},{adClicks:29},{adClicks:51},{adClicks:null},{adOrders:null},{adOrders:0}]){
    assert.equal(pricePlan({...row,metrics:{...metrics,priceRaiseHistory:{...priceRaiseHistory,...gap}}}),null);
  }
  assert.equal(pricePlan({...row,metrics:{...metrics,priceRaiseHistory:null}}),null);
  assert.ok(pricePlan({...row,metrics:{...metrics,totalQty:0,orders:0,priceRaiseHistory:null}})?.discount);
});
