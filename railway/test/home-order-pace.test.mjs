import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import {paceMidnight,paceMarkets,paceDayPart,paceCurve,PACE_DAY as D} from '../src/home-order-pace.js';
const today=Date.parse('2026-12-31T00:00:00+05:00');
const record=(day,items,extra={})=>({generatedAt:day+D+1,day:{bounds:{start:day,end:day+D},ordersReady:true,ordersPartialMarkets:[],events:items.map(([minute,qty,amount])=>[day+minute*60000,amount,qty]),orders:{qty:items.reduce((a,x)=>a+x[1],0),amount:items.reduce((a,x)=>a+x[2],0)},...extra}});
test('365 previous Almaty days, compares cumulative orders through same minute, includes real zeros',()=>{
 assert.equal(paceMidnight(today+24*60000),today);
 const r=[record(today-D,[[5,1,990],[24,2,500],[25,10,1000]]),record(today-2*D,[])];
 const part=paceDayPart({days:r},'Kaspi',today),result=paceCurve([part],['Kaspi'],today);
 assert.equal(result.expectedDays,365);assert.equal(result.days,2);
 assert.equal(result.qty[4],0);assert.equal(result.qty[5],.5);assert.equal(result.qty[24],1.5);assert.equal(result.amount[24],745);assert.equal(result.qty[25],6.5);
});
test('selected stores use the same verified days; no incomplete or current day counted as zero',()=>{
 const a=paceDayPart({days:[record(today-D,[[0,2,200]]),record(today-2*D,[]),record(today,[[0,100,1000]])]},'Kaspi',today);
 const b=paceDayPart({days:[record(today-D,[[0,3,300]]),record(today-2*D,[],{ordersPartialMarkets:['WB']})]},'WB',today);
 const result=paceCurve([a,b],['Kaspi','WB'],today);
 assert.equal(result.days,1);assert.equal(result.qty[0],5);assert.equal(result.amount[0],500);
 assert.equal(paceCurve([a,null],['Kaspi','WB'],today).qty,null);
});
test('unverified dates, outdated partial day, invalid event totals and unknown currency are not invented',()=>{
 const notClosed=record(today-D,[]);notClosed.generatedAt=today-1;
 const invalid=record(today-2*D,[[0,1,100]],{orders:{qty:2,amount:100}});
 const complete=record(today-3*D,[[10,2,100]]);
 const p=paceDayPart({days:[notClosed,invalid,complete]},'WB',today,{amountComparable:false});
 const result=paceCurve([p],['WB3'],today);
 assert.equal(result.days,1);assert.equal(result.qty[10],2);assert.equal(result.amount,null);
});
test('known pre-opening days count as genuine zero, explicit allowed market validation',()=>{
 const p=paceDayPart({days:[],starts:{Kaspi:'2026-12-30'}},'Kaspi',today);
 assert.equal(p.days.length,364);assert.equal(paceCurve([p],['Kaspi'],today).qty[0],0);
 assert.deepEqual(paceMarkets('Kaspi,WB',['Kaspi','WB']),['Kaspi','WB']);assert.equal(paceMarkets('WB,WB',['WB']),null);
});
test('Home badges use actual difference and no unsupported percentage when average is zero',()=>{
 const html=readFileSync(new URL('../../index.html',import.meta.url),'utf8');
 const code=html.slice(html.indexOf('function homePaceDelta('),html.indexOf('function paintHomeOrderPace('));
 const scope=vm.createContext({});vm.runInContext(code,scope);
 assert.equal(scope.homePaceDelta(12,10,'шт.').label,'↑ +20%');
 assert.equal(scope.homePaceDelta(8,10,'₸').label,'↓ −20%');
 assert.equal(scope.homePaceDelta(2,0,'шт.').label,'+2 шт.');
 assert.equal(scope.homePaceDelta(0,0,'шт.').label,'0%');
 assert.equal(scope.homePaceDelta(3,null,'₸'),null);
 assert.match(html,/id="koQtyPace"/);assert.match(html,/id="koAmountPace"/);
 assert.match(html,/renderHomeOrderPace\(allOrderTotals\)/);
 assert.match(html,/orderPeriodMode==='today'&&document\.getElementById\('home'\)/);
});

test('Home paints real annual baseline, reacts to selected stores/period and excludes stale current orders',async()=>{
 const html=readFileSync(new URL('../../index.html',import.meta.url),'utf8');
 const source=html.slice(html.indexOf('const homePaceCache='),html.indexOf('function renderMarketplaceOrders(){'));
 const nodes={home:{classList:{contains:()=>true}},koQtyPace:{},koAmountPace:{}},now=today+24*60000,market=['Kaspi'];
 const ctx=vm.createContext({Date:class extends Date{static now(){return now}},window:{},document:{getElementById:id=>nodes[id]},selectedStoreIds:()=>market,orderPeriodMode:'today',homeCacheVerifiedAt:now,unifiedWarehouseEnabled:true,MILLIONER_API:'https://example.test',AbortSignal,fetch:async()=>({ok:true,json:async()=>({ok:true,today,markets:['Kaspi'],days:365,qty:Array(1440).fill(2),amount:Array(1440).fill(1000)})})});
 vm.runInContext(source+';renderHomeOrderPace({qty:3,amount:800})',ctx);
 await new Promise(r=>setImmediate(r));
 assert.match(nodes.koQtyPace.innerHTML,/↑ \+50%/);
 assert.match(nodes.koAmountPace.innerHTML,/↓ −20%/);
 assert.match(nodes.koQtyPace.innerHTML,/00:24.*365\/365/);
 market.push('WB2');vm.runInContext('paintHomeOrderPace()',ctx);assert.equal(nodes.koQtyPace.hidden,true);
 market.pop();ctx.orderPeriodMode='yesterday';vm.runInContext('paintHomeOrderPace()',ctx);assert.equal(nodes.koQtyPace.hidden,true);
 ctx.orderPeriodMode='today';ctx.homeCacheVerifiedAt=today-1;vm.runInContext('paintHomeOrderPace()',ctx);assert.equal(nodes.koQtyPace.textContent,'Жду актуальные заказы');
});
