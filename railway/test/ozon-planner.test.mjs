import test from 'node:test';
import assert from 'node:assert/strict';
import {collectSnapshot,createOzonReader,parseOzonJson} from '../src/ozon-planner/collector.js';
import {buildPrepared,displayPlannerState,emptyConfiguration,validateConfiguration,today} from '../src/ozon-planner/model.js';
const fixed=Date.parse('2026-10-17T13:00:00Z');
function fixture({badStock=false,hasNext=false}={}){const calls=[];return {calls,api:async(path,body)=>{calls.push({path,body});switch(path){
 case '/v3/supply-order/list':return {order_ids:['9007199254740997'],last_id:''};
 case '/v3/supply-order/get':return {orders:[{order_id:'9007199254740997',state:'IN_TRANSIT',state_updated_date:'2026-10-17',dropoff_warehouse:{warehouse_id:480,name:'Алматы'},timeslot:{timeslot:{from:'2026-10-17T09:00:00Z'},timezone_info:{offset:'+05:00'}},supplies:[{supply_id:'2000069871819',bundle_id:'50',macrolocal_cluster_id:42,state:'IN_TRANSIT',storage_warehouse:{warehouse_id:70,name:'Ростов'},is_crossdock:true}]}]};
 case '/v1/cargoes/get':return {supply:[{supply_id:'2000069871819',cargoes:[{cargo_id:'5',tracking_info:{date:'2026-10-29',type:'EXPECTED_ARRIVAL',status:'ON_TRANSIT_WAREHOUSE'}}]}]};
 case '/v1/supply-order/bundle':return {items:[{sku:'4161490186',name:'Малина 24',quantity:5}],has_next:hasNext,last_id:hasNext?'same':''};
 case '/v1/cluster/list':return {clusters:[{macrolocal_cluster_id:42,name:'Ростов'}]};
 case '/v3/product/list':return {result:{items:[{sku:'4626428205',offer_id:'Лимон'}],last_id:''}};
 case '/v1/analytics/stocks':return {items:[{sku:'4161490186',name:'Малина 24',cluster_name:'Ростов',macrolocal_cluster_id:42,available_stock_count:badStock?-1:3,ads_cluster:1}]};
 default:throw Error('unexpected '+path);
 }}};}
test('complete snapshot: supply-only SKU, dates, exact IDs, checkpoint, cached second refresh',async()=>{
 const {api,calls}=fixture(),cache=new Map(),checkpoints=[];const first=await collectSnapshot(api,{cache,now:()=>fixed,today:'2026-10-17',saveBundle:async(k,v)=>checkpoints.push([k,v])});
 assert.deepEqual(calls.find(c=>c.path==='/v1/analytics/stocks').body.skus,['4161490186','4626428205']);assert.equal(first.supplies[0].orderId,'9007199254740997');assert.equal(first.supplies[0].arrivalDate,'2026-10-29');assert.equal(first.supplies[0].timeslotLocal,'2026-10-17T14:00:00');assert.equal(first.rows[0].stock,3);assert.equal(checkpoints.length,1);
 const f=fixture(),second=await collectSnapshot(f.api,{previous:first,cache,now:()=>fixed+1000,today:'2026-10-17'});assert.equal(second.compositionSync.reused,1);assert.equal(f.calls.filter(c=>c.path==='/v1/supply-order/bundle').length,0);assert.ok(f.calls.some(c=>c.path==='/v1/cargoes/get'));assert.ok(f.calls.some(c=>c.path==='/v1/analytics/stocks'));
});
test('partial stock or composition cannot publish a partial snapshot',async()=>{for(const options of [{badStock:true},{hasNext:true}])await assert.rejects(collectSnapshot(fixture(options).api,{today:'2026-10-17',now:()=>fixed}));});
test('catalog follows a cursor after a short page and retains SKUs with no returned analytics row',async()=>{
 const f=fixture(),pages=[];const api=async(path,body)=>{if(path!=='/v3/product/list')return f.api(path,body);pages.push(body.last_id||'');return body.last_id?{result:{items:[{sku:'333',offer_id:'Котики'}],last_id:''}}:{result:{items:[{sku:'111',offer_id:'Лимон'},{sku:'222',offer_id:'Манго'}],last_id:'next'}}};
 const out=await collectSnapshot(api,{today:'2026-10-17',now:()=>fixed});assert.deepEqual(pages,['','next']);assert.equal(out.catalog.find(p=>p.sku==='333').name,'Котики');assert.ok(out.stockRequestedSkus.includes('333'));assert.equal(out.rows.some(p=>p.sku==='333'),false);
});
test('long numeric IDs stay exact and unrelated strings remain unchanged',()=>{const p=parseOzonJson('{"order_ids":[9007199254740997],"sku":4161490186,"name":"9007199254740997"}');assert.equal(p.order_ids[0],'9007199254740997');assert.equal(p.sku,4161490186);assert.equal(p.name,'9007199254740997');});
test('429 respects long Retry-After without blocking and exposes cooldown for persistence',async()=>{let n=1000,calls=0;const api=createOzonReader({clientId:'fixture',apiKey:'fixture'},{now:()=>n,sleep:async(ms)=>{n+=ms;},fetchImpl:async()=>{calls++;return {status:429,ok:false,headers:new Headers({'Retry-After':'60'})};}});await assert.rejects(api('/v1/analytics/stocks',{}),e=>e.retryAt>=61000);assert.equal(calls,1);});
test('server plan includes road and incoming; aliases survive; stock age does not reset on reread',async()=>{const source=await collectSnapshot(fixture().api,{now:()=>fixed,today:'2026-10-17'}),config=emptyConfiguration();config.productNames={'4161490186':'Своя малина'};const result=buildPrepared(config,source),p=result.plans[0];assert.equal(p.lead,12);assert.equal(p.item.stock,3);assert.equal(result.state.shipments[0].qty,5);assert.equal(result.state.productNames['4161490186'],'Своя малина');if(today()==='2026-10-17'){assert.equal(p.inTransitQty,5);assert.equal(p.qty,28);}const next=buildPrepared(config,{...source,asOf:'2026-10-16'},result.state);assert.equal(next.state.items[0].asOf,'2026-10-16');assert.equal(next.plans[0].stale,true);});
test('client configuration cannot overwrite the source or ready plan',()=>{const c=validateConfiguration({...emptyConfiguration(),items:[{stock:999}],plans:[{qty:999}],source:{rows:[]}});assert.equal(c.items,undefined);assert.equal(c.plans,undefined);assert.equal(c.source,undefined);assert.throws(()=>validateConfiguration({...emptyConfiguration(),settings:{cover:0,safety:5,ozonFloor:false}}));});

test("lossless parser preserves fractional sales rates and scientific notation",()=>{const p=parseOzonJson('{"ads_cluster":0.047619047619047616,"daily":1.2345678901234567,"exponent":1.2345678901234567e-3,"id":9007199254740997}');assert.equal(p.ads_cluster,0.047619047619047616);assert.equal(p.daily,1.2345678901234567);assert.equal(p.exponent,1.2345678901234567e-3);assert.equal(p.id,"9007199254740997");});

test('restart resumes incomplete collection but respects successful-slot and error cooldowns',async()=>{const {sourceDue}=await import('../src/ozon-planner/service.js');const now=100000;assert.equal(sourceDue({attempt_at:90000,updated_at:80000,next_allowed_at:999999,last_error:''},now),true);assert.equal(sourceDue({attempt_at:80000,updated_at:90000,next_allowed_at:999999,last_error:''},now),false);assert.equal(sourceDue({attempt_at:90000,updated_at:80000,next_allowed_at:999999,last_error:'HTTP 429'},now),false);assert.equal(sourceDue({attempt_at:90000,updated_at:80000,next_allowed_at:90000,last_error:'HTTP 429'},now),true);});

test('Ozon liquidity and shared cluster identity survive automatic collection', async()=>{
 const f=fixture(),api=async(path,body)=>path==='/v1/analytics/stocks'?{items:[
  {sku:'4161490186',cluster_name:'Ростов',cluster_id:3,available_stock_count:0,ads_cluster:0,turnover_grade_cluster:'WAS_DEFICIT'}
 ]}:f.api(path,body);
 const source=await collectSnapshot(api,{now:()=>fixed,today:'2026-10-17'});
 assert.equal(source.rows[0].clusterId,'42','analytics cluster_id is not a macro cluster ID');
 assert.equal(source.rows[0].ozonLiquidity,'WAS_DEFICIT');
 const prepared=buildPrepared(emptyConfiguration(),source),p=prepared.plans[0];
 assert.equal(p.r,null);assert.match(p.missing,/дефицит/);
 assert.equal(displayPlannerState(prepared.state).routes[0].dropoffId,'480');assert.equal(p.lead,12);
});

test('empty cluster can show an estimated replenishment quantity without guessing a route',()=>{
 const config=emptyConfiguration(),asOf=today();
 const row={sku:'4161490186',name:'Малина',cluster:'Москва',stock:0,daily:0.5,ozonLiquidity:'WAS_DEFICIT'};
 const source={asOf,rows:[row],supplies:[],missingOrderIds:[]};
 const p=buildPrepared(config,source).plans[0];
 assert.equal(p.qty,Math.ceil(0.5*(config.settings.cover+config.settings.safety)));
 assert.equal(p.routePending,true);assert.equal(p.lead,null);assert.equal(p.deadline,undefined);
 const unknown={orderId:'12',cluster:'Москва',state:'IN_TRANSIT',items:[]};
 assert.ok(buildPrepared(config,{...source,supplies:[unknown]}).plans[0].missing);
 assert.ok(buildPrepared(config,{...source,rows:[{...row,stock:2}]}).plans[0].missing);
});

test('cross-dock estimates do not use explicitly direct deliveries',async()=>{
 const f=fixture(),api=async(path,body)=>{
  const data=await f.api(path,body);
  if(path==='/v3/supply-order/get')data.orders[0].supplies[0].is_crossdock=false;
  return data;
 };
 const p=buildPrepared(emptyConfiguration(),await collectSnapshot(api,{now:()=>fixed,today:'2026-10-17'})).plans[0];
 assert.equal(p.lead,null);
});
