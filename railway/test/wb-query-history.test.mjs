import vm from 'node:vm';
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {PGlite} from '@electric-sql/pglite';
import {withGrowthAnalyticsPage} from '../src/growth-analytics-page.js';
import {canAutoExclude,queryRule,queryVerdict,queryWindows,normalizeQueryStats} from '../src/wb-query-history-model.js';
process.env.APP_ADMIN_TOKEN='query-tests-only';
const {replaceQueryWindow,QUERY_TOTALS_SQL,createWbQueryHistory,wbClusterMembership}=await import('../src/wb-query-history.js');
const {createSessionToken}=await import('../src/auth.js');
const express=(await import('express')).default;
const migration=readFileSync(new URL('../migrations/153_wb_query_history.sql',import.meta.url),'utf8');
async function fixture(){const db=new PGlite();await db.exec(migration);await db.exec(readFileSync(new URL('../migrations/167_wb_query_immunity.sql',import.meta.url),'utf8'));return db;}
const row=(query,views,carts)=>({query,views,clicks:views,cartAdds:carts,orders:0,spend:12,currency:'RUB'});
async function window(db,market,from,to,rows,now=100){const job={market,campaign_id:1,nm_id:2,date_from:from};await db.query('INSERT INTO wb_query_windows(market,campaign_id,nm_id,date_from,date_to) VALUES($1,1,2,$2,$3) ON CONFLICT DO NOTHING',[market,from,to]);await db.exec('BEGIN');try{await replaceQueryWindow(db,job,rows,now);await db.exec('COMMIT');}catch(e){await db.exec('ROLLBACK');throw e;}}

test('threshold is configurable, equality passes, 99 impressions keep collecting, CPC unknown is not zero',()=>{
 const r=queryRule({minSamples:100,minCartPercent:1});
 assert.equal(queryVerdict({views:99,cartAdds:0},r).state,'collecting');
 assert.equal(queryVerdict({views:100,cartAdds:1},r).state,'good');
 assert.equal(queryVerdict({views:100,cartAdds:0},r).state,'poor');
 assert.equal(queryVerdict({views:null,clicks:101,cartAdds:0},r).state,'unknown');
 assert.equal(queryVerdict({views:null,clicks:101,cartAdds:0},queryRule({...r,basis:'clicks'})).state,'poor');
 for(const v of [{minSamples:1.5},{minSamples:0},{minCartPercent:NaN},{basis:'other'}])assert.throws(()=>queryRule(v));
 assert.equal(queryRule().autoExclude,false);
});
test('click threshold is independent of the basket threshold and requires known impressions and clicks',()=>{
 const rule=queryRule({basis:'clicks',minSamples:200,clickEnabled:true});
 assert.equal(queryVerdict({views:99,clicks:0,cartAdds:0},rule).state,'collecting');
 assert.equal(queryVerdict({views:100,clicks:0,cartAdds:null},rule).state,'poorClicks');
 assert.equal(queryVerdict({views:100,clicks:1,cartAdds:0},rule).state,'collecting');
 assert.equal(queryVerdict({views:null,clicks:200,cartAdds:0},rule).state,'poor');
 assert.equal(queryVerdict({views:100,clicks:null,cartAdds:0},rule).state,'unknown');
 assert.equal(queryVerdict({views:100,clicks:0,cartAdds:0},queryRule({minSamples:200})).state,'collecting');
 for(const invalid of [{clickMinViews:0},{clickMinViews:1.5},{minClickPercent:101}])assert.throws(()=>queryRule(invalid));
});
test('segments have no overlaps or gaps across month/year/leap day and stay inside 7 days',()=>{
 const windows=queryWindows('2026-01-17','2026-03-04');assert.equal(windows[0].from,'2026-01-17');assert.equal(windows.at(-1).to,'2026-03-04');
 for(let i=0;i<windows.length;i++){const w=windows[i];assert.ok(Date.parse(w.to)-Date.parse(w.from)<=6*86400000);if(i)assert.equal(Date.parse(w.from)-Date.parse(windows[i-1].to),86400000);}
 assert.equal(queryWindows('2024-02-27','2024-03-02')[0].to,'2024-03-02');
});
test('malformed or missing campaign data cannot erase history; legitimate empty matched group is accepted',()=>{
 assert.throws(()=>normalizeQueryStats({stats:[]},1,2));assert.throws(()=>normalizeQueryStats({stats:[{advert_id:1,nm_id:2,stats:[{norm_query:'x',views:-1}]}]},1,2));
 assert.deepEqual(normalizeQueryStats({stats:[{advert_id:1,nm_id:2,stats:[]}]},1,2),[]);
 const out=normalizeQueryStats({stats:[{advert_id:1,nm_id:2,stats:[{norm_query:'x',views:null,clicks:100,atbs:1,orders:0,spend:10,currency:'RUB'}]}]},1,2);assert.equal(out[0].views,null);assert.equal(out[0].cartAdds,1);
});
test('real SQL retains sub-100 history across months, updates without double counting and isolates stores',async()=>{
 const db=await fixture();try{
  await window(db,'WB','2026-10-25','2026-10-31',[row('лимон',60,0)]);
  await window(db,'WB','2026-11-01','2026-11-07',[row('лимон',50,1)]);
  await window(db,'WB2','2026-11-01','2026-11-07',[row('лимон',900,90)]);
  let totals=(await db.query(QUERY_TOTALS_SQL,['WB',1])).rows;assert.equal(totals[0].views,110);assert.equal(totals[0].cartAdds,1);assert.equal(queryVerdict(totals[0],queryRule()).state,'poor');
  await window(db,'WB','2026-11-01','2026-11-07',[row('лимон',50,1)]);assert.equal((await db.query(QUERY_TOTALS_SQL,['WB',1])).rows[0].views,110);
  await window(db,'WB','2026-11-01','2026-11-07',[row('лимон',51,2)]);totals=(await db.query(QUERY_TOTALS_SQL,['WB',1])).rows;assert.equal(totals[0].views,111);assert.equal(totals[0].cartAdds,2);assert.equal((await db.query(QUERY_TOTALS_SQL,['WB2',1])).rows[0].views,900);
  await window(db,'WB','2026-11-08','2026-11-14',[row('лимон',null,1)]);assert.equal((await db.query(QUERY_TOTALS_SQL,['WB',1])).rows[0].views,null);
 }finally{await db.close();}
});
test('persistent endpoint slot is atomic and survives service recreation; history source begins only on save',async()=>{
 const db=await fixture();let calls=0;const now=Date.parse('2026-10-30T12:00:00Z'),pg={query:(...a)=>db.query(...a),connect:async()=>({query:(...a)=>db.query(...a),release(){}})};
 const factory=()=>createWbQueryHistory({db:pg,clock:()=>now,tokenFor:async()=> 'test-token',snapshot:async()=>({campaigns:[{id:1,nmIds:[2]}]}),request:async()=>{calls++;return {stats:[{advert_id:1,nm_id:2,stats:[{norm_query:'x',views:60,clicks:2,atbs:1,orders:0}]}]};}});
 const app=express();app.use(express.json());app.use('/q',factory().router);app.use((e,req,res,next)=>res.status(e.status||500).json({error:e.message}));const server=app.listen(0,'127.0.0.1');await new Promise(r=>server.on('listening',r));const url='http://127.0.0.1:'+server.address().port,headers={Origin:url,Authorization:'Bearer '+createSessionToken().token,'Content-Type':'application/json'};
 try{
  assert.equal((await fetch(url+'/q/WB/1')).status,401);
  assert.equal((await fetch(url+'/q/WB/1',{headers})).status,200);assert.equal(calls,0);assert.equal((await db.query('SELECT * FROM wb_query_sources')).rows.length,0);
  const save=await fetch(url+'/q/WB/1',{headers,method:'PUT',body:JSON.stringify({minSamples:100,minCartPercent:2,basis:'views'})});assert.equal(save.status,200);assert.equal((await save.json()).rule.minCartPercent,2);
  await factory().tick();assert.equal(calls,1);await factory().tick();assert.equal(calls,1);
  const data=await (await fetch(url+'/q/WB/1',{headers})).json();assert.equal(data.rows[0].views,60);assert.equal(data.rows[0].state,'collecting');assert.equal(data.history.dateFrom,'2026-10-01');
  await db.query("INSERT INTO wb_query_exclusions(market,campaign_id,nm_id,query,source,updated_at) VALUES('WB',1,2,'x','auto',$1)",[now]);
  await fetch(url+'/q/WB/1',{headers,method:'PUT',body:JSON.stringify({minSamples:100,minCartPercent:2,basis:'views',autoExclude:false})});
  assert.equal((await db.query('SELECT state FROM wb_query_exclusions')).rows[0].state,'cancelled');
  assert.equal((await fetch(url+'/q/WB/1',{headers:{...headers,Origin:'https://evil.invalid'},method:'PUT',body:'{}'})).status,403);
 }finally{await new Promise(r=>server.close(r));await db.close();}
});

test('exclusion preserves existing minus phrases, waits for WB read-back and resumes safely after restart',async()=>{
 const db=await fixture();let now=Date.parse('2026-10-30T12:00:00Z'),minus=['старый запрос'],posts=0,reads=0;
 const pg={query:(...a)=>db.query(...a),connect:async()=>({query:(...a)=>db.query(...a),release(){}})};
 const factory=()=>createWbQueryHistory({db:pg,clock:()=>now,tokenFor:async()=> 'same-token',snapshot:async()=>({campaigns:[]}),request:async(url,token,opts)=>{
  if(url.endsWith('/get-minus')){reads++;return {items:[{advert_id:1,nm_id:2,norm_queries:[...minus]}]};}
  if(url.endsWith('/set-minus')){posts++;minus=opts.body.norm_queries;return {};}
  throw Error('Unexpected request');
 }});
 try{
  await db.query("INSERT INTO wb_query_exclusions(market,campaign_id,nm_id,query,updated_at) VALUES('WB',1,2,'плохой запрос',$1)",[now]);
  await factory().tick();assert.equal(posts,1);assert.deepEqual(minus,['старый запрос','плохой запрос']);assert.equal((await db.query('SELECT state FROM wb_query_exclusions')).rows[0].state,'checking');
  await factory().tick();assert.equal(reads,1);assert.equal(posts,1);
  now+=13*60*1000;await factory().tick();assert.equal(reads,2);assert.equal(posts,1);assert.equal((await db.query('SELECT state FROM wb_query_exclusions')).rows[0].state,'confirmed');
 }finally{await db.close();}
});
test('429 extends persistent cooldown and partial replacement rolls back instead of losing old history',async()=>{
 const db=await fixture();const now=Date.parse('2026-10-30T12:00:00Z');let calls=0;
 const pg={query:(...a)=>db.query(...a),connect:async()=>({query:(...a)=>db.query(...a),release(){}})};
 try{
  await window(db,'WB','2026-10-25','2026-10-30',[row('сохранённый',60,1)],now);
  await assert.rejects(window(db,'WB','2026-10-25','2026-10-30',[row('новый',10,0),row(null,1,0)],now));
  assert.equal((await db.query(QUERY_TOTALS_SQL,['WB',1])).rows[0].views,60);
  await db.query("INSERT INTO wb_query_exclusions(market,campaign_id,nm_id,query,updated_at) VALUES('WB',1,2,'сохранённый',$1)",[now]);
  const c=createWbQueryHistory({db:pg,clock:()=>now,tokenFor:async()=> 'retry-token',snapshot:async()=>null,request:async()=>{calls++;throw Object.assign(Error('Rate limit'),{status:429,retryAt:now+3600000});}});
  await c.tick();assert.equal(calls,1);assert.equal(Number((await db.query('SELECT next_at FROM wb_query_cooldowns')).rows[0].next_at),now+3600000);
 }finally{await db.close();}
});


test('automatic exclusion requires full fresh stats, minimum samples and zero known orders',async()=>{
 const db=await fixture();const now=Date.parse('2026-10-30T12:00:00Z');let sent=[];
 const pg={query:(...a)=>db.query(...a),connect:async()=>({query:(...a)=>db.query(...a),release(){}})};
 try{
  await window(db,'WB','2026-10-25','2026-10-30',[row('без корзин',100,0),{...row('с заказом',100,0),orders:1},row('мало показов',99,0),row('неизвестные показы',null,0)],now);
  await db.query("INSERT INTO wb_query_rules(market,campaign_id,rule,updated_at) VALUES('WB',1,$1::jsonb,$2)",[JSON.stringify(queryRule({autoExclude:true})),now]);
  const controller=createWbQueryHistory({db:pg,clock:()=>now,tokenFor:async()=> 'auto-token',snapshot:async()=>null,request:async(url,token,opts)=>{
   if(url.endsWith('/get-minus'))return {items:[{advert_id:1,nm_id:2,norm_queries:['уже исключён']} ]};
   if(url.endsWith('/set-minus')){sent=opts.body.norm_queries;return {};}
   throw Error('Unexpected request');
  }});
  await controller.tick();assert.deepEqual(sent,['уже исключён','без корзин']);const rows=(await db.query('SELECT query,state,source FROM wb_query_exclusions')).rows;assert.equal(rows.length,1);assert.equal(rows[0].query,'без корзин');assert.equal(rows[0].source,'auto');assert.equal(rows[0].state,'checking');
 }finally{await db.close();}
});

test('automatic click exclusion can run at 100 impressions before the basket threshold of 200',async()=>{
 const db=await fixture(),now=Date.parse('2026-10-30T12:00:00Z');
 const pg={query:(...a)=>db.query(...a),connect:async()=>({query:(...a)=>db.query(...a),release(){}})};
 const writes=[];
 try{
  const one=row('без кликов',100,0);
  await window(db,'WB','2026-10-25','2026-10-30',[
   {...one,clicks:0},{...one,query:'с заказом',clicks:0,orders:1},{...one,query:'заказы неизвестны',clicks:0,orders:null},
   {...one,query:'клики неизвестны',clicks:null},{...one,query:'ровно один процент',clicks:1},
  ],now);
  await db.query("INSERT INTO wb_query_rules(market,campaign_id,rule,updated_at) VALUES('WB',1,$1::jsonb,$2)",
   [JSON.stringify(queryRule({autoExclude:true,clickEnabled:true,minSamples:200})),now]);
  const controller=createWbQueryHistory({db:pg,clock:()=>now,tokenFor:async()=> 'auto-token',snapshot:async()=>null,request:async(url,token,opts)=>{
   if(url.endsWith('/get-minus'))return {items:[{advert_id:1,nm_id:2,norm_queries:[]}]};
   if(url.endsWith('/set-minus')){writes.push(opts.body.norm_queries);return {};}
   throw Error('Unexpected request');
  }});
  await controller.tick();
  assert.deepEqual(writes,[['без кликов']]);
  assert.deepEqual((await db.query('SELECT query,state FROM wb_query_exclusions')).rows,[{query:'без кликов',state:'checking'}]);
 }finally{await db.close();}
});

test('opening collection tracks idempotently without saving rules or applying exclusions; newest segment loads first',async()=>{
 const db=await fixture(),now=Date.parse('2026-11-01T12:00:00Z'),tasks=[],calls=[];
 const pg={query:(...a)=>db.query(...a),connect:async()=>({query:(...a)=>db.query(...a),release(){}})};
 const controller=createWbQueryHistory({db:pg,clock:()=>now,schedule:fn=>tasks.push(fn),tokenFor:async()=> 'read-only-test-token',snapshot:async()=>({campaigns:[{id:1,nmIds:[2]}]}),request:async(url,token,opts)=>{calls.push({url,body:opts.body});assert.ok(url.endsWith('/normquery/stats'));return {stats:[{advert_id:1,nm_id:2,stats:[{norm_query:'кольцо нож',views:12,clicks:1,atbs:0,orders:0}]}]};}});
 const app=express();app.use(express.json());app.use('/q',controller.router);app.use((e,req,res,next)=>res.status(e.status||500).json({error:e.message}));const server=app.listen(0,'127.0.0.1');await new Promise(r=>server.on('listening',r));const url='http://127.0.0.1:'+server.address().port,headers={Origin:url,Authorization:'Bearer '+createSessionToken().token,'Content-Type':'application/json'};
 try{
  const call=(path,patch={})=>fetch(url+'/q/'+path,{method:'POST',headers:{...headers,...patch},body:'{}'});
  assert.equal((await fetch(url+'/q/WB/1/collect',{method:'POST'})).status,401);
  assert.equal((await call('WB/1/collect',{Origin:'https://evil.invalid'})).status,403);
  const r=await call('WB/1/collect');assert.equal(r.status,200);assert.equal((await r.json()).tracked,true);assert.equal(calls.length,0);
  assert.equal((await db.query('SELECT * FROM wb_query_rules')).rows.length,0);assert.equal((await db.query('SELECT * FROM wb_query_sources')).rows.length,1);
  await db.query("INSERT INTO wb_query_exclusions(market,campaign_id,nm_id,query,updated_at) VALUES('WB',1,2,'уже в очереди',$1)",[now]);
  await tasks.shift()();assert.equal(calls.length,1);assert.equal(calls[0].body.to,'2026-11-01');assert.ok(calls[0].body.from>'2026-10-20');
  let data=await (await fetch(url+'/q/WB/1',{headers})).json();assert.equal(data.rows[0].query,'кольцо нож');assert.equal(data.rows[0].state,'collecting');assert.equal(data.rule.autoExclude,false);
  assert.equal((await db.query('SELECT state FROM wb_query_exclusions')).rows[0].state,'pending');
  assert.equal((await call('WB/1/collect')).status,200);assert.equal((await db.query('SELECT * FROM wb_query_sources')).rows.length,1);await tasks.shift()();assert.equal(calls.length,1);
  const custom=queryRule({basis:'clicks',minSamples:222,minCartPercent:3,autoExclude:true});await db.query("INSERT INTO wb_query_rules(market,campaign_id,rule,updated_at) VALUES('WB',1,$1::jsonb,$2)",[JSON.stringify(custom),now]);
  assert.equal((await call('WB/1/collect')).status,200);data=await (await fetch(url+'/q/WB/1',{headers})).json();assert.deepEqual(data.rule,custom);
  await window(db,'WB','2026-09-01','2026-09-07',[row('долгая история',110,0),...Array.from({length:42},(_,i)=>row('старый запрос '+i,i+1,0))]);
  await window(db,'WB','2026-11-02','2026-11-08',[row('долгая история',120,0)],now+1000);
  const read=async params=>(await fetch(url+'/q/WB/1?'+new URLSearchParams(params),{headers})).json();
  const ready=await read({filter:'ready',q:'ДОЛГАЯ'});assert.equal(ready.total,1);assert.equal(ready.rows[0].clicks,230);assert.equal(ready.history.syncedAt,now+1000);
  const first=await read({sort:'viewsAsc',filter:'collecting'}),second=await read({sort:'viewsAsc',filter:'collecting',page:2});
  assert.equal(first.rows[0].views,1);assert.equal(first.rows.length,40);assert.equal(second.page,2);assert.equal(second.rows.at(-1).views,42);
  assert.equal((await read({sort:'clicksDesc',q:'2'})).rows[0].clicks,230);
  for(const [i,state] of ['confirmed','pending','checking','error','cancelled','confirmed'].entries())
   await db.query("INSERT INTO wb_query_exclusions(market,campaign_id,nm_id,query,state,updated_at) VALUES('WB',1,2,$1,$2,$3)",['старый запрос '+i,state,now]);
  const all=await read({sort:'viewsAsc'}),active=await read({filter:'active',sort:'viewsAsc'}),active2=await read({filter:'active',sort:'viewsAsc',page:2}),excluded=await read({filter:'excluded',sort:'viewsAsc'});
  assert.equal(excluded.total,2);assert.equal(active.total,all.total-2);
  assert.equal(active.allTotal,all.allTotal);
  assert.equal(active.rows.length,40);assert.equal(active2.page,2);
  const openRows=[...active.rows,...active2.rows];
  assert.equal(openRows.length,active.total);
  assert.ok(openRows.every(r=>r.exclusion?.state!=='confirmed'));
  for(const state of ['pending','checking','error','cancelled'])assert.ok(openRows.some(r=>r.exclusion?.state===state));
  assert.ok(openRows.some(r=>!r.exclusion));
  assert.deepEqual(excluded.rows.map(r=>r.query),['старый запрос 0','старый запрос 5']);
  assert.deepEqual(active.rule,custom);
  assert.equal((await read({filter:'active',q:'старый запрос 0'})).total,0);
  assert.equal((await read({filter:'active',q:'старый запрос 1'})).rows[0].exclusion.state,'pending');
  assert.equal(calls.length,1);
 }finally{await new Promise(r=>server.close(r));await db.close();}
});

test('served warehouse page injects the complete query settings module despite renderAds parameters',()=>{
 const index=readFileSync(new URL('../../index.html',import.meta.url),'utf8');
 const module=readFileSync(new URL('../../wb-query-history-v1.js',import.meta.url),'utf8').trim();
 const page=withGrowthAnalyticsPage(index);
 assert.ok(page.includes(module),'served HTML must contain the entire authoritative query UI, not the legacy fallback');
 assert.equal(page.match(/async function openWbQueryHistory\(/g)?.length,1);
 assert.match(page,/async function renderAds\(force=false\)\{/);
 assert.doesNotMatch(page,/id="wbQueryPercent"/);
 for(const id of ['wbQueryClickViews','wbQueryMinClicks','wbQueryMinimum','wbQueryCarts','wbQueryImmunity','wbQueryAuto','wqSettings','wbQueryFilter','wbQuerySort']){
  assert.ok(page.includes('id="'+id+'"'),id+' must be accessible in the served page');
 }
});

test('opening the panel starts collection automatically but does not overwrite edits or enable automation',async()=>{
 const html=withGrowthAnalyticsPage(readFileSync(new URL('../../index.html',import.meta.url),'utf8')),start=html.indexOf('async function openWbQueryHistory('),end=html.indexOf('\nfunction scheduleWbQueryPoll(',start),source=html.slice(start,end);
 assert.equal(html.match(/async function openWbQueryHistory\(/g)?.length,1);
 assert.match(readFileSync(new URL('../../wb-query-history-v1.js',import.meta.url),'utf8'),/id="wbQuerySort"/);
 for(const tracked of [false,true]){
  const calls=[],box={},saved={tracked,rule:{autoExclude:false,minSamples:100},rows:[]};let paints=0,polls=0;
  const ctx={wbQueryPollTimer:0,wbQuerySearchTimer:0,wbQueryRequest:0,wbQueryView:null,wbQueryOpenPending:null,adsMarket:'WB2',AbortController,setTimeout:()=>0,clearTimeout(){},showSheet(){},document:{getElementById:id=>id==='wbQueryPanel'?box:null},paintWbQueryHistory:()=>paints++,scheduleWbQueryPoll:()=>polls++,adsApi:async(path,options)=>{calls.push({path,options});if(options?.method==='POST'){box.oninput({target:{id:'wbQueryMinimum'}});return {...saved,tracked:true};}return saved;}};
  vm.createContext(ctx);vm.runInContext(source,ctx);await ctx.openWbQueryHistory(777);
  assert.equal(calls.length,tracked?1:2);assert.equal(paints,1);assert.equal(polls,1);assert.equal(ctx.wbQueryView.data.rule.autoExclude,false);
  if(!tracked){assert.equal(calls[1].path,'/api/promotion/queries/WB2/777/collect');assert.equal(calls[1].options.method,'POST');assert.equal(ctx.wbQueryView.dirty,true);}
 }
});

test('compact query sheet keeps results visible and both thresholds visible',()=>{
 const src=readFileSync(new URL('../../wb-query-history-v1.js',import.meta.url),'utf8');
 for(const clickEnabled of [false,true]){
 const nodes={wbQueryPanel:{},wbQueryProgress:{},wbQueryResults:{},wqBrief:{}};
 const rule={basis:'views',minSamples:100,minCartPercent:1,clickEnabled,autoExclude:false};
 const ctx={document:{getElementById:id=>nodes[id]},esc:String,view:{data:{rule,total:1,rows:[{query:'котики',nmId:123,state:'good',views:120,clicks:4,orders:1,cartAdds:3}]}}};
 vm.runInNewContext(src+'\nwbQueryView=view;paintWbQueryHistory()',ctx);
 const html=nodes.wbQueryPanel.innerHTML;
 assert.match(html,/<details id="wqSettings" open>/);
 assert.match(html,/<option value="active"[^>]*>Активные<\/option>/);
 assert.doesNotMatch(html,/type="search"|Показы \/ клики|За всё время сбора/);
 assert.ok(html.indexOf('</details>')<html.indexOf('id="wbQueryResults"'));
 assert.deepEqual([...html.matchAll(/<input id="(.*?)" aria-label="[^"]+" type="number"/g)].map(m=>m[1]),['wbQueryClickViews','wbQueryMinClicks','wbQueryMinimum','wbQueryCarts','wbQueryImmunity']);
 assert.doesNotMatch(html,/type="radio"|Дополнительно/);
 assert.match(nodes.wbQueryResults.innerHTML,/котики/);
 assert.match(nodes.wbQueryResults.innerHTML,/aria-label="Заказы: 1">Зак\.<b>1/);
 assert.doesNotMatch(nodes.wbQueryResults.innerHTML,/WB 123/);
 assert.match(nodes.wqBrief.textContent,/100 показов/);
 }
});

test('save feedback waits for the persisted rule, keeps edits on failures',async()=>{
 const src=readFileSync(new URL('../../wb-query-history-v1.js',import.meta.url),'utf8');
 for(const mode of ['ok','bad','offline']){
 const button={},settings={open:true,querySelectorAll:()=>[]},note={style:{}},nodes={wqSettings:settings,wqSaveStatus:note};
 const values={Immunity:1000,Minimum:300,Carts:1,ClickViews:100,MinClicks:2,Auto:false};
 for(const [k,value] of Object.entries(values))nodes['wbQuery'+k]={value,checked:value};
 let answer;
 const ctx={document:{getElementById:id=>nodes[id]},URLSearchParams,AbortSignal,view:{market:'WB2',id:2,data:{rule:{}}},button,adsApi:(_,req)=>new Promise((resolve,reject)=>{answer=()=>mode==='offline'?reject(Error('Нет сети')):resolve({rule:mode==='ok'?JSON.parse(req.body):{}})})};
 const promise=vm.runInNewContext(src+'\nwbQueryView=view;scheduleWbQueryPoll=()=>{};saveWbQueryHistory(button)',ctx);
 assert.equal(button.disabled,true);assert.match(note.textContent,/Сохраняю/);
 answer();await promise;if(mode==='ok'){assert.equal(ctx.view.data.rule.basis,'views');assert.equal(ctx.view.data.rule.minClicks,2);assert.equal(ctx.view.data.rule.minCarts,1);}
 assert.equal(button.disabled,false);assert.equal(settings.open,true);assert.equal(ctx.view.dirty,mode!=='ok');
 assert.match(note.textContent,mode==='ok'?/✓ Сохранено/:/не подтверждено/);
 assert.equal(nodes.wbQueryMinClicks.value,2);
 }
});

test('count checks start independently and multiply minima per completed block',()=>{
 const rule=queryRule({mode:'counts',clickMinViews:100,minClicks:2,minSamples:300,minCarts:1,autoExclude:true});
 const check=(views,clicks,cartAdds)=>queryVerdict({views,clicks,cartAdds},rule);
 assert.equal(check(99,0,0).state,'collecting');
 assert.equal(check(100,1,0).state,'poorClicks');
 assert.equal(check(180,2,0).nextAt,300);
 assert.equal(check(299,2,0).state,'poorClicks');
 assert.equal(check(299,4,0).state,'collecting');
 assert.equal(check(300,6,0).state,'poor');
 assert.equal(check(1000,2,1).state,'poorClicks');
 assert.equal(check(1000,20,3).state,'good');
 assert.equal(check(null,0,0).state,'unknown');
 assert.equal(queryVerdict({views:100,clicks:0,cartAdds:0},{...rule,clickMinViews:200,minSamples:100}).state,'poor');
 assert.throws(()=>queryRule({...rule,minClicks:1.5}));
});

test('order immunity resets once per order and compares only new events across windows',async()=>{
 const db=await fixture();
 try{
  const rule=queryRule({mode:'counts',clickMinViews:100,minClicks:1,minSamples:200,minCarts:1,autoExclude:true});
  assert.equal(rule.immunityViews,1000);
  assert.throws(()=>queryRule({immunityViews:0}));
  const current=async()=> (await db.query(QUERY_TOTALS_SQL,['WB',1])).rows[0];
  const update=async(views,orders)=>window(db,'WB','2026-10-01','2026-10-07',[{...row('нож',views,3),orders,clicks:18}]);
  await update(413,1);
  assert.equal(queryVerdict(await current(),rule).remaining,1000);
  await update(713,1);await update(713,1);
  await db.exec("INSERT INTO wb_query_windows(market,campaign_id,nm_id,date_from,date_to) VALUES('WB',1,2,'2026-09-24','2026-09-30')");
  await replaceQueryWindow(db,{market:'WB',campaign_id:1,nm_id:2,date_from:'2026-09-24',synced_at:0},[row('нож',2000,10)],200);
  assert.equal(queryVerdict(await current(),rule).remaining,700);
  await update(913,2);
  assert.equal(queryVerdict(await current(),rule).remaining,1000);
  const next=async views=>window(db,'WB','2026-10-08','2026-10-14',[{...row('нож',views,0),clicks:10}]);
  await next(999);
  assert.equal(canAutoExclude(await current(),rule),false);
  await next(1000);
  assert.equal(queryVerdict(await current(),rule).state,'poor');
  assert.equal(canAutoExclude(await current(),rule),true);
  assert.equal(canAutoExclude(await current(),{...rule,immunityViews:1200}),false);
  assert.equal(canAutoExclude({...await current(),orders:null},rule),false);
 }finally{await db.close()}
});

test('backwards expansion preserves existing seven-day anchors and CPC daily stats accumulate exact item only',async()=>{
 const {expandedQueryAnchor}=await import('../src/wb-query-history.js');
 const {normalizeDailyQueryStats}=await import('../src/wb-query-history-model.js');
 assert.equal(expandedQueryAnchor('2026-10-01','2026-09-05'),'2026-09-03');
 const record={advertId:1,nmId:2,dailyStats:[{date:'2026-09-01',stat:{normQuery:'q',views:30,clicks:3,atbs:1,orders:0,spend:3}},{date:'2026-09-03',stat:{normQuery:'q',views:40,clicks:4,atbs:0,orders:1,spend:4}}]};
 const out=normalizeDailyQueryStats({items:[record,{...record,nmId:3}]},1,2,'2026-09-01','2026-09-07');
 assert.deepEqual(out,[{query:'q',views:70,clicks:7,cartAdds:1,orders:1,spend:null,currency:''}]);
 assert.throws(()=>normalizeDailyQueryStats({items:[{...record,dailyStats:[record.dailyStats[0],record.dailyStats[0]]}]},1,2,'2026-09-01','2026-09-07'));
});

test('collector registers campaigns without opening their UI and keeps auto-exclusion off',async()=>{
 const db=await fixture(),now=Date.parse('2026-10-30T12:00:00Z'),calls=[];
 const pg={query:(...a)=>db.query(...a),connect:async()=>({query:(...a)=>db.query(...a),release(){}})};
 try{
  const controller=createWbQueryHistory({db:pg,clock:()=>now,tokenFor:async()=> 'auto-track-test',snapshot:async market=>market==='WB'?{campaigns:[{id:1,status:9,paymentType:'cpc',nmIds:[2],historyStart:'2026-09-01'},{id:3,status:4,paymentType:'cpm',nmIds:[4]}]}:null,request:async(url,token,opts)=>{calls.push({url,body:opts.body});return {items:[{advertId:1,nmId:2,dailyStats:[]}]};}});
  await controller.tick();
  const sources=(await db.query('SELECT campaign_id,first_day::text AS first FROM wb_query_sources')).rows;assert.equal(sources.length,1);assert.equal(Number(sources[0].campaign_id),1);assert.equal(sources[0].first,'2026-09-01');assert.match(calls[0].url,/adv\/v1\/normquery\/stats/);assert.equal((await db.query('SELECT * FROM wb_query_rules')).rows.length,0);assert.equal((await db.query('SELECT * FROM wb_query_exclusions')).rows.length,0);
 }finally{await db.close();}
});


test('compact query cards keep all counts, spend, immune remainder and exact exclusion action without visible article',()=>{
 const src=readFileSync(new URL('../../wb-query-history-v1.js',import.meta.url),'utf8');
 const nodes={wbQueryProgress:{},wbQueryResults:{},wqBrief:{}};
 const view={data:{rule:{mode:'counts',basis:'views',minSamples:200,minClicks:4,minCarts:2,immunityViews:1000},total:3,rows:[
  {query:'нож брелок',nmId:'1511443423',state:'immune',views:413,clicks:18,cartAdds:3,orders:1,spend:227.64,currency:'KZT',sinceOrder:0,remaining:1000},
  {query:'нож',nmId:'1511443423',state:'good',views:234,clicks:15,cartAdds:1,orders:0,spend:129.32,currency:'KZT',clickPercent:6.41,percent:.43},
  {query:'брелоки',nmId:'1511443423',state:'poor',views:376,clicks:11,cartAdds:0,orders:0,exclusion:{state:'confirmed'}},
 ]}};
 vm.runInNewContext(src+'\nwbQueryView=view;paintWbQueryResults()', {document:{getElementById:id=>nodes[id]},esc:String,view});
 const html=nodes.wbQueryResults.innerHTML;
 assert.equal((html.match(/class="item wqCard"/g)||[]).length,3);
 assert.doesNotMatch(html,/1511443423|WB 151/);
 assert.match(html,/нож брелок<\/b><span class="wqSpend" title="Расход">227,64 ₸/);
 for(const [label,value] of [['Показы',413],['Клики',18],['Корзины',3],['Заказы',1]])assert.ok(html.includes('aria-label="'+label+': '+value+'"'));
 assert.match(html,/Иммунитет · 1[\s\u00a0]000 пок\. осталось/);
 assert.match(html,/title="После заказа 0 показов"/);
 assert.match(html,/CTR 6,41%/);
 assert.match(html,/Корз\. 0,43% от пок\./);
 assert.match(html,/excludeWbQueryHistory\(0,this\)/);
 assert.match(html,/excludeWbQueryHistory\(1,this\)/);
 assert.doesNotMatch(html,/excludeWbQueryHistory\(2,this\)/);
 assert.match(html,/Исключён/);
 assert.match(src,/row\.nmId/); // preserved in the actual manual exclusion and confirmation
});

test('restore exact confirmed cluster through WB, retains other minus phrases and cannot auto-exclude again',async()=>{
 const db=await fixture();let now=Date.parse('2026-10-30T12:00:00Z'),minus=['оставить','вернуть'],writes=[],reads=0;
 const pg={query:(...a)=>db.query(...a),connect:async()=>({query:(...a)=>db.query(...a),release(){}})};
 // No active campaigns in collector; route still validates the stored campaign.
 const make=()=>createWbQueryHistory({db:pg,clock:()=>now,tokenFor:async market=>market==='WB'?'restore-token':null,snapshot:async market=>({campaigns:market==='WB'?[{id:1,nmIds:[2]}]:[]}),request:async(url,token,opts)=>{
  if(url.endsWith('/get-minus')){reads++;return {items:[{advert_id:1,nm_id:2,norm_queries:[...minus]}]};}
  if(url.endsWith('/set-minus')){writes.push({...opts.body});minus=opts.body.norm_queries;return {};}
  if(url.endsWith('/stats'))return {stats:[{advert_id:1,nm_id:2,stats:[{norm_query:'вернуть',views:300,clicks:0,atbs:0,orders:0}]}]};
  throw Error('Unexpected request');
 }});
 const ctl=make(),app=express();app.use(express.json());app.use('/q',ctl.router);app.use((e,req,res,next)=>res.status(e.status||500).json({error:e.message}));const server=app.listen(0,'127.0.0.1');await new Promise(r=>server.on('listening',r));const url='http://127.0.0.1:'+server.address().port,headers={Origin:url,Authorization:'Bearer '+createSessionToken().token,'Content-Type':'application/json'};
 const action=(name,query='вернуть',nmId=2)=>fetch(url+'/q/WB/1/'+name,{method:'POST',headers,body:JSON.stringify({nmId,query})});
 const list=async filter=>(await (await fetch(url+'/q/WB/1?filter='+filter,{headers})).json()).rows;
 const state=async()=>(await db.query("SELECT state,source FROM wb_query_exclusions WHERE market='WB' AND nm_id=2 AND query='вернуть'")).rows[0];
 try{
  await window(db,'WB','2026-10-25','2026-10-30',[{...row('вернуть',300,0),clicks:0}],now);
  await db.query("INSERT INTO wb_query_rules(market,campaign_id,rule,updated_at) VALUES('WB',1,$1::jsonb,$2)",[JSON.stringify(queryRule({autoExclude:true,mode:'counts',clickMinViews:100,minClicks:1,minSamples:200,minCarts:1})),now]);
  await db.exec("INSERT INTO wb_query_exclusions(market,campaign_id,nm_id,query,state,source,updated_at) VALUES('WB',1,2,'вернуть','confirmed','auto',1),('WB2',1,2,'вернуть','confirmed','auto',1)");
  assert.equal((await action('restore','нет такого')).status,409);
  assert.equal((await action('restore','вернуть',3)).status,409);
  assert.equal((await fetch(url+'/q/WB/1/restore',{method:'POST',headers:{...headers,Origin:'https://evil.invalid'},body:JSON.stringify({nmId:2,query:'вернуть'})})).status,403);
  assert.equal((await action('restore')).status,200);assert.equal((await action('restore')).status,200);
  assert.equal((await state()).state,'restore_pending');assert.equal((await list('excluded'))[0].exclusion.state,'restore_pending');
  await ctl.tick();assert.deepEqual(writes,[{advert_id:1,nm_id:2,norm_queries:['оставить']}]);assert.equal((await state()).state,'restore_checking');
  assert.equal((await list('active')).length,0);assert.equal((await list('excluded'))[0].exclusion.state,'restore_checking');
  await make().tick();assert.equal(reads,1);
  now+=13*60*1000;await make().tick();assert.equal(reads,2);assert.deepEqual(await state(),{state:'restored',source:'manual'});
  assert.equal((await list('excluded')).length,0);assert.equal((await list('active'))[0].exclusion.state,'restored');
  now+=13*60*1000;await make().tick();assert.equal(writes.length,1);assert.equal((await state()).state,'restored');
  assert.equal((await db.query("SELECT state FROM wb_query_exclusions WHERE market='WB2'")).rows[0].state,'confirmed');
  assert.equal((await action('exclude')).status,200);assert.equal((await state()).state,'pending');
  await make().tick();assert.deepEqual(minus,['оставить','вернуть']);
 }finally{await new Promise(r=>server.close(r));await db.close();}
});

test('restoring last minus phrase sends an empty list only after exact WB read and verifies absence',async()=>{
 const db=await fixture();let now=Date.parse('2026-10-30T12:00:00Z'),minus=['x'],writes=0;
 const pg={query:(...a)=>db.query(...a),connect:async()=>({query:(...a)=>db.query(...a),release(){}})};
 const make=()=>createWbQueryHistory({db:pg,clock:()=>now,tokenFor:async()=> 'last-token',snapshot:async()=>({campaigns:[]}),request:async(url,_,opts)=>{
  if(url.endsWith('/get-minus'))return {items:[{advert_id:1,nm_id:2,norm_queries:[...minus]}]};
  if(url.endsWith('/set-minus')){writes++;assert.deepEqual(opts.body.norm_queries,[]);minus=[];return {};}
  throw Error('Unexpected request');
 }});
 try{
  await db.exec("INSERT INTO wb_query_exclusions(market,campaign_id,nm_id,query,state,updated_at) VALUES('WB',1,2,'x','restore_pending',1)");
  await make().tick();assert.equal(writes,1);assert.equal((await db.query('SELECT state FROM wb_query_exclusions')).rows[0].state,'restore_checking');
  now+=13*60*1000;await make().tick();assert.equal(writes,1);assert.equal((await db.query('SELECT state FROM wb_query_exclusions')).rows[0].state,'restored');
 }finally{await db.close();}
});

test('query settings changed banner reflects actual edited numbers and checkbox, not change events alone',()=>{
 const src=readFileSync(new URL('../../wb-query-history-v1.js',import.meta.url),'utf8'),note={style:{}},nodes={wqSaveStatus:note};
 const values={Immunity:1000,Minimum:200,Carts:1,ClickViews:100,MinClicks:1,Auto:true};
 for(const [k,value] of Object.entries(values))nodes['wbQuery'+k]={value,checked:value};
 const ctx={document:{getElementById:id=>nodes[id]},view:{data:{rule:{mode:'counts'},tracked:true}}};
 vm.createContext(ctx);vm.runInContext(src+'\nwbQueryView=view;view.formBaseline=wbQueryFormSignature();',ctx);
 const change=id=>vm.runInContext('updateWbQueryDirty({target:{id:'+JSON.stringify(id)+'}})',ctx);
 change('wbQueryMinClicks');assert.equal(note.textContent,'');assert.equal(ctx.view.dirty,false);
 nodes.wbQueryMinClicks.value='01';change('wbQueryMinClicks');assert.equal(ctx.view.dirty,false);
 nodes.wbQueryMinClicks.value='2';change('wbQueryMinClicks');assert.equal(ctx.view.dirty,true);assert.match(note.textContent,/Сохраните изменения/);
 nodes.wbQueryMinClicks.value='1';change('wbQueryMinClicks');assert.equal(ctx.view.dirty,false);assert.equal(note.textContent,'');
 nodes.wbQueryAuto.checked=false;change('wbQueryAuto');assert.equal(ctx.view.dirty,true);
 nodes.wbQueryAuto.checked=true;change('wbQueryAuto');assert.equal(ctx.view.dirty,false);
});

test('restore refuses an unknown WB minus list and keeps the exclusion visibly unconfirmed',async()=>{
 const db=await fixture();let writes=0;
 const pg={query:(...a)=>db.query(...a),connect:async()=>({query:(...a)=>db.query(...a),release(){}})};
 const c=createWbQueryHistory({db:pg,clock:()=>1000000,tokenFor:async()=> 'bad-list-token',snapshot:async()=>({campaigns:[]}),request:async(url)=>{
  if(url.endsWith('/get-minus'))return {items:[{advert_id:1,nm_id:3,norm_queries:[]}]};
  if(url.endsWith('/set-minus'))writes++;
  throw Error('Unexpected request');
 }});
 try{
  await db.exec("INSERT INTO wb_query_exclusions(market,campaign_id,nm_id,query,state,updated_at) VALUES('WB',1,2,'x','restore_pending',1)");
  await c.tick();assert.equal(writes,0);const r=(await db.query('SELECT state,last_error FROM wb_query_exclusions')).rows[0];assert.equal(r.state,'restore_pending');assert.match(r.last_error,/не подтвердил текущий список/);
 }finally{await db.close();}
});

test('restore action appears only in confirmed or failed restoration rows, sends exact article and query',async()=>{
 const src=readFileSync(new URL('../../wb-query-history-v1.js',import.meta.url),'utf8'),nodes={wbQueryPanel:{},wbQueryProgress:{},wbQueryResults:{},wqBrief:{}};
 const rows=['confirmed','restore_pending','restore_checking','restore_error','restored'].map((state,i)=>({nmId:String(i+10),query:'фраза '+i,views:300,clicks:1,cartAdds:1,orders:0,state:'good',exclusion:{state}}));
 const calls=[],ctx={document:{getElementById:id=>nodes[id]},esc:String,view:{market:'WB2',id:88,data:{rule:queryRule(),total:rows.length,rows}},confirm:()=>true,adsApi:async(path,opts)=>calls.push({path,body:JSON.parse(opts.body)}),button:{},alert:()=>assert.fail('unexpected error')};
 vm.createContext(ctx);vm.runInContext(src+'\nwbQueryView=view;paintWbQueryHistory();reloadWbQueryHistory=()=>{};',ctx);
 const html=nodes.wbQueryResults.innerHTML;
 assert.deepEqual([...html.matchAll(/restoreWbQueryHistory\((\d+),this\)/g)].map(x=>Number(x[1])),[0,3]);
 assert.doesNotMatch(html,/Возврат в очереди WB|Проверяем возврат в WB|Ждём подтверждения возврата/);assert.match(html,/Возвращён вручную · без авто/);
 assert.match(html,/excludeWbQueryHistory\(4,this\)/);
 await vm.runInContext('restoreWbQueryHistory(3,button)',ctx);
 assert.deepEqual(calls,[{path:'/api/promotion/queries/WB2/88/restore',body:{nmId:'13',query:'фраза 3'}}]);
 assert.equal(ctx.button.disabled,false);
});


test('query history hides routine dates and expands details only when collection is incomplete',()=>{
 const src=readFileSync(new URL('../../wb-query-history-v1.js',import.meta.url),'utf8'),progress={},nodes={wbQueryProgress:progress,wbQueryResults:{},wqBrief:{}};
 const rule=queryRule(),history={syncedAt:Date.parse('2026-12-24T00:00:00Z'),savedFrom:'2026-05-18',savedTo:'2026-12-24',pending:0};
 const ctx={document:{getElementById:id=>nodes[id]},esc:s=>String(s).replaceAll('<','&lt;'),view:{data:{rule,history,rows:[],total:0}}};
 vm.createContext(ctx);vm.runInContext(src+'\nwbQueryView=view;',ctx);
 const paint=()=>vm.runInContext('paintWbQueryResults()',ctx);
 paint();assert.equal(progress.hidden,true);assert.equal(progress.innerHTML,'');
 history.pending=22;paint();assert.equal(progress.hidden,false);assert.match(progress.innerHTML,/<details ><summary>История: осталось 22 периодов<\/summary>/);
 assert.match(progress.innerHTML,/<div class="wqHistoryDetail">Обновлено[^<]+<br>Сохранено: 2026-05-18 — 2026-12-24/);
 progress.querySelector=()=>({open:true});paint();assert.match(progress.innerHTML,/<details open>/);
 history.error='<ошибка>';history.pending=0;paint();assert.match(progress.innerHTML,/История: ошибка загрузки/);assert.match(progress.innerHTML,/&lt;ошибка>/);
 delete history.error;paint();assert.equal(progress.hidden,true);assert.equal(progress.innerHTML,'');
 history.syncedAt=0;history.savedFrom='';paint();assert.equal(progress.hidden,false);assert.equal(progress.innerHTML,'История загружается');
});

test('query panel refreshes server snapshots automatically without duplicate refresh button, even after filter focus',async()=>{
 const src=readFileSync(new URL('../../wb-query-history-v1.js',import.meta.url),'utf8'),frames=[],panel={},doc={visibilityState:'visible',activeElement:{id:'wbQueryFilter'},getElementById:id=>id==='modal'?{classList:{contains:()=>true}}:id==='wbQueryPanel'?panel:null};
 const view={dirty:true,saving:false},ctx={document:doc,view,frames,clearTimeout(){},setTimeout:fn=>frames.push(fn)};
 vm.createContext(ctx);vm.runInContext(src+'\nwbQueryView=view;wbQueryRequest=1;reloadWbQueryHistory=async()=>{view.reads=(view.reads||0)+1};scheduleWbQueryPoll(1)',ctx);
 await frames.shift()();assert.equal(view.reads,1);
 vm.runInContext('scheduleWbQueryPoll(1)',ctx);doc.activeElement={id:'wbQueryMinClicks'};await frames.shift()();assert.equal(view.reads,1);
 doc.activeElement={id:'wbQuerySort'};view.saving=true;await frames.shift()();assert.equal(view.reads,1);
 doc.visibilityState='hidden';view.saving=false;await frames.shift()();assert.equal(view.reads,1);
 doc.visibilityState='visible';await frames.shift()();assert.equal(view.reads,2);
 assert.doesNotMatch(src,/onclick="reloadWbQueryHistory\(\)"/);
 assert.match(src,/\.wqFilters\{display:grid;grid-template-columns:repeat\(2,minmax\(0,1fr\)\)/);
});

test('WB 429 keeps minus-phrase work in the existing queue without declaring an exclusion failure',async()=>{
 const db=await fixture();let now=Date.parse('2026-10-30T12:00:00Z'),calls=0;
 const pg={query:(...a)=>db.query(...a),connect:async()=>({query:(...a)=>db.query(...a),release(){}})};
 const make=()=>createWbQueryHistory({db:pg,clock:()=>now,tokenFor:async()=> 'cooldown-token',snapshot:async()=>({campaigns:[]}),request:async()=>{calls++;throw Object.assign(Error('Rate limit'),{status:429,retryAt:now+3600000});}});
 try{
  await db.exec("INSERT INTO wb_query_exclusions(market,campaign_id,nm_id,query,updated_at) VALUES('WB',1,2,'x',1)");
  await make().tick();assert.equal(calls,1);const row=(await db.query('SELECT state,last_error FROM wb_query_exclusions')).rows[0];assert.deepEqual(row,{state:'pending',last_error:''});
  await make().tick();assert.equal(calls,1);assert.equal((await db.query('SELECT state FROM wb_query_exclusions')).rows[0].state,'pending');
 }finally{await db.close();}
});

test('minus-list failures report exact structural reason without sending any destructive write',async()=>{
 const db=await fixture();let now=Date.parse('2026-10-30T12:00:00Z'),response={},writes=0;
 const pg={query:(...a)=>db.query(...a),connect:async()=>({query:(...a)=>db.query(...a),release(){}})};
 const make=()=>createWbQueryHistory({db:pg,clock:()=>now,tokenFor:async()=> 'diagnostic-token',snapshot:async()=>({campaigns:[]}),request:async(url)=>{if(url.endsWith('/get-minus'))return response;if(url.endsWith('/normquery/list'))return {items:[]};writes++;throw Error('unexpected write');}});
 try{
  const cases=[[{},'нет массива items'],[{items:[]},'нет списка для кампании и артикула'],[{items:[{advert_id:1,nm_id:2,norm_queries:null}]},'norm_queries = null']];
  for(const [res,reason] of cases){
   response=res;await db.exec("INSERT INTO wb_query_exclusions(market,campaign_id,nm_id,query,state,updated_at) VALUES('WB',1,2,'x','pending',1) ON CONFLICT(market,campaign_id,nm_id,query) DO UPDATE SET state='pending'");
   await make().tick();const row=(await db.query('SELECT state,last_error FROM wb_query_exclusions')).rows[0];assert.equal(row.state,'pending');assert.ok(row.last_error.includes(reason));assert.equal(writes,0);now+=13*60*1000;
  }
 }finally{await db.close();}
});


test('unconfirmed WB responses wait and recheck only; old false errors return to queue, no duplicate write',async()=>{
 const db=await fixture();let now=Date.parse('2026-10-30T12:00:00Z'),minus=null,writes=0,reads=0;
 const pg={query:(...a)=>db.query(...a),connect:async()=>({query:(...a)=>db.query(...a),release(){}})};
 const make=()=>createWbQueryHistory({db:pg,clock:()=>now,tokenFor:async()=> 'waiting-token',snapshot:async()=>({campaigns:[]}),request:async(url,_,opts)=>{
  if(url.endsWith('/get-minus')){reads++;return minus===null?{items:[]}:{items:[{advert_id:1,nm_id:2,norm_queries:[...minus]}]};}
  if(url.endsWith('/normquery/list'))return {items:[]};
  if(url.endsWith('/set-minus')){writes++;assert.deepEqual(opts.body.norm_queries,['other','x']);return {};}
  throw Error('Unexpected request');
 }});
 const state=async()=>(await db.query('SELECT state,last_error FROM wb_query_exclusions')).rows[0];
 try{
  await db.exec("INSERT INTO wb_query_exclusions(market,campaign_id,nm_id,query,state,updated_at,last_error) VALUES('WB',1,2,'x','error',1,'WB не подтвердил текущий список минус-фраз')");
  await make().tick();assert.equal((await state()).state,'pending');assert.equal(writes,0);assert.equal(reads,1);
  await make().tick();assert.equal(reads,1);
  now+=13*60*1000;minus=['other'];await make().tick();assert.equal((await state()).state,'checking');assert.equal(writes,1);
  now+=13*60*1000;await make().tick();assert.equal((await state()).state,'checking');assert.equal(writes,1);
  now+=13*60*1000;minus=null;await make().tick();assert.equal((await state()).state,'checking');assert.equal(writes,1);
  now+=13*60*1000;minus=['other','x'];await make().tick();assert.deepEqual(await state(),{state:'confirmed',last_error:''});assert.equal(writes,1);
 }finally{await db.close();}
});

test('pending exclusion and read-back render no warning, confirmed and actual error still visible',()=>{
 const src=readFileSync(new URL('../../wb-query-history-v1.js',import.meta.url),'utf8'),nodes={wbQueryProgress:{},wbQueryResults:{},wqBrief:{}};
 const error='WB HTTP 403',waiting='WB не подтвердил текущий список минус-фраз';
 const rows=[['pending',waiting],['checking',waiting],['restore_pending',waiting],['restore_checking',waiting],['confirmed',''],['error',error]].map(([state,lastError],i)=>({query:'фраза '+i,nmId:2,state:'poor',views:200,clicks:1,cartAdds:0,orders:0,exclusion:{state,lastError}}));
 vm.runInNewContext(src+'\nwbQueryView=view;paintWbQueryResults()', {document:{getElementById:id=>nodes[id]},esc:String,view:{data:{rule:queryRule(),rows,total:rows.length}}});
 const html=nodes.wbQueryResults.innerHTML;
 assert.doesNotMatch(html,/Ждём|В очереди WB|WB не подтвердил текущий список|Проверяем в WB/);
 assert.match(html,/Исключён/);assert.match(html,/class="wqError">WB HTTP 403/);
 assert.equal([...html.matchAll(/class="wqError"/g)].length,1);
});

test('old auto non-confirmations are retried only after fresh qualifying stats and never as an unverified write',async()=>{
 const db=await fixture();let now=Date.parse('2026-10-30T12:00:00Z'),reads=0,writes=0;
 const pg={query:(...a)=>db.query(...a),connect:async()=>({query:(...a)=>db.query(...a),release(){}})};
 const make=()=>createWbQueryHistory({db:pg,clock:()=>now,tokenFor:async()=> 'old-auto-token',snapshot:async()=>({campaigns:[]}),request:async(url)=>{if(url.endsWith('/normquery/list'))return {items:[]};if(url.endsWith('/get-minus')){reads++;return {items:[{advert_id:1,nm_id:2,norm_queries:['x']}]};}writes++;throw Error('unexpected write');}});
 try{
  await db.exec("INSERT INTO wb_query_exclusions(market,campaign_id,nm_id,query,state,source,updated_at,last_error) VALUES('WB',1,2,'x','error','auto',1,'WB не подтвердил текущий список минус-фраз')");
  const rule=queryRule({mode:'counts',autoExclude:true,clickMinViews:100,minClicks:1,minSamples:200,minCarts:1});
  await db.query("INSERT INTO wb_query_rules(market,campaign_id,rule,updated_at) VALUES('WB',1,$1::jsonb,$2)",[JSON.stringify(rule),now]);
  await window(db,'WB','2026-10-25','2026-10-30',[{...row('x',300,0),clicks:0}],now-48*60*60*1000);
  await make().tick();assert.equal(reads,0);assert.equal((await db.query('SELECT state FROM wb_query_exclusions')).rows[0].state,'error');
  await window(db,'WB','2026-10-25','2026-10-30',[{...row('x',300,0),clicks:0}],now);
  await make().tick();assert.equal(reads,1);assert.equal(writes,0);assert.equal((await db.query('SELECT state FROM wb_query_exclusions')).rows[0].state,'confirmed');
 }finally{await db.close();}
});

test('sort picker uses the same vector arrows in closed and open states and preserves all choices',()=>{
 const src=readFileSync(new URL('../../wb-query-history-v1.js',import.meta.url),'utf8'),nodes={wbQueryPanel:{},wbQueryProgress:{},wbQueryResults:{},wqBrief:{}};
 const ctx={document:{getElementById:id=>nodes[id]},esc:String,view:{sort:'ordersDesc',data:{rule:queryRule(),rows:[],total:0}}};
 vm.runInNewContext(src+'\nwbQueryView=view;paintWbQueryHistory()',ctx);
 const html=nodes.wbQueryPanel.innerHTML;
 const dropdown=html.match(/<details id="wbQuerySort"[\s\S]*?<\/details>/)[0];
 assert.match(dropdown,/<summary aria-label="Сортировка: Заказы, по убыванию">[\s\S]*?class="wqSortDirection"/);
 assert.deepEqual([...dropdown.matchAll(/data-sort="([^"]+)"/g)].map(m=>m[1]),['viewsAsc','viewsDesc','clicksAsc','clicksDesc','ordersDesc']);
 assert.equal((dropdown.match(/class="wqSortDirection"/g)||[]).length,6);
 assert.equal((dropdown.match(/aria-pressed="true"/g)||[]).length,1);
 assert.match(dropdown,/data-sort="ordersDesc"[^>]+aria-pressed="true"/);
 assert.doesNotMatch(dropdown,/↑|↓|<select/);
 assert.match(dropdown,/M6 16V4/);assert.match(dropdown,/M6 4v12/);
 assert.match(html,/<select aria-label="Фильтр" id="wbQueryFilter"/);
});

test('choosing a vector sort closes the menu, updates labels, and reloads only the existing server list',async()=>{
 const src=readFileSync(new URL('../../wb-query-history-v1.js',import.meta.url),'utf8'),keys=['viewsAsc','viewsDesc','clicksAsc','clicksDesc','ordersDesc'];
 const summary={attrs:{},setAttribute(k,v){this.attrs[k]=v;},focus(){this.focused=true;}},buttons=keys.map(sort=>({dataset:{sort},attrs:{},setAttribute(k,v){this.attrs[k]=v;}}));
 const picker={open:true,querySelector:()=>summary,querySelectorAll:()=>buttons};
 const ctx={document:{getElementById:id=>id==='wbQuerySort'?picker:null},view:{sort:'viewsAsc',page:3,market:'WB2',id:7,data:{rule:queryRule()}},clearTimeout(){},URLSearchParams,reads:[]};
 vm.createContext(ctx);vm.runInContext(src+'\nwbQueryView=view;reloadWbQueryHistory=()=>reads.push(wbQueryHistoryUrl(wbQueryView));chooseWbQuerySort("clicksDesc")',ctx);
 assert.equal(picker.open,false);assert.equal(summary.focused,true);assert.equal(summary.attrs['aria-label'],'Сортировка: Клики, по убыванию');
 assert.match(summary.innerHTML,/Клики/);assert.match(summary.innerHTML,/M6 4v12/);
 assert.equal(ctx.view.page,1);assert.equal(ctx.view.sort,'clicksDesc');assert.equal(buttons[3].attrs['aria-pressed'],'true');
 assert.ok(buttons.filter((_,i)=>i!==3).every(b=>b.attrs['aria-pressed']==='false'));
 assert.deepEqual(ctx.reads,['/api/promotion/queries/WB2/7?filter=&sort=clicksDesc&page=1']);
});


test('query shortcut spins without opening a loading sheet, then opens the ready panel once and clears spinner',async()=>{
 const src=readFileSync(new URL('../../wb-query-history-v1.js',import.meta.url),'utf8'),box={},classes=new Set(),attrs={},button={classList:{toggle:(k,v)=>v?classes.add(k):classes.delete(k)},setAttribute(k,v){attrs[k]=v;},removeAttribute(k){delete attrs[k];}},sheets=[],calls=[];
 let resolve;
 const ctx={document:{getElementById:id=>id==='wbQueryPanel'?box:null},button,adsMarket:'WB2',AbortController,setTimeout:()=>0,clearTimeout(){},showSheet:html=>sheets.push(html),alert:()=>assert.fail('unexpected alert'),esc:String,adsApi:(path,options)=>{calls.push({path,options});return new Promise(r=>resolve=r);}};
 vm.createContext(ctx);const promise=vm.runInContext(src+'\npaintWbQueryHistory=()=>{};scheduleWbQueryPoll=()=>{};openWbQueryHistory(42,button)',ctx);
 assert.equal(sheets.length,0);assert.equal(button.disabled,true);assert.ok(classes.has('query-loading'));assert.equal(attrs['aria-busy'],'true');
 assert.equal(calls[0].path,'/api/promotion/queries/WB2/42');
 resolve({tracked:true,rule:queryRule(),rows:[]});await promise;
 assert.equal(sheets.length,1);assert.match(sheets[0],/Поисковые кластеры/);assert.doesNotMatch(sheets[0],/Загрузка сохранённой статистики/);
 assert.equal(button.disabled,false);assert.ok(!classes.has('query-loading'));assert.equal(attrs['aria-busy'],undefined);
});

test('query shortcut suppresses stale responses after second tap, navigation or a different sheet, and reports genuine failures only',async()=>{
 const src=readFileSync(new URL('../../wb-query-history-v1.js',import.meta.url),'utf8'),box={},calls=[],sheets=[],alerts=[];
 const makeButton=()=>({classList:{toggle(){}},setAttribute(){},removeAttribute(){}});
 const first=makeButton(),second=makeButton();
 const ctx={document:{getElementById:id=>id==='wbQueryPanel'?box:null},first,second,adsMarket:'WB2',AbortController,setTimeout:()=>0,clearTimeout(){},showSheet:html=>sheets.push(html),alert:msg=>alerts.push(msg),esc:String,adsApi:(path,options)=>new Promise((resolve,reject)=>calls.push({path,options,resolve,reject}))};
 vm.createContext(ctx);vm.runInContext(src+'\npaintWbQueryHistory=()=>{};scheduleWbQueryPoll=()=>{};',ctx);
 const a=vm.runInContext('openWbQueryHistory(1,first)',ctx),b=vm.runInContext('openWbQueryHistory(2,second)',ctx);
 assert.equal(calls[0].options.signal.aborted,true);assert.equal(first.disabled,false);assert.equal(second.disabled,true);
 calls[0].resolve({tracked:true,rule:queryRule()});await a;assert.equal(sheets.length,0);assert.equal(second.disabled,true);
 vm.runInContext('cancelWbQueryOpen()',ctx);calls[1].resolve({tracked:true,rule:queryRule()});await b;assert.equal(sheets.length,0);assert.equal(second.disabled,false);
 const fail=vm.runInContext('openWbQueryHistory(3,first)',ctx);calls[2].reject(Error('Нет связи'));await fail;
 assert.equal(first.disabled,false);assert.equal(sheets.length,0);assert.equal(alerts.length,1);assert.match(alerts[0],/Нет связи/);
 const switched=vm.runInContext('openWbQueryHistory(4,second)',ctx);ctx.adsMarket='WB';calls[3].resolve({tracked:true,rule:queryRule()});await switched;
 assert.equal(second.disabled,false);assert.equal(sheets.length,0);assert.equal(alerts.length,1);
});

test('WB stepped basket threshold keeps a partial block and raises only at completed boundaries',()=>{
 const rule=queryRule({mode:'counts',clickMinViews:100,minClicks:1,minSamples:200,minCarts:1,autoExclude:true});
 const check=(views,cartAdds,clicks=30)=>queryVerdict({views,cartAdds,clicks,orders:0},rule).state;
 assert.equal(check(374,1),'good');
 assert.equal(check(399,1),'good');
 assert.equal(check(400,1),'poor');
 assert.equal(check(400,2),'good');
 assert.equal(check(999,4),'good');
 assert.equal(check(1000,4),'poor');
 assert.equal(check(1000,5),'good');
 assert.equal(check(199,0,1),'collecting');
 assert.equal(check(200,1,1),'poorClicks');
 assert.equal(check(200,1,2),'good');
 assert.equal(check(999,4,8),'poorClicks');
 assert.equal(check(999,4,9),'good');
 assert.equal(check(1000,5,9),'poorClicks');
 assert.equal(check(1000,5,10),'good');
 assert.equal(queryVerdict({views:1000,clicks:0,cartAdds:5},{...rule,minClicks:0}).state,'good');
 assert.equal(queryVerdict({views:1000,clicks:10,cartAdds:0},{...rule,minCarts:0}).state,'good');
 assert.equal(queryVerdict({views:null,clicks:0,cartAdds:0},rule).state,'unknown');
 assert.equal(canAutoExclude({views:400,clicks:15,cartAdds:1,orders:0},rule),true);
 assert.equal(canAutoExclude({views:374,clicks:15,cartAdds:1,orders:0},rule),false);
});

test('stepped minima are based only on post-order impressions after immunity',()=>{
 const rule=queryRule({mode:'counts',clickMinViews:100,minClicks:1,minSamples:200,minCarts:1,autoExclude:true});
 const base={orderCount:1,orders:1,orderViews:5000,orderClicks:150,orderCarts:30};
 const row=(views,clicks,carts)=>({...base,views:base.orderViews+views,clicks:base.orderClicks+clicks,cartAdds:base.orderCarts+carts});
 assert.equal(queryVerdict(row(999,0,0),rule).state,'immune');
 assert.equal(canAutoExclude(row(999,0,0),rule),false);
 assert.equal(queryVerdict(row(1000,10,4),rule).state,'poor');
 assert.equal(queryVerdict(row(1000,10,5),rule).state,'good');
 assert.equal(queryVerdict(row(1199,11,5),rule).state,'good');
 assert.equal(queryVerdict(row(1200,12,5),rule).state,'poor');
});

test('query worker skips nonexistent cabinet and reuses unchanged window plan without skipping real collection',async()=>{
 const db=await fixture();let now=Date.parse('2026-10-30T12:00:00Z');const sql=[],markets=[],calls=[];
 const pg={query:(q,...args)=>{sql.push(q);return db.query(q,...args)},connect:async()=>({query:(q,...args)=>{sql.push(q);return db.query(q,...args)},release(){}})};
 try{
  const controller=createWbQueryHistory({db:pg,markets:['WB'],clock:()=>now,tokenFor:async m=>'plan-token',snapshot:async m=>{markets.push(m);return {campaigns:[{id:1,status:9,paymentType:'cpm',nmIds:[2],historyStart:'2026-10-01'}]}},request:async(url,token,opts)=>{calls.push(url);return {stats:[{advert_id:1,nm_id:2,stats:[{norm_query:'x',views:100,clicks:1,atbs:1,orders:0}]}]}}});
  await controller.tick();
  const planReads=()=>sql.filter(q=>q.includes('SELECT campaign_id,nm_id,date_from::text AS f')).length;
  const initial=planReads();assert.equal(initial,1);assert.equal(calls.length,1);
  now+=60000;await controller.tick();assert.equal(planReads(),initial);assert.equal(calls.length,1);
  now+=15*60000;await controller.tick();assert.equal(planReads(),initial+1);assert.ok(calls.length>=2);
  assert.deepEqual(markets,['WB','WB','WB']);
 }finally{await db.close()}
});

test('legacy manual fetch failed retries only after reading WB; permanent errors are not retried',async()=>{
 const db=await fixture();let now=Date.parse('2027-01-01T12:00:00Z'),reads=0,writes=0;
 const pg={query:(...a)=>db.query(...a),connect:async()=>({query:(...a)=>db.query(...a),release(){}})};
 const make=()=>createWbQueryHistory({db:pg,clock:()=>now,tokenFor:async()=> 'wb2-retry-token',snapshot:async()=>null,request:async(url)=>{
  if(url.endsWith('/get-minus')){reads++;return {items:[{advert_id:1,nm_id:2,norm_queries:['x','other']}]};}
  writes++;throw Error('unexpected write');
 }});
 try{
  await db.exec("INSERT INTO wb_query_exclusions(market,campaign_id,nm_id,query,state,updated_at,last_error) VALUES('WB2',1,2,'x','error',1,'fetch failed'),('WB2',1,2,'permanent','error',1,'HTTP 403')");
  await make().tick();
  assert.equal(reads,1);assert.equal(writes,0);
  assert.deepEqual((await db.query('SELECT query,state,last_error FROM wb_query_exclusions ORDER BY query')).rows,[{query:'permanent',state:'error',last_error:'HTTP 403'},{query:'x',state:'confirmed',last_error:''}]);
 }finally{await db.close();}
});

test('temporary get and uncertain set failures retain queue, obey cooldown and preserve every other phrase',async()=>{
 const db=await fixture();let now=Date.parse('2027-01-01T12:00:00Z'),minus=['other'],reads=0,writes=0;
 const pg={query:(...a)=>db.query(...a),connect:async()=>({query:(...a)=>db.query(...a),release(){}})};
 const make=()=>createWbQueryHistory({db:pg,clock:()=>now,tokenFor:async()=> 'retry-token',snapshot:async()=>null,request:async(url,_,opts)=>{
  if(url.endsWith('/normquery/list'))return {items:[]};
  if(url.endsWith('/get-minus')){reads++;if(reads===1)throw new TypeError('fetch failed');return {items:[{advert_id:1,nm_id:2,norm_queries:[...minus]}]};}
  writes++;minus=opts.body.norm_queries;throw Object.assign(Error('This operation was aborted'),{name:'AbortError'});
 }});
 const state=async()=>(await db.query('SELECT state,last_error FROM wb_query_exclusions')).rows[0];
 try{
  await db.exec("INSERT INTO wb_query_exclusions(market,campaign_id,nm_id,query,state,updated_at) VALUES('WB2',1,2,'x','pending',1)");
  await make().tick();assert.equal(reads,1);assert.equal(writes,0);assert.equal((await state()).state,'pending');assert.match((await state()).last_error,/повторим/);
  await make().tick();assert.equal(reads,1);
  now+=13*60*1000;await make().tick();assert.equal(reads,2);assert.equal(writes,1);assert.deepEqual(minus,['other','x']);assert.equal((await state()).state,'pending');
  now+=13*60*1000;await make().tick();assert.equal(reads,3);assert.equal(writes,1);assert.deepEqual(await state(),{state:'confirmed',last_error:''});
 }finally{await db.close();}
});

test('retries a failed set only after fresh read; restores after uncertain write without deleting other phrases',async()=>{
 const db=await fixture();let now=Date.parse('2027-01-01T12:00:00Z'),minus=['other','x'],writes=0,reads=0;
 const pg={query:(...a)=>db.query(...a),connect:async()=>({query:(...a)=>db.query(...a),release(){}})};
 const make=()=>createWbQueryHistory({db:pg,clock:()=>now,tokenFor:async()=> 'restore-retry-token',snapshot:async()=>null,request:async(url,_,opts)=>{
  if(url.endsWith('/normquery/list'))return {items:[]};
  if(url.endsWith('/get-minus')){reads++;return {items:[{advert_id:1,nm_id:2,norm_queries:[...minus]}]};}
  writes++;if(writes===1)throw Object.assign(Error('WB unavailable'),{status:503});
  minus=opts.body.norm_queries;throw new TypeError('fetch failed');
 }});
 try{
  await db.exec("INSERT INTO wb_query_exclusions(market,campaign_id,nm_id,query,state,updated_at,last_error) VALUES('WB2',1,2,'x','restore_error',1,'fetch failed')");
  await make().tick();assert.equal(writes,1);assert.equal((await db.query('SELECT state FROM wb_query_exclusions')).rows[0].state,'restore_pending');
  minus.push('new');now+=13*60*1000;await make().tick();assert.equal(reads,2);assert.equal(writes,2);assert.deepEqual(minus,['other','new']);
  now+=13*60*1000;await make().tick();assert.equal(reads,3);assert.equal(writes,2);assert.deepEqual((await db.query('SELECT state,last_error FROM wb_query_exclusions')).rows[0],{state:'restored',last_error:''});
 }finally{await db.close();}
});

test('legacy auto fetch failure still requires fresh qualifying statistics and current enabled rule',async()=>{
 const db=await fixture();let now=Date.parse('2026-10-30T12:00:00Z'),reads=0,writes=0;
 const pg={query:(...a)=>db.query(...a),connect:async()=>({query:(...a)=>db.query(...a),release(){}})};
 const make=()=>createWbQueryHistory({db:pg,clock:()=>now,tokenFor:async()=> 'auto-retry-token',snapshot:async()=>null,request:async(url,_,opts)=>{
  if(url.endsWith('/normquery/list'))return {items:[]};
  if(url.endsWith('/get-minus')){reads++;return {items:[{advert_id:1,nm_id:2,norm_queries:['other']}]};}
  writes++;assert.deepEqual(opts.body.norm_queries,['other','x']);return {};
 }});
 try{
  await db.exec("INSERT INTO wb_query_exclusions(market,campaign_id,nm_id,query,state,source,updated_at,last_error) VALUES('WB',1,2,'x','error','auto',1,'fetch failed')");
  const rule=queryRule({autoExclude:true,minSamples:200});
  await db.query("INSERT INTO wb_query_rules(market,campaign_id,rule,updated_at) VALUES('WB',1,$1::jsonb,$2)",[JSON.stringify(rule),now]);
  await window(db,'WB','2026-10-25','2026-10-30',[row('x',300,0)],now-48*60*60*1000);
  await make().tick();assert.equal(reads,0);assert.equal(writes,0);
  await window(db,'WB','2026-10-25','2026-10-30',[row('x',300,0)],now);
  await make().tick();assert.equal(reads,1);assert.equal(writes,1);
 }finally{await db.close();}
});

test('retry label is readable and not a false confirmation or permanent red error',()=>{
 const src=readFileSync(new URL('../../wb-query-history-v1.js',import.meta.url),'utf8'),nodes={wbQueryProgress:{},wbQueryResults:{},wqBrief:{}};
 const rows=[{query:'x',nmId:2,state:'poor',views:300,clicks:1,cartAdds:0,orders:0,exclusion:{state:'pending',lastError:'Временный сбой связи с WB · повторим'}},{query:'y',nmId:2,state:'poor',views:300,clicks:1,cartAdds:0,orders:0,exclusion:{state:'error',lastError:'fetch failed'}}];
 vm.runInNewContext(src+'\nwbQueryView=view;paintWbQueryResults()', {document:{getElementById:id=>nodes[id]},esc:String,view:{data:{rule:queryRule(),rows,total:rows.length}}});
 assert.match(nodes.wbQueryResults.innerHTML,/Временный сбой связи с WB · повторим/);
 assert.match(nodes.wbQueryResults.innerHTML,/class="wqError">Сбой связи с WB/);
 assert.doesNotMatch(nodes.wbQueryResults.innerHTML,/fetch failed|Исключён/);
});

test('WB cluster membership requires explicit exact non-contradictory active/excluded evidence',()=>{
 const group={advertId:1,nmId:2,normQueries:{active:['active'],excluded:['excluded'],archived:['archived']}};
 assert.equal(wbClusterMembership({items:[group]},1,2,'active'),'active');
 assert.equal(wbClusterMembership({items:[group]},1,2,'excluded'),'excluded');
 for(const query of ['archived','missing','EXCLUDED'])assert.equal(wbClusterMembership({items:[group]},1,2,query),null);
 assert.equal(wbClusterMembership({items:[group]},1,3,'excluded'),null);
 assert.equal(wbClusterMembership({items:[group,group]},1,2,'excluded'),null);
 assert.equal(wbClusterMembership({items:[{...group,normQueries:{excluded:['x'],active:['x']}}]},1,2,'x'),null);
 assert.equal(wbClusterMembership({items:[{...group,normQueries:{excluded:['x',null]}}]},1,2,'x'),null);
 assert.equal(wbClusterMembership({items:[{...group,normQueries:{excluded:['x'],active:null}}]},1,2,'x'),'excluded');
});

test('read-only cluster reconciliation resolves old automatic failures by observed status, without a write or fresh auto eligibility',async()=>{
 const db=await fixture(),now=Date.parse('2027-01-02T12:00:00Z'),calls=[];
 const pg={query:(...a)=>db.query(...a),connect:async()=>({query:(...a)=>db.query(...a),release(){}})};
 const c=createWbQueryHistory({db:pg,clock:()=>now,markets:['WB2'],tokenFor:async()=> 'reconcile-token',snapshot:async()=>({campaigns:[]}),request:async(url,_,opts)=>{
  calls.push(url);
  if(!url.endsWith('/normquery/list'))throw Error('unexpected write or read');
  assert.deepEqual(opts.body.items,[{advertId:1,nmId:2},{advertId:1,nmId:3}]);
  return {items:[{advertId:1,nmId:2,normQueries:{active:['active'],excluded:['excluded'],archived:['archived']}},{advertId:1,nmId:4,normQueries:{excluded:['wrong']}}]};
 }});
 try{
  for(const q of ['active','excluded','archived','missing'])await db.query("INSERT INTO wb_query_exclusions(market,campaign_id,nm_id,query,state,source,updated_at,last_error) VALUES('WB2',1,2,$1,'error','auto',1,'fetch failed')",[q]);
  await db.exec("INSERT INTO wb_query_exclusions(market,campaign_id,nm_id,query,state,source,updated_at,last_error) VALUES('WB2',1,3,'wrong','error','auto',1,'fetch failed'),('WB2',1,2,'permanent','error','auto',1,'HTTP 403'),('WB',1,2,'excluded','error','auto',1,'fetch failed')");
  await c.tick();assert.equal(calls.length,1);
  const rows=(await db.query("SELECT query,state,last_error FROM wb_query_exclusions WHERE market='WB2' ORDER BY query")).rows;
  assert.deepEqual(rows,[
   {query:'active',state:'cancelled',last_error:''},
   {query:'archived',state:'error',last_error:'fetch failed'},
   {query:'excluded',state:'confirmed',last_error:''},
   {query:'missing',state:'error',last_error:'fetch failed'},
   {query:'permanent',state:'error',last_error:'HTTP 403'},
   {query:'wrong',state:'error',last_error:'fetch failed'}]);
  assert.equal((await db.query("SELECT state FROM wb_query_exclusions WHERE market='WB'")).rows[0].state,'error');
  await c.tick();assert.equal(calls.length,1,'persistent endpoint cooldown');
 }finally{await db.close();}
});

test('missing full minus-list uses only positive cluster confirmation, never overwrites the list',async()=>{
 const db=await fixture(),now=Date.parse('2027-01-02T12:00:00Z'),calls=[];
 const pg={query:(...a)=>db.query(...a),connect:async()=>({query:(...a)=>db.query(...a),release(){}})};
 const c=createWbQueryHistory({db:pg,clock:()=>now,markets:['WB2'],tokenFor:async()=> 'reconcile-missing-token',snapshot:async()=>({campaigns:[]}),request:async(url,_,opts)=>{
  calls.push(url);
  if(url.endsWith('/get-minus'))return {items:[]};
  if(url.endsWith('/normquery/list'))return {items:[{advertId:1,nmId:2,normQueries:{active:['pending-active','restored'],excluded:['confirmed','still-excluded'],archived:['archived']}}]};
  throw Error('unexpected set-minus');
 }});
 try{
  await db.exec(`INSERT INTO wb_query_exclusions(market,campaign_id,nm_id,query,state,source,updated_at,last_error) VALUES
   ('WB2',1,2,'confirmed','checking','manual',1,''),
   ('WB2',1,2,'pending-active','pending','manual',2,'WB не подтвердил текущий список минус-фраз: нет списка'),
   ('WB2',1,2,'archived','pending','manual',2,'WB не подтвердил текущий список минус-фраз: нет списка'),
   ('WB2',1,2,'restored','restore_checking','manual',2,'WB не подтвердил текущий список минус-фраз: нет списка'),
   ('WB2',1,2,'still-excluded','restore_pending','manual',2,'WB не подтвердил текущий список минус-фраз: нет списка')`);
  await c.tick();
  assert.deepEqual(calls.map(x=>x.split('/').at(-1)),['get-minus','list']);
  const rows=(await db.query('SELECT query,state FROM wb_query_exclusions ORDER BY query')).rows;
  assert.deepEqual(rows,[{query:'archived',state:'pending'},{query:'confirmed',state:'confirmed'},{query:'pending-active',state:'pending'},{query:'restored',state:'restored'},{query:'still-excluded',state:'restore_pending'}]);
 }finally{await db.close();}
});
