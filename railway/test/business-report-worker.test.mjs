import {readFileSync} from 'node:fs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {PGlite} from '@electric-sql/pglite';
import {pool,withDatabaseReadClient} from '../src/db.js';
import {createBusinessReportRuntime} from '../src/business-report-runtime.js';
import {runBusinessReportWorker,businessOzonFeed,reportOrderForecast} from '../src/business-report-worker.js';
import {readBusinessPreparation,queueBusinessReports,wakeBusinessReportRepairs} from '../src/business-report-jobs.js';
import {sourceRevision,composeBusinessSelection} from '../src/business-dashboard-cache.js';
const DAY=86400000,FROM=Date.parse('2026-07-01T00:00:00+05:00');
const state=()=>({settings:{},products:[{id:'p',name:'Toy',kaspi:'s',wb:'s',wb2:'s',ozon:'s',cost:100}],sales:[],purchases:[],kaspiOrderFeed:[],kaspiAdExpenses:[]});
const completed={id:'a',status:'COMPLETED',creationDate:FROM,completionDate:FROM+3600000,totalPrice:1000,lines:[{entryId:'e',merchantCode:'s',quantity:2,totalPrice:1000}]};
const order={market:'Kaspi',orderId:'a',entryId:'e',creationDate:FROM,status:'COMPLETED',qty:2,totalPrice:1000,productId:'p'};
test('server calculation needs no DOM, browser, timers or network; Kaspi daily ads are not repeated across days',async()=>{
 const s=state();s.kaspiAdExpenses=[{id:'ads',campaignName:'one',fromDate:'2026-07-01',toDate:'2026-07-02',importedAt:1,lines:[{date:'2026-07-01',amount:20,productId:'p'}]}];
 const paths=[],r=createBusinessReportRuntime({state:s,market:'Kaspi',now:FROM+DAY,readApi:async path=>{paths.push(path);return{ok:true,orders:[completed],returns:[]}}});
 const productSink=[],unitProfit=await r.forecast(),days=await r.calculate({from:FROM,to:FROM+2*DAY,orders:[order,{...order,orderId:'cancel',status:'CANCELLED'}],unitProfit,productSink});
 assert.equal(productSink.length,2);assert.equal(productSink[0].rows[0].productId,'p');assert.equal(productSink[0].rows[0].buyouts.qty,2);assert.ok(Math.abs(productSink[0].rows[0].buyouts.profit-510.114)<.0001);
 assert.equal(days.length,2);assert.equal(days[0].orders.amount,1000);assert.equal(days[0].orders.orderCount,1);assert.equal(days[0].orders.qty,2);assert.equal(days[0].summary.cost,200);
 assert.equal(days[0].summary.ads,20);assert.equal(days[1].summary.ads,0);assert.ok(Math.abs(days[0].summary.profit-510.114)<.0001);assert.ok(Math.abs(days[0].orders.profit-510.114)<.0001);
 assert.ok(paths.every(p=>p.startsWith('/api/kaspi-report-orders?')));
});
test('WB1 and WB2 keep seller-price finances, realized cost and unknown profit unchanged on the server',async()=>{
 for(const market of ['WB','WB2']){
  const summary={retailAmount:1000,forPay:800,acquiring:20,delivery:50,advertising:30,financeAvailable:true,financeRowCount:1},product={productId:'p',qty:2,saleQty:2,netBeforeCost:700,realizedCostKzt:200,realizedCostEstimated:false};
  const r=createBusinessReportRuntime({state:state(),market,now:FROM+DAY,readApi:async path=>path.includes('summary')?summary:{ok:true,products:[product],daily:[{day:'2026-07-01',summary,products:[product]}]}});
  const productSink=[],u=await r.forecast(),days=await r.calculate({from:FROM,to:FROM+DAY,orders:[{...order,market}],unitProfit:u,productSink});
  assert.equal(productSink[0].rows[0].buyouts.qty,2);assert.equal(productSink[0].rows[0].buyouts.profit,500);
  assert.equal(days[0].summary.revenue,1000);assert.equal(days[0].summary.profit,520);assert.equal(days[0].orders.profit,500);assert.equal(days[0].summary.cost,200);
  const unknown=createBusinessReportRuntime({state:state(),market,now:FROM+DAY,readApi:async()=>({ok:true,daily:[{day:'2026-07-01',summary:{},products:[]}]})});
  assert.equal((await unknown.calculate({from:FROM,to:FROM+DAY,orders:[]}))[0].summary.profit,null);
 }
});
test('Ozon uses finance operation date for sales and real posting creation/delivery dates for orders',async()=>{
 const payload={configured:true,accounts:[{account:'oz',postings:{from:'2025-01-01T00:00:00Z',to:'2026-08-01T00:00:00Z',rows:[{posting_number:'n',created_at:new Date(FROM).toISOString(),delivered_date:new Date(FROM+DAY).toISOString(),status:'delivered',products:[{sku:'s',quantity:2,price:500}]}]},finance:{from:'2025-01-01T00:00:00Z',to:'2026-08-01T00:00:00Z',rows:[{operation_date:new Date(FROM+DAY).toISOString(),operation_type_name:'Продажа',amount:1000,accruals_for_sale:1000,items:[{sku:'s'}],posting:{posting_number:'n'},currency_code:'KZT'}]}}]};
 const s=state(),feed=businessOzonFeed(payload,s.products),r=createBusinessReportRuntime({state:s,market:'Ozon',now:FROM+2*DAY,readApi:async()=>payload});
 const productSink=[],days=await r.calculate({from:FROM,to:FROM+2*DAY,orders:feed,ozonFeed:feed,productSink});
 assert.equal(productSink[1].rows[0].buyouts.qty,2);assert.equal(productSink[1].rows[0].buyouts.profit,800);
 assert.equal(days[0].orders.amount,1000);assert.equal(days[1].orders.amount,0);assert.equal(days[0].summary.revenue,0);assert.equal(days[1].summary.revenue,1000);assert.equal(days[1].summary.profit,800);
});
test('prepared custom-store combinations keep known sums and explicitly flag missing stores',()=>{
 const day={market:'Kaspi',storeStarts:'{}',period:'day',bounds:{start:FROM,end:FROM+DAY},buckets:Array.from({length:24},(_,h)=>({start:FROM+h*3600000,end:FROM+(h+1)*3600000,orders:h?0:100,orderQty:h?0:2})),orders:{amount:100,qty:2,profit:20,coveredAmount:100,coveredQty:2,orderCount:1,coverage:1},events:[],summary:{revenue:80,qty:1,profit:10},pending:false,ordersReady:true};
 const out=composeBusinessSelection([{sourceRevision:'a',days:[{day,generatedAt:FROM+3*DAY,fresh:true}]},null],['Kaspi','WB3'],FROM,FROM+DAY,FROM+4*DAY);
 assert.equal(out.serverManaged,true);assert.equal(out.days.length,1);assert.equal(out.days[0].day.storeSelection,'Kaspi,WB3');assert.equal(out.days[0].day.orders.amount,100);assert.equal(out.days[0].day.summary.revenue,80);assert.equal(out.days[0].day.summary.profit,null);assert.deepEqual(out.days[0].day.ordersPartialMarkets,['WB3']);
});
test('database read contexts are isolated between concurrent calculations',async()=>{
 const a={query:async()=>({rows:[{n:'a'}]})},b={query:async()=>({rows:[{n:'b'}]})};
 const result=await Promise.all([withDatabaseReadClient(a,async()=>{await new Promise(r=>setImmediate(r));return pool.query('SELECT 1')}),withDatabaseReadClient(b,()=>pool.query('SELECT 1'))]);
 assert.deepEqual(result.map(r=>r.rows[0].n),['a','b']);
});
async function database(){
 const db=new PGlite();await db.exec(`CREATE TABLE warehouse_state(id int,revision bigint,payload text);INSERT INTO warehouse_state VALUES(1,1,'{}');
 CREATE TABLE marketplace_credentials(provider text,updated_at bigint);CREATE TABLE sync_runs(finished_at bigint,ok int);CREATE TABLE wb_finance_sync_runs(finished_at bigint,finance_ok int);CREATE TABLE wb_ad_costs(updated_at bigint);CREATE TABLE warehouse_sales(updated_at bigint);CREATE TABLE product_links(updated_at bigint);CREATE TABLE ozon_fbo_cache(updated_at bigint,payload jsonb);CREATE TABLE wb_sales_live_state(last_success_at bigint);CREATE TABLE wb_order_history(updated_at bigint);CREATE TABLE kaspi_order_history(updated_at bigint);CREATE TABLE kaspi_order_history_state(id int,payload jsonb);
 CREATE TABLE business_dashboard_cache(cache_key text primary key,version text,source_revision text,payload jsonb,generated_at bigint);
 CREATE TABLE business_report_jobs(job_key text primary key,market text,range_from bigint,range_to bigint,priority int default 0,next_at bigint default 0,started_at bigint default 0,completed_at bigint default 0,source_revision text default '',last_error text default '');`);
 await db.query('INSERT INTO business_report_jobs(job_key,market,range_from,range_to) VALUES($1,$2,$3,$4)',['job','Kaspi',FROM,FROM+DAY]);return db;
}
async function knownDay(){return(await createBusinessReportRuntime({state:state(),market:'Kaspi',now:FROM+DAY,readApi:async()=>({ok:true,orders:[completed],returns:[]})}).calculate({from:FROM,to:FROM+DAY,orders:[order]}))[0]}
test('closed-browser worker saves a consistent result despite a concurrent input update and keeps the archive interval',async()=>{
 const db=await database(),original=pool.query;let released=false,reads=0,changed=false;const sql=[];
 const client={release(){released=true},async query(q,args){sql.push(q);if(q.includes('pg_try_advisory_lock'))return{rows:[{locked:true}]};if(q.includes('pg_advisory_unlock'))return{rows:[]};const result=await db.query(q,args);if(q==='COMMIT'&&!changed){changed=true;await db.query('UPDATE warehouse_state SET revision=2')}return result}};
 pool.query=(...args)=>db.query(...args);
 try{const day=await knownDay(),out=await runBusinessReportWorker({clientPool:{connect:async()=>client},calculate:async(_job,{client})=>{const check=await client.query('SHOW transaction_read_only');assert.equal(check.rows[0].transaction_read_only,'on');reads++;return[day]}});
  assert.equal(out.days,1);assert.equal(reads,1);assert.equal(released,true);
  const saved=(await db.query('SELECT * FROM business_dashboard_cache')).rows;assert.equal(saved.length,1);assert.equal(saved[0].payload.orders.amount,1000);assert.notEqual(saved[0].source_revision,await sourceRevision());
  const prepared=await readBusinessPreparation(pool,'Kaspi',{from:FROM,to:FROM+DAY});assert.equal(prepared.saved,1);assert.equal(prepared.orders,1);assert.equal(prepared.finance,1);assert.deepEqual(prepared.byMarket,[{market:'Kaspi',orders:1,finance:1}]);
  const job=(await db.query('SELECT * FROM business_report_jobs')).rows[0];assert.equal(job.last_error,'');assert.equal(Number(job.next_at)-Number(job.completed_at),7*DAY);
  assert.ok(sql.every(q=>!/^(UPDATE|INSERT INTO|DELETE FROM) (warehouse_state|warehouse_products|warehouse_sales|warehouse_purchases|marketplace_order_lines|reservations)/.test(q)));
 }finally{pool.query=original;await db.close()}
});
test('saved archive is reused and source repairs wake only affected markets and dates',async()=>{
 const db=await database(),original=pool.query,now=FROM+15*DAY,completed=now-DAY;
 pool.query=(...args)=>db.query(...args);
 const client={release(){},async query(q,args){if(q.includes('pg_try_advisory_lock'))return {rows:[{locked:true}]};if(q.includes('pg_advisory_unlock'))return {rows:[]};return db.query(q,args)}};
 try{
  const day={...await knownDay(),serverPrepared:true};
  await db.query('INSERT INTO business_dashboard_cache VALUES($1,$2,$3,$4,$5)',['base:'+FROM+':Kaspi','calendar-v2','prior',JSON.stringify(day),completed]);
  await db.query('UPDATE business_report_jobs SET started_at=$1,completed_at=$1',[completed]);
  let calculations=0;
  const run=()=>runBusinessReportWorker({clientPool:{connect:async()=>client},now,calculate:async()=>{calculations++;return [day]}});
  await run();
  assert.equal(calculations,0);
  assert.equal(Number((await db.query("SELECT next_at FROM business_report_jobs WHERE job_key='job'")).rows[0].next_at),completed+7*DAY);
  await db.query('INSERT INTO business_report_jobs(job_key,market,range_from,range_to,next_at) VALUES ($1,$2,$3,$4,$5),($6,$7,$8,$9,$5),($10,$11,$3,$4,$5)',
   ['ozon','Ozon',FROM,FROM+DAY,now+DAY,'other','Kaspi',FROM+DAY,FROM+2*DAY,'wb','WB']);
  await db.query('INSERT INTO kaspi_order_history_state(id,payload) VALUES (1,$1)',[JSON.stringify({repairRevisions:[{from:FROM,to:FROM+DAY,at:now-1000}]})]);
  await db.query('INSERT INTO ozon_fbo_cache(updated_at,payload) VALUES ($1,$2)',[now,JSON.stringify({postings:{reconciliation:{repairedDays:{'2026-07-01':now-500}}}})]);
  await wakeBusinessReportRepairs(db,now);
  const {rows}=await db.query('SELECT job_key FROM business_report_jobs WHERE next_at<=$1 ORDER BY job_key',[now]);
  assert.deepEqual(rows.map(row=>row.job_key),['job','ozon']);
  await db.query("UPDATE business_report_jobs SET next_at=$1 WHERE job_key='ozon'",[now+DAY]);
  await run();
  assert.equal(calculations,1);
  await wakeBusinessReportRepairs(db,now);
  assert.equal((await db.query("SELECT priority FROM business_report_jobs WHERE job_key='job'")).rows[0].priority,0);
 }finally{pool.query=original;await db.close()}
});

test('order forecasts share one result per short interval and refresh partial results sooner',async()=>{
 let reads=0;
 const runtime={forecast:async()=>{reads++;return Object.assign(new Map(),{incompleteSources:reads===2?['Ozon']:[]})}};
 const first=await reportOrderForecast(runtime,FROM);
 assert.equal(await reportOrderForecast(runtime,FROM+60_000),first);
 const partial=await reportOrderForecast(runtime,FROM+15*60_000);
 assert.deepEqual(partial.incompleteSources,['Ozon']);
 assert.equal(await reportOrderForecast(runtime,FROM+16*60_000),partial);
 assert.notEqual(await reportOrderForecast(runtime,FROM+17*60_000),partial);
 assert.equal(reads,3);
});

test('failed persistence rolls back the whole batch, retains the prior report and leaves a retry on the server',async()=>{
 const db=await database(),original=pool.query;let fail=true;const prior=await knownDay();prior.orders.amount=77;
 await db.query('INSERT INTO business_dashboard_cache VALUES($1,$2,$3,$4,$5)',['base:'+FROM+':Kaspi','calendar-v2','prior',JSON.stringify(prior),1]);
 const client={release(){},async query(q,args){if(q.includes('pg_try_advisory_lock'))return{rows:[{locked:true}]};if(q.includes('pg_advisory_unlock'))return{rows:[]};if(fail&&q.startsWith('UPDATE business_report_jobs SET completed_at')){fail=false;throw Error('fixture write failure')}return db.query(q,args)}};
 pool.query=(...args)=>db.query(...args);
 try{const out=await runBusinessReportWorker({clientPool:{connect:async()=>client},calculate:async()=>[await knownDay()]});assert.match(out.error,/fixture write failure/);const row=(await db.query('SELECT payload FROM business_dashboard_cache')).rows[0];assert.equal(row.payload.orders.amount,77);assert.match((await db.query('SELECT last_error FROM business_report_jobs')).rows[0].last_error,/fixture write failure/)}finally{pool.query=original;await db.close()}
});

test('requested ranges coalesce with the persistent history grid rather than creating overlapping month jobs',async()=>{
 const db=await database(),old=pool.query;pool.query=(...args)=>db.query(...args);
 try{await queueBusinessReports('Kaspi',FROM,FROM+3*DAY);await queueBusinessReports('Kaspi',FROM+DAY,FROM+4*DAY);const rows=(await db.query("SELECT * FROM business_report_jobs WHERE job_key<>'job'")).rows;assert.equal(rows.length,1);assert.ok(Number(rows[0].range_from)<=FROM);assert.equal(Number(rows[0].range_to),FROM+4*DAY)}finally{pool.query=old;await db.close()}
});

test('reading or re-seeding respects the timer and extensions wait for the morning slot',async()=>{
 const db=await database(),old=pool.query;pool.query=(...args)=>db.query(...args);
 try{
  const now=FROM+7*DAY;
  await queueBusinessReports('Kaspi',FROM,FROM+2*DAY,{now,priority:0});
  await db.query("UPDATE business_report_jobs SET next_at=$1 WHERE job_key<>'job'",[now+DAY]);
  await queueBusinessReports('Kaspi',FROM,FROM+2*DAY,{now,priority:1});
  const row=async()=> (await db.query("SELECT * FROM business_report_jobs WHERE job_key<>'job'")).rows[0];
  assert.equal(Number((await row()).next_at),now+DAY);
  await queueBusinessReports('Kaspi',FROM,FROM+3*DAY,{now,priority:1});
  assert.equal(Number((await row()).next_at),now+9*3600000);
 }finally{pool.query=old;await db.close()}
});
test('a missing forecast source does not block another store calculation',async()=>{
 const r=createBusinessReportRuntime({state:state(),market:'Kaspi',forecastMarkets:['Kaspi','WB2'],now:FROM+DAY,readApi:async path=>{if(path.includes('market=WB2'))throw Error('fixture source unavailable');return{ok:true,orders:[completed],returns:[]}}});
 const u=await r.forecast();assert.deepEqual(u.incompleteSources,['WB2']);assert.equal(u.get('p').sources.Kaspi.qty,2);assert.equal((await r.calculate({from:FROM,to:FROM+DAY,orders:[order],unitProfit:u}))[0].summary.revenue,1000);
});

test('the report worker starts for both the main warehouse and the WB3 service',()=>{
 const source=readFileSync(new URL('../src/server.js',import.meta.url),'utf8'),startup=source.slice(source.indexOf("const server = app.listen"));
 assert.ok(startup.indexOf('startBusinessReportProcess();')>=0);assert.ok(startup.indexOf('startBusinessReportProcess();')<startup.indexOf("if(config.storeProfile!=='WB3')"));
});

test('the WB2 transit audit separates terminal evidence, missing margin and forecast',async()=>{
 const product={productId:'p',qty:2,saleQty:2,netBeforeCost:700,realizedCostKzt:200,realizedCostEstimated:false};
 const runtime=createBusinessReportRuntime({state:state(),market:'WB2',now:FROM+DAY,readApi:async path=>
  path.includes('summary')?{financeAvailable:true,financeRowCount:1,forPay:800}:{products:[product]}});
 const base={market:'WB2',state:'READY_FOR_PICKUP',status:'CONFIRM',qty:1,creationDate:FROM,productId:'p'};
 const result=await runtime.auditBuyerTransit([
  {...base,orderId:'a',entryId:'a'},
  {...base,orderId:'b',entryId:'b',buyerTransitClosed:true},
  {...base,orderId:'c',entryId:'c',productId:null},
 ],7);
 assert.equal(result.outstanding,2);
 assert.equal(result.priced,1);
 assert.equal(result.unpriced,1);
 assert.equal(result.deliveredByStatistics,1);
 assert.equal(result.net,250);
});

test('weekly Kaspi server calculation reuses warehouse links and the bid and price rules',async()=>{
 const s=state();
 s.kaspiAdExpenses=[{id:'kaspi-auto-11-22-2026-07-01',fromDate:'2026-07-01',toDate:'2026-07-01',importedAt:1,
  lines:[{date:'2026-07-01',amount:20,sku:'s',productId:'p',views:600,clicks:35,orders:1,orderCodes:['a'],score:8,bid:24}]}];
 const runtime=createBusinessReportRuntime({state:s,market:'Kaspi',now:FROM+DAY,
  readApi:async path=>{
   assert.match(path,/^\/api\/orders\?/);
   return {ok:true,orders:[{...order,status:'APPROVED_BY_BANK'},{...order,orderId:'cancel',status:'CANCELLED'}],
    historyCoverage:[{market:'Kaspi',from:FROM-31*DAY,to:FROM,liveTo:FROM+DAY}]};
  }});
 const report=await runtime.kaspiAdvertising({from:'2026-07-01',to:'2026-07-01',confirmedDays:['2026-07-01'],bidChanges:[]});
 const [campaign]=report.campaigns;
 const [row]=campaign.products.values();
 assert.equal(row.productId,'p');
 assert.equal(report.weeklyTotals.basis,'orders');
 assert.equal(report.weeklyTotals.orderCount,1);
 assert.equal(report.weeklyTotals.qty,2);
 assert.ok(Math.abs(report.weeklyTotals.profit-510.114)<.0001);
 assert.equal(report.weeklyTotals.clicks,35);
 assert.equal(report.weeklyTotals.views,600);
 assert.equal(report.weeklyTotals.products[0].orders,1);
 const metrics=report.metrics(row,campaign,{bid:24,score:8,views:600,clicks:35,orders:1,spend:20});
 assert.equal(metrics.bidProposal.bid,21);
 const observations={score:9,views:600,clicks:35,orders:1,spend:20};
 assert.equal(report.metrics(row,campaign,{...observations,bid:36}).bidProposal.bid,33);
 assert.equal(report.metrics(row,campaign,{...observations,bid:4}).bidProposal.bid,3);

 assert.equal(metrics.matchedOrders,1);
 assert.equal(metrics.cost,100);
 assert.equal(metrics.testPriceFloor,305);
 assert.equal(report.metrics(row,campaign,{bid:3,score:8,views:600,clicks:35,orders:1,spend:20}).bidProposal,null);
 row.lines[0].amount=row.spend=10000;
 assert.equal(report.metrics(row,campaign,{...observations,bid:36,spend:10000}).bidProposal.bid,33);
});

test('Kaspi price test decides from pending orders and excludes the price change day',async()=>{
 const end=FROM+15*DAY;
 const test={productId:'p',weekly:true,days:7,startedAt:FROM+7*DAY+9*3600000};
 const runtime=createBusinessReportRuntime({state:state(),market:'Kaspi',now:end,readApi:async path=>{
  assert.match(path,/^\/api\/orders\?/);
  return {orders:[
   {...order,orderId:'before',status:'APPROVED_BY_BANK',qty:1,totalPrice:500},
   {...order,orderId:'switch',status:'APPROVED_BY_BANK',creationDate:FROM+7*DAY,totalPrice:10000},
   {...order,orderId:'after',status:'ACCEPTED_BY_MERCHANT',creationDate:end-DAY,totalPrice:800},
   {...order,orderId:'cancelled',status:'CANCELLED',creationDate:end-DAY,totalPrice:10000}
  ],historyCoverage:[{market:'Kaspi',from:FROM,to:FROM+DAY,liveTo:end}]};
 }});
 const confirmedDays=Array.from({length:15},(_,i)=>'2026-07-'+String(i+1).padStart(2,'0')).filter(day=>day!=='2026-07-08');
 const result=await runtime.kaspiAdvertising({from:'2026-07-01',to:'2026-07-15',confirmedDays,bidChanges:[],test});
 assert.equal(result.basis,'orders');
 assert.ok(result.before>0 && result.after>result.before && result.after<100);
});

test('a Kaspi gap only marks the affected day inside a calculated range',async()=>{
 const r=createBusinessReportRuntime({state:state(),market:'Kaspi',now:FROM+4*DAY,
  readApi:async()=>({ok:true,orders:[completed],returns:[],historyIncomplete:true,historyIncompleteDays:['2026-07-02']})});
 const days=await r.calculate({from:FROM,to:FROM+3*DAY,orders:[order]});
 assert.deepEqual(days.map(d=>d.summary.missingMarkets),[[],['Kaspi'],[]]);
 assert.equal(days[0].summary.revenue,1000);
 assert.equal(days[1].summary.revenue,null);
 assert.equal(days[2].summary.revenue,0);
});

test('recent unchanged reports skip recalculation and are rebuilt after an input revision changes',async()=>{
 const db=await database(),original=pool.query,now=FROM+DAY+9*3600000,completed=now-5*60_000;
 pool.query=(...args)=>db.query(...args);
 const client={release(){},async query(q,args){if(q.includes('pg_try_advisory_lock'))return {rows:[{locked:true}]};if(q.includes('pg_advisory_unlock'))return {rows:[]};return db.query(q,args)}};
 try{
  const day={...await knownDay(),serverPrepared:true};
  const revision=await sourceRevision();
  await db.query('INSERT INTO business_dashboard_cache VALUES($1,$2,$3,$4,$5)',['base:'+FROM+':Kaspi','calendar-v2',revision,JSON.stringify(day),completed]);
  await db.query('UPDATE business_report_jobs SET started_at=$1,completed_at=$1,source_revision=$2',[completed,revision]);
  let calculations=0;
  const run=()=>runBusinessReportWorker({clientPool:{connect:async()=>client},now,calculate:async()=>{calculations++;return [day]}});
  assert.equal((await run()).reused,true);
  const saved=(await db.query('SELECT generated_at FROM business_dashboard_cache')).rows[0];
  assert.equal(Number(saved.generated_at),completed);
  assert.equal(calculations,0);
  await db.query('UPDATE warehouse_state SET revision=revision+1');
  await db.query('UPDATE business_report_jobs SET next_at=0');
  assert.equal((await run()).days,1);
  assert.equal(calculations,1);
 }finally{pool.query=original;await db.close()}
});

test('recent report seeding waits until 09:00, and a legacy short timer does not recalculate before 21:00',async()=>{
 const db=await database(),old=pool.query,h=3600000,now=FROM+1*h;
 const client={release(){},async query(q,args){if(q.includes('pg_try_advisory_lock'))return{rows:[{locked:true}]};if(q.includes('pg_advisory_unlock'))return{rows:[]};return db.query(q,args)}};
 pool.query=(...args)=>db.query(...args);
 try{
  await db.query('DELETE FROM business_report_jobs');
  await queueBusinessReports('Kaspi',FROM-DAY,FROM+DAY,{now,priority:2});
  const row=async()=> (await db.query('SELECT * FROM business_report_jobs')).rows[0];
  assert.equal(Number((await row()).next_at),FROM+9*h);
  const morning=FROM+9*h;
  await db.query('UPDATE business_report_jobs SET started_at=$1,completed_at=$1,next_at=$2',[morning,morning+60000]);
  let called=0;
  await runBusinessReportWorker({clientPool:{connect:async()=>client},now:morning+h,calculate:async()=>{called++;return []}});
  assert.equal(called,0);
  assert.equal(Number((await row()).next_at),FROM+21*h);
  assert.equal(Number((await row()).completed_at),morning);
 }finally{pool.query=old;await db.close()}
});

test('follow-up price test compares the original price window, never the intervening raise',async()=>{
 const baseline=FROM,exposure=FROM+30*DAY;
 const s=state();
 s.kaspiAdExpenses=[{id:'comp',campaignName:'price',fromDate:'2026-07-01',toDate:'2026-07-31',
   importedAt:1,lines:[{date:'2026-07-31',amount:500,productId:'p'}]}];
 const windows=[];
 const run=async gap=>createBusinessReportRuntime({state:s,market:'Kaspi',now:exposure+14*DAY,readApi:async path=>{
  const q=new URL(path,'http://example.test').searchParams;
  const start=Number(q.get('after')),end=Number(q.get('before'));windows.push([start,end]);
  return {orders:[{...order,creationDate:start,orderId:String(start),qty:1,totalPrice:start===baseline?1000:900,
    sellerDeliveryCost:57}],historyCoverage:[{market:'Kaspi',from:FROM,liveTo:exposure+14*DAY,
    gaps:gap&&start===baseline?[{from:start,to:start+DAY}]:[]}]};
 }}).kaspiAdvertising({from:'2026-07-01',to:'2026-08-13',confirmedDays:[],test:{productId:'p',days:14,
   baselineStartAt:baseline,exposureStartAt:exposure}});
 const result=await run(false);
 assert.deepEqual(windows,[[baseline,baseline+14*DAY],[exposure,exposure+14*DAY]]);
 assert.equal(result.beforeOrders,1);assert.equal(result.afterOrders,1);
 assert.ok(result.after<result.before-500);
 assert.equal(await run(true),null);
});

test('weekly bids isolate a dated unlinked advertising SKU while retaining its cost in the account total',async()=>{
 const s=state();
 s.kaspiAdExpenses=[{id:'kaspi-auto-11-22-2026-07-01',campaignName:'Брелоки',fromDate:'2026-07-01',toDate:'2026-07-01',importedAt:1,
  lines:[{date:'2026-07-01',amount:20,sku:'s',productId:'p',views:600,clicks:35,orders:1,orderCodes:['a'],bid:39},
   {date:'2026-07-01',amount:10,sku:'193373779',name:'Красное сердце',views:34,clicks:1,orders:0},
   {date:'2026-07-01',amount:10,sku:'193373779',name:'Красное сердце',views:2,clicks:1,orders:0}]}];
 const calculate=async({gaps=[],extraOrders=[]}={})=>createBusinessReportRuntime({state:s,market:'Kaspi',now:FROM+DAY,
  readApi:async()=>({orders:[order,...extraOrders],historyCoverage:[{market:'Kaspi',from:FROM-31*DAY,liveTo:FROM+DAY,gaps}]})
 }).kaspiAdvertising({from:'2026-07-01',to:'2026-07-01',confirmedDays:['2026-07-01'],bidChanges:[]});
 const report=await calculate(),row=report.weeklyTotals.products.find(row=>row.productId==='p');
 assert.equal(report.incomplete,true);
 assert.equal(report.automationIncomplete,false);
 assert.equal(report.weeklyTotals.spend,40);
 assert.equal(report.automationIssues.unmatchedAds,20);
 assert.equal(report.automationIssues.unmatchedAdRows[0].sku,'193373779');
 assert.equal(report.automationIssues.unmatchedAdRows[0].amount,20);
 assert.equal(row.automationHold,null);
 assert.equal(row.automationProfit,row.profit);
 assert.ok(Math.abs(report.weeklyTotals.profit-row.profit+20)<1e-8);
 const {buildWeeklyBidPlans}=await import('../src/kaspi-weekly.js');
 const entry={productId:'p',sku:'s',accountId:'11',campaignId:'22',metrics:{bid:39},stock:110,price:990};
 const plan=buildWeeklyBidPlans({entries:[entry],campaignsByProduct:new Map([['p',1]]),report,
   comparison:{...report,weeklyTotals:{products:[{productId:'p',automationProfit:row.profit-100}]}},
   feed:{ready:true,lastFetchedAt:FROM+DAY,missingOffers:[]},priceChanges:[],settings:{},now:FROM+DAY});
 assert.equal(plan[0].plannedBid,42);
 const gap=await calculate({gaps:[{from:FROM,to:FROM+DAY}]});
 assert.equal(gap.automationIncomplete,true);
 assert.equal(gap.weeklyTotals.products.find(row=>row.productId==='p').automationProfit,null);
 const unknownOrder=await calculate({extraOrders:[{...order,orderId:'unknown',productId:null,merchantCode:'unknown'}]});
 assert.equal(unknownOrder.automationIncomplete,true);
 s.kaspiAdExpenses[0].lines[1].orders=1;
 const unknownClaim=await calculate();
 assert.equal(unknownClaim.automationIncomplete,true);
 assert.match(unknownClaim.automationIssues.globalReasons.join(';'),/заказы непривязанной рекламы/);
});

test('weekly ad totals with no identifiable SKU remain a global guard',async()=>{
 const s=state();
 s.kaspiAdExpenses=[{id:'kaspi-auto-11-22-2026-07-01',fromDate:'2026-07-01',toDate:'2026-07-01',importedAt:1,
  lines:[{date:'2026-07-01',amount:20,sku:'s',productId:'p'},{date:'2026-07-01',amount:10,name:'Без артикула'}]}];
 const result=await createBusinessReportRuntime({state:s,market:'Kaspi',now:FROM+DAY,
  readApi:async()=>({orders:[order],historyCoverage:[{market:'Kaspi',from:FROM-31*DAY,liveTo:FROM+DAY}]})
 }).kaspiAdvertising({from:'2026-07-01',to:'2026-07-01',confirmedDays:['2026-07-01'],bidChanges:[]});
 assert.equal(result.automationIncomplete,true);
 assert.equal(result.weeklyTotals.products[0].automationProfit,null);
});

test('price test settlement isolates unrelated known advertising SKU but keeps unresolved scope blocked',async()=>{
 const s=state(),baseline=FROM,exposure=FROM+30*DAY;
 s.kaspiAdExpenses=[{id:'kaspi-auto-11-22-2026-07-01',campaignName:'Брелоки',fromDate:'2026-07-01',toDate:'2026-07-01',importedAt:1,
   lines:[{date:'2026-07-01',amount:20,sku:'unlinked-foreign',name:'Other card'}]}];
 const run=async()=>createBusinessReportRuntime({state:s,market:'Kaspi',now:exposure+14*DAY,
   readApi:async path=>{
    const q=new URL(path,'http://example.test').searchParams;
    const start=Number(q.get('after'));
    return {orders:[{...order,creationDate:start,orderId:String(start),qty:1,totalPrice:1000,sellerDeliveryCost:57}],
      historyCoverage:[{market:'Kaspi',from:FROM,liveTo:exposure+14*DAY,gaps:[]}]};
   }}).kaspiAdvertising({from:'2026-07-01',to:'2026-08-13',confirmedDays:[],test:{productId:'p',advertisingSku:'own-ad-code',days:14,
    baselineStartAt:baseline,exposureStartAt:exposure}});
 const result=await run();
 assert.ok(result&&Number.isFinite(result.before)&&Number.isFinite(result.after));
 s.kaspiAdExpenses[0].lines[0].sku='own-ad-code';
 assert.equal(await run(),null);
 s.kaspiAdExpenses[0].lines[0].sku='';
 assert.equal(await run(),null);
});
