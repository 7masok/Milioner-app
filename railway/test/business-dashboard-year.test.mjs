import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFileSync} from 'node:fs';
import {businessCacheKey,validBusinessSnapshot} from '../src/business-dashboard-cache.js';
const source=readFileSync(new URL('../../business-dashboard-v1.js',import.meta.url),'utf8');
const DAY=86400000,NOW=Date.parse('2026-10-17T13:13:00+05:00');
function fixture(saved={period:'year'},unified=false){
 let now=NOW;
 class Clock extends Date{constructor(...args){super(...(args.length?args:[now]))}static now(){return now}}
 const elements=new Map(),storage=new Map([['milioner_business_dashboard_v1',JSON.stringify(saved)]]);
 const el=id=>{if(!elements.has(id))elements.set(id,{id,innerHTML:'',textContent:'',dataset:{},classList:{contains:()=>true,toggle(){}},setAttribute(k,v){this[k]=v},addEventListener(){}});return elements.get(id)};
 for(const id of ['reports','businessDashboard','businessChart','businessPeriodTitle','businessPeriodSub','businessDayNav','businessDayDate','businessDayPrevious','businessDayNext','businessValueMetric','businessValueLabel','businessValue','businessValueMeta','businessYesterdayLabel','businessYesterdayValue','businessYesterdayMeta','businessYesterdayCompare'])el(id);
 const window={WAREHOUSE_SCOPE_CONFIG:{enabled:unified},setTimeout:(cb,delay=0)=>delay?setTimeout(cb,delay).unref():cb(),clearTimeout};const ctx={window,Date:Clock,Intl,Map,Set,console:{warn(){}},state:{},localStorage:{getItem:k=>storage.get(k),setItem:(k,v)=>storage.set(k,v)},document:{readyState:'loading',getElementById:id=>elements.get(id)||null,querySelectorAll:()=>[],addEventListener(){}},fmt:n=>String(n)+' ₸'};
 vm.createContext(ctx);vm.runInContext(source.replace(/\}\)\(\);\s*$/, 'window.testApi={businessPreloadCalendars,businessYearBounds,businessSelectedYearOffset,businessBuckets,businessBuildYearModel,businessYearFromMonths,businessPaint,businessPaintTabs,businessModelKey,businessLoadYearMonth,businessDays,businessMakeDay,businessRememberMonth,businessSaveDays,businessModelFromDays,businessServerRevisions,setServerManaged:()=>{businessServerManaged=true}};})();'),ctx);
 return{ctx,window,api:window.testApi,el,storage,setNow:t=>{now=t}};
}
function monthData(bucket,n=100){return{period:'month',bounds:{start:bucket.start,end:bucket.end},buckets:[{...bucket,orders:n,orderQty:2,orderProfit:20,buyouts:n/2,buyoutQty:1,buyoutProfit:10}],orders:{amount:n,qty:2,profit:20,orderCount:1,coverage:1},summary:{revenue:n/2,qty:1,profit:10}}}
const loader=async bucket=>{const month=monthData(bucket);return{month,samePoint:{...month,orders:{...month.orders,amount:25},summary:{...month.summary,revenue:12.5}}}};
test('year boundaries, leap years, twelve month buckets, and Almaty saved selection',()=>{
 const f=fixture({period:'year',yearDate:'2025-01-01'});assert.equal(f.api.businessSelectedYearOffset(),-1);
 const leap=f.api.businessYearBounds(-2);assert.equal(leap.start,Date.parse('2024-01-01T00:00:00+05:00'));assert.equal(leap.days,366);
 const buckets=f.api.businessBuckets('year',leap);assert.equal(buckets.length,12);assert.equal((buckets[1].end-buckets[1].start)/DAY,29);
 f.api.businessPaintTabs();assert.match(f.el('businessDayDate').innerHTML,/2025 год/);assert.match(f.el('businessPeriodSub').textContent,/по месяцам/);
 f.setNow(Date.parse('2027-01-01T00:05:00+05:00'));assert.equal(f.api.businessSelectedYearOffset(),-2);
});
test('year aggregates months and compares the same calendar date rather than elapsed days of a leap year',async()=>{
 const f=fixture(),requests=[];const model=await f.api.businessBuildYearModel(false,0,async b=>{requests.push(b);return loader(b)});
 assert.equal(requests.length,22);assert.ok(requests.every(b=>b.end-b.start<=31*DAY));
 assert.equal(model.orders.amount,1000);assert.equal(model.summary.revenue,500);assert.equal(model.yesterday.orders.amount,1200);
 assert.equal(model.yesterdayCompare.orders.amount,925);assert.equal(model.yesterdayCompare.summary.revenue,462.5);
 assert.equal(model.yesterdayCompare.yearPartial,false);assert.equal(model.yesterdayCompare.comparisonCutoff,Date.parse('2025-10-17T13:13:00+05:00'));
 assert.equal(model.buckets[10].future,true);assert.equal(model.yearPartial,false);
 assert.ok(validBusinessSnapshot(JSON.parse(JSON.stringify(model)),'year',model.bounds.start));
 f.api.businessPaint(model);assert.match(f.el('businessYesterdayCompare').innerHTML,/прошлый год до 17 окт/);assert.match(f.el('businessYesterdayCompare').innerHTML,/%/);
 const html=f.el('businessChart').innerHTML;assert.equal((html.match(/class="business-x-label"/g)||[]).length,12);assert.match(html,/янв/);assert.match(html,/дек/);assert.doesNotMatch(html,/окт:00/);
});
test('missing months are gaps and partial totals, without invented zero history or percent',async()=>{
 const f=fixture();const model=await f.api.businessBuildYearModel(false,0,async b=>{
  if(b.start<Date.parse('2026-08-01T00:00:00+05:00'))throw Object.assign(Error('missing'),{businessHistoryPending:true});return loader(b);
 });
 assert.equal(model.knownMonths,3);assert.equal(model.expectedMonths,10);assert.equal(model.yearPartial,true);assert.equal(model.orders.amount,300);assert.equal(model.yesterday.unavailable,true);
 f.api.businessPaint(model);assert.match(f.el('businessValue').textContent,/≈ 300/);assert.match(f.el('businessValueMeta').textContent,/3 из 10/);assert.equal(f.el('businessYesterdayValue').textContent,'—');assert.doesNotMatch(f.el('businessYesterdayCompare').innerHTML,/%/);
 const chart=f.el('businessChart').innerHTML;assert.match(chart,/Нет полной истории/);assert.equal((chart.match(/class="business-bar /g)||[]).length,3);
 assert.ok(validBusinessSnapshot(JSON.parse(JSON.stringify(model)),'year',model.bounds.start));
});
test('empty history stays unknown while a confirmed empty month is a real zero',async()=>{
 const f=fixture();const unknown=await f.api.businessBuildYearModel(false,0,async()=>{throw Error('offline')});f.api.businessPaint(unknown);
 assert.equal(f.el('businessValue').textContent,'—');assert.equal((f.el('businessChart').innerHTML.match(/class="business-bar /g)||[]).length,0);
 const zero=await f.api.businessBuildYearModel(false,0,async b=>{const m=monthData(b,0);return{month:m,samePoint:m}});f.api.businessPaint(zero);
 assert.equal(f.el('businessValue').textContent,'0 ₸');assert.equal(zero.yearPartial,false);
});
test('completed selected years compare full years; year cache accepts only January 1 and twelve buckets',async()=>{
 const f=fixture({period:'year',yearDate:'2025-01-01'}),model=await f.api.businessBuildYearModel(false,-1,loader);
 assert.equal(model.orders.amount,1200);assert.equal(model.yesterdayCompare.orders.amount,1200);assert.equal(model.yearPartial,false);
 assert.equal(businessCacheKey('year',Date.parse('2026-01-01T00:00:00+05:00')),'year:'+Date.parse('2026-01-01T00:00:00+05:00'));
 assert.equal(businessCacheKey('year',Date.parse('2026-02-01T00:00:00+05:00')),null);
 assert.ok(validBusinessSnapshot(JSON.parse(JSON.stringify(model)),'year',model.bounds.start));
 model.buckets.pop();assert.equal(validBusinessSnapshot(JSON.parse(JSON.stringify(model)),'year',model.bounds.start),false);
});
test('year arrows, reset and restored selection use the selected year throughout rendering',async()=>{
 const f=fixture();f.ctx.yearLoader=loader;vm.runInContext('businessLoadYearMonth=yearLoader',f.ctx);
 await f.window.renderBusinessDashboard();assert.match(f.el('businessValueLabel').textContent,/2026/);
 await f.window.shiftBusinessDashboardSelection(-1);assert.match(f.el('businessDayDate').innerHTML,/2025/);assert.match(f.el('businessValueLabel').textContent,/2025/);
 assert.equal(JSON.parse(f.storage.get('milioner_business_dashboard_v1')).yearDate,'2025-01-01');
 await f.window.shiftBusinessDashboardSelection(-1);await f.window.shiftBusinessDashboardSelection(-1);assert.equal(f.el('businessDayPrevious').disabled,false);assert.equal(f.api.businessSelectedYearOffset(),-3);
 assert.equal(fixture(JSON.parse(f.storage.get('milioner_business_dashboard_v1'))).api.businessSelectedYearOffset(),-3);
 await f.window.setBusinessDashboardPeriod('year');assert.match(f.el('businessDayDate').innerHTML,/2026/);assert.equal(f.el('businessDayNext').disabled,true);
});
test('year loader reuses ready daily data without a year-sized order or finance request',async()=>{
 const f=fixture(),bounds={start:Date.parse('2026-09-01T00:00:00+05:00'),end:Date.parse('2026-10-01T00:00:00+05:00')};
 f.window.loadBusinessMarketplaceDaily=()=>assert.fail('cached daily basis should be reused');
 for(let t=bounds.start;t<bounds.end;t+=DAY){const d=f.api.businessMakeDay(t,[],{revenue:10,qty:1,profit:2});f.api.businessDays.set(t,{data:d,at:NOW});}
 const out=await f.api.businessLoadYearMonth(bounds,false);assert.equal(out.month.summary.revenue,300);assert.equal(out.month.orders.amount,0);
});

test('server-managed year reads both sets of saved days before evicting either year',async()=>{
 const f=fixture(),requests=[];
 f.window.loadBusinessMarketplaceDaily=()=>assert.fail('saved reports require no direct marketplace reads');
 f.ctx.MILLIONER_API='https://fixture.invalid';
 f.ctx.fetch=async raw=>{
  const url=new URL(raw);
  if(url.pathname.endsWith('-cache'))return {ok:true,json:async()=>({ok:true,version:'calendar-v2',serverManaged:true})};
  assert.ok(url.pathname.endsWith('-days'));
  const from=Number(url.searchParams.get('from')),to=Number(url.searchParams.get('to')),days=[];
  requests.push(from);
  for(let start=from;start<to;start+=DAY)days.push({day:f.api.businessMakeDay(start,[],{revenue:10,qty:1,profit:2}),generatedAt:NOW});
  return {ok:true,json:async()=>({ok:true,version:'calendar-v2',serverManaged:true,days})};
 };
 const model=await f.window.renderBusinessDashboard();
 assert.deepEqual(requests.sort((a,b)=>a-b),[f.api.businessYearBounds(-1).start,f.api.businessYearBounds(0).start]);
 assert.equal(model.knownMonths,10);assert.equal(model.yesterday.knownMonths,12);
 assert.equal(model.yesterday.summary.revenue,3650);
 assert.equal(model.yesterdayCompare.knownMonths,10);
 assert.ok(f.api.businessDays.size<=400);
});

test('combined year includes the same available days as the monthly report',()=>{
 const f=fixture(),now=Date.parse('2026-11-15T02:34:00+05:00');
 f.setNow(now);
 f.api.setServerManaged();
 const bounds=f.api.businessYearBounds(0),end=Date.parse('2026-11-16T00:00:00+05:00');
 const missingDays=new Set([2,3,4,5].map(month=>Date.parse(`2026-0${month}-03T00:00:00+05:00`)));
 for(let t=bounds.start;t<end;t+=DAY){
  if(missingDays.has(t))continue;
  const day=f.api.businessMakeDay(t,[],{revenue:10,qty:1,profit:2});
  day.events=[[t,100,1,20,1,100,1]];
  day.buckets[0].orders=100;
  f.api.businessDays.set(t,{data:day,at:now});
 }
 const year=f.api.businessModelFromDays('year',0);
 const months=Array.from({length:11},(_,i)=>f.api.businessModelFromDays('month',i-10));
 assert.deepEqual(Array.from(year.buckets.slice(0,11),b=>b.orders),months.map(m=>m.orders.amount));
 assert.equal(year.orders.amount,months.reduce((sum,m)=>sum+m.orders.amount,0));
 assert.equal(year.knownMonths,11);
 assert.equal(year.partialMonths,4);
 assert.equal(year.yearPartial,true);
 assert.equal(year.buckets[11].future,true);
 f.api.businessPaint(year);
 assert.match(f.el('businessValue').textContent,/^≈ /);
 assert.match(f.el('businessValueMeta').textContent,/месяцев с пропусками: 4/);
 assert.doesNotMatch(f.el('businessYesterdayCompare').innerHTML,/%/);
 assert.equal((f.el('businessChart').innerHTML.match(/class="business-bar /g)||[]).length,11);
});

test('year chart shows available monthly profit while marketplace finance is incomplete',()=>{
 const f=fixture({period:'year',metric:'buyoutProfit'});
 const bounds=f.api.businessYearBounds(0),buckets=f.api.businessBuckets('year',bounds);
 const incomplete=monthData(buckets[8]);
 incomplete.pending=true;
 incomplete.summary={revenue:120,qty:2,profit:null,knownProfit:42,missingMarkets:['WB2']};
 const unknown=monthData(buckets[7]);
 unknown.summary={revenue:null,qty:null,profit:null,missingMarkets:['WB2']};
 const parts=[];
 parts[7]=unknown;
 parts[8]=incomplete;
 const year=f.api.businessYearFromMonths(bounds,parts);
 const previous=f.api.businessYearFromMonths(f.api.businessYearBounds(-1),[]);
 assert.equal(year.summary.knownProfit,42);
 assert.equal(year.buckets[8].buyoutProfit,42);
 assert.equal(year.buckets[8].buyouts,120);
 assert.equal(year.buckets[7].profitUnavailable,true);
 f.api.businessPaint({...year,yesterday:previous,yesterdayCompare:previous});
 assert.match(f.el('businessChart').innerHTML,/сен · 2026 ≈ 42 ₸/);
 assert.match(f.el('businessChart').innerHTML,/авг · нет полной истории/);
});

test('February 29 aligns to February 28 at the same Almaty time in the previous year',async()=>{
 const f=fixture();f.setNow(Date.parse('2024-02-29T13:13:00+05:00'));
 const bounds={start:Date.parse('2023-02-01T00:00:00+05:00'),end:Date.parse('2023-03-01T00:00:00+05:00')};
 f.window.loadBusinessMarketplaceDaily=()=>assert.fail('use prepared days');
 for(let t=bounds.start;t<bounds.end;t+=DAY)f.api.businessDays.set(t,{data:f.api.businessMakeDay(t,[],{revenue:10,qty:1,profit:2}),at:Date.parse('2024-02-29T13:13:00+05:00')});
 const out=await f.api.businessLoadYearMonth(bounds,false);
 assert.equal(out.samePoint.comparisonCutoff,Date.parse('2023-02-28T13:13:00+05:00'));
 assert.ok(out.samePoint.summary.revenue<=out.month.summary.revenue);
});
test('leaving the year view cancels remaining month reads and cannot paint late results',async()=>{
 const f=fixture();let calls=0;
 await assert.rejects(f.api.businessBuildYearModel(false,0,async b=>{
  calls++;f.window.setBusinessDashboardPeriod('day');return loader(b);
 }),/Выбран другой период/);
 assert.equal(calls,1);assert.doesNotMatch(f.el('businessPeriodTitle').textContent,/Год/);
});

test('year budget stops further month reads and returns only completed months, newest first',async()=>{
 const f=fixture(),seen=[];
 const model=await f.api.businessBuildYearModel(false,0,async bounds=>{seen.push(bounds.start);if(seen.length===3)f.setNow(NOW+25000);return loader(bounds)});
 assert.equal(seen.length,3);assert.equal(new Date(seen[0]+18000000).getUTCMonth(),9);
 assert.equal(model.knownMonths,2);assert.equal(model.yearPartial,true);assert.equal(model.yesterday.unavailable,true);
});
test('different year builds share one work queue instead of overlapping raw month loads',async()=>{
 const f=fixture();let active=0,maximum=0;
 const read=async bounds=>{active++;maximum=Math.max(maximum,active);await new Promise(setImmediate);active--;return loader(bounds)};
 await Promise.all([f.api.businessBuildYearModel(false,0,read),f.api.businessBuildYearModel(false,-1,read)]);
 assert.equal(maximum,1);
});


test('year budget and failed refresh never discard months loaded before the current calculation',async()=>{
 const f=fixture(),bounds=f.api.businessYearBounds(0),buckets=f.api.businessBuckets('year',bounds);
 for(let i=0;i<7;i++)f.api.businessRememberMonth(monthData(buckets[i]),NOW-30*60000);
 let calls=0;const model=await f.api.businessBuildYearModel(false,0,async b=>{calls++;if(calls===3)f.setNow(NOW+25000);return loader(b)});
 assert.equal(calls,3);assert.equal(model.knownMonths,9);assert.equal(model.orders.amount,900);
 assert.equal(model.buckets[0].orders,100);assert.equal(model.buckets[9].orders,100);
});


test('saving a busy 80-day history serializes only the bounded retained slice once',()=>{
 const f=fixture(),start=Date.parse('2026-07-01T00:00:00+05:00');
 for(let i=0;i<80;i++){const day=f.api.businessMakeDay(start+i*DAY,[],{revenue:100,qty:1000,profit:10});day.events=Array.from({length:1000},()=>[start+i*DAY+1000,100,1,10,1,100,1]);f.api.businessDays.set(day.bounds.start,{data:day,at:NOW})}
 let bytes=0;f.ctx.JSON={parse:JSON.parse,stringify(value){const text=JSON.stringify(value);bytes+=text.length;return text}};
 f.api.businessSaveDays();const saved=f.storage.get('milioner_business_days_v2'),rows=JSON.parse(saved).days;
 assert.ok(saved.length<=1500000);assert.ok(bytes<1600000);assert.ok(rows.length>0&&rows.length<80);assert.equal(rows.at(-1).data.bounds.start,start+79*DAY);
});


test('later store jobs do not invalidate composed year days stamped with the oldest contributing store',()=>{
 const f=fixture(),bounds=f.api.businessYearBounds(0),end=Date.parse('2026-10-18T00:00:00+05:00');
 for(let t=bounds.start;t<end;t+=DAY)f.api.businessDays.set(t,{data:f.api.businessMakeDay(t,[],{revenue:10,qty:1,profit:2}),at:NOW});
 f.api.businessServerRevisions.push({from:bounds.start,to:end,at:NOW+1000});
 const year=f.api.businessModelFromDays('year',0);assert.ok(year);assert.equal(year.knownMonths,10);assert.equal(year.unavailable,false);assert.equal(year.summary.revenue,2900);
});

test('prepared calendar requests a single compact model and uses it for all four metrics',async()=>{
 for(const period of ['year','month']){
  const f=fixture({period}),requests=[];
  f.window.BUSINESS_PREPARED_OVERVIEW=true;
  f.window.loadBusinessMarketplaceDaily=()=>{throw Error('unexpected live history request')};
  f.api.setServerManaged();
  f.ctx.MILLIONER_API='https://example.invalid';
  f.ctx.fetch=async url=>{
   requests.push(url);
   assert.match(url,/\/api\/business-dashboard-overview\?/);
   const start=Number(new URL(url).searchParams.get('start'));
   const snapshot={...monthData({start,end:start+28*DAY}),period,pending:true,ordersReady:true,yesterday:{...monthData({start:start-31*DAY,end:start}),unavailable:true}};
   return{ok:true,json:async()=>({version:'calendar-v2',snapshot,generatedAt:NOW})};
  };
  const model=await f.window.renderBusinessDashboard(true);
  assert.equal(model.orders.amount,100);
  for(const metric of ['buyouts','orderProfit','buyoutProfit','orders'])f.window.setBusinessDashboardMetric(metric);
  assert.equal(requests.length,1);
 }
});

test('preload before opening Reports, restore with shuffled stores and isolate other selections',async()=>{
 const stores=['Kaspi','WB','WB2','Ozon'];
 function setup(ids){
  const f=fixture();
  f.window.BUSINESS_PREPARED_OVERVIEW=true;
  f.window.unifiedWarehouseEnabled=true;
  f.ctx.selectedStoreIds=()=>ids;
  f.ctx.MILLIONER_API='https://example.invalid';
  return f;
 }
 const f=setup([...stores].reverse()),calls=[];
 f.el('reports').classList.contains=()=>false;
 f.ctx.fetch=async url=>{
  const q=new URL(url).searchParams,start=Number(q.get('start')),period=q.get('period');
  calls.push(period);
  const previous=monthData({start:start-31*DAY,end:start});
  return {ok:true,json:async()=>({version:'calendar-v2',generatedAt:NOW,snapshot:{
   ...monthData({start,end:start+28*DAY}),market:'all',period,storeSelection:stores.join(','),yesterday:previous,yesterdayCompare:previous
  }})};
 };
 await f.api.businessPreloadCalendars();
 assert.deepEqual(calls,['year','month']);
 const pins=[...f.storage].filter(([k])=>k.includes(':ready:'));
 assert.equal(pins.length,2);
 for(const ids of [stores,['Kaspi','WB']]){
  const reload=setup(ids);
  for(const [key,data] of pins)reload.storage.set(key,data);
  reload.ctx.fetch=async()=>{throw Error('offline')};
  const pending=reload.window.renderBusinessDashboard(false);
  assert.equal(reload.el('businessValue').textContent.includes('100'),ids===stores);
  await pending;
 }
});

test('WB3 is ready before switching from four stores and uses Inferno opening date',async()=>{
 const f=fixture({period:'year'},true),selected=['Kaspi','WB','WB2','Ozon'];
 f.window.BUSINESS_PREPARED_OVERVIEW=true;f.window.unifiedWarehouseEnabled=true;f.window.warehouseScope={enabled:true};
 f.ctx.selectedStoreIds=()=>selected;f.window.getReportMarket=()=>selected.length===1?selected[0]:'all';
 f.ctx.state.settings={infernoSettings:{reportStoreStarts:{WB:'2026-01-05'}}};
 f.ctx.MILLIONER_API='https://example.invalid';
 f.ctx.fetch=async url=>{
  const q=new URL(url).searchParams,start=Number(q.get('start')),period=q.get('period');
  const wb3=q.get('market')==='WB3',previous=monthData({start:start-31*DAY,end:start});
  return {ok:true,json:async()=>({version:'calendar-v2',generatedAt:NOW,snapshot:{
   ...monthData({start,end:start+28*DAY},wb3?317:111),market:wb3?'WB3':'all',period,storeSelection:wb3?'WB3':selected.join(','),
   storeStarts:wb3?'{"WB3":"2026-01-05"}':'{}',yesterday:previous,yesterdayCompare:previous
  }})};
 };
 await f.api.businessPreloadCalendars();
 selected.splice(0,4,'WB3');f.ctx.fetch=async()=>{throw Error('offline')};
 const rendering=f.window.renderBusinessDashboard(false);
 assert.match(f.el('businessValue').textContent,/317/);
 await rendering;
});

test('all 31 nonempty selections from five cached stores add locally, including previous periods and weighted coverage',async()=>{
 const ids=['Kaspi','WB','WB2','WB3','Ozon'];
 for(const period of ['year','month']){
  const selected=[...ids],f=fixture({period},true);
  f.window.BUSINESS_PREPARED_OVERVIEW=true;f.window.unifiedWarehouseEnabled=true;f.window.warehouseScope={enabled:true};
  f.ctx.selectedStoreIds=()=>selected;f.window.getReportMarket=()=>selected.length===1?selected[0]:'all';
  f.ctx.MILLIONER_API='https://example.invalid';
  const calls=[];
  f.ctx.fetch=async url=>{
   calls.push(url);
   const q=new URL(url).searchParams,start=Number(q.get('start')),period=q.get('period');
   function entry(id){
    const n=2**ids.indexOf(id);
    function part(at,amount){
     const model=monthData({start:at,end:at+28*DAY},amount);
     model.orders.coverage=id==='Kaspi'?0:1;
     return {...model,period,market:id,storeSelection:id};
    }
    return {version:'calendar-v2',generatedAt:NOW,snapshot:{...part(start,n),yesterday:part(start-31*DAY,3*n),yesterdayCompare:part(start-31*DAY,2*n)}};
   }
   const data=q.get('market')==='WB3'?entry('WB3'):{stores:Object.fromEntries(ids.filter(x=>x!=='WB3').map(x=>[x,entry(x)]))};
   return {ok:true,json:async()=>data};
  };
  await f.api.businessPreloadCalendars();
  assert.equal(calls.length,4);
  for(let mask=1;mask<=31;mask++){
   selected.splice(0,5,...ids.filter((_,i)=>mask&(1<<i)));
   const result=await f.window.renderBusinessDashboard(false);
   assert.equal(result.orders.amount,mask);
   assert.equal(result.orders.coverage,(mask-(mask&1))/mask);
   assert.equal(result.orders.qty,selected.length*2);
   assert.equal(result.orders.orderCount,selected.length);
   assert.equal(result.summary.revenue,mask/2);
   assert.equal(result.summary.profit,10*selected.length);
   assert.equal(result.buckets[0].orders,mask);
   assert.equal(result.buckets[0].orderProfit,20*selected.length);
   assert.equal(result.yesterday.orders.amount,mask*3);
   assert.equal(result.yesterdayCompare.orders.amount,mask*2);
  }
  assert.equal(calls.length,4);
 }
});
