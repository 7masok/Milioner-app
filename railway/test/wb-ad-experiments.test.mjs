import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {PGlite} from '@electric-sql/pglite';
import {experimentPlan,experimentSlot,advanceExperiment,createAdExperiments} from '../src/wb-ad-experiments.js';
const input={campaignIds:[1,2,3],startDate:'2026-11-02',switchTime:'00:00',days:21};
const plan=experimentPlan(input,[1,2,3]),DAY=86400000;
function ioFixture(initial={1:11,2:11,3:11}){const status=new Map(Object.entries(initial).map(([a,b])=>[Number(a),b])),calls=[];let gate='';const io={read:async ids=>ids.filter(x=>status.has(x)).map(id=>({id,status:status.get(id)})),gate:async()=>gate,action:async(id,action)=>{calls.push([id,action]);status.set(id,action==='start'?9:11);}};return {io,status,calls,setGate:s=>gate=s};}
test('plan validation and Almaty boundaries rotate 3 campaigns across 21 days and stop at the end',()=>{
 assert.equal(plan.startAt,Date.parse('2026-11-01T19:00:00Z'));assert.equal(experimentSlot(plan,plan.startAt-1).state,'waiting');
 for(let i=0;i<21;i++){const slot=experimentSlot(plan,plan.startAt+i*DAY);assert.equal(slot.day,i+1);assert.equal(slot.campaignId,[1,2,3][i%3]);}
 assert.equal(experimentSlot(plan,plan.startAt+21*DAY).state,'finished');
 for(const bad of [{campaignIds:[1,1]},{campaignIds:[1,4]},{campaignIds:[1]},{days:91},{days:1},{startDate:'2026-02-30'},{switchTime:'25:00'}])assert.throws(()=>experimentPlan({...input,...bad},[1,2,3]));
});
test('a future plan causes no marketplace calls; repeated checks do not repeat a start',async()=>{
 const f=ioFixture();let r=await advanceExperiment(plan,{},f.io,plan.startAt-1);assert.equal(f.calls.length,0);
 r=await advanceExperiment(plan,r,f.io,plan.startAt);assert.equal(r.state,'running');assert.deepEqual(f.calls,[[1,'start']]);
 r=await advanceExperiment(plan,r,f.io,plan.startAt+60000);assert.equal(r.state,'running');assert.equal(f.calls.length,1);
 r=await advanceExperiment(plan,r,f.io,plan.startAt+DAY);assert.deepEqual(f.calls.slice(1),[[1,'pause'],[2,'start']]);assert.equal(r.campaignId,2);
});
test('pause confirmation precedes a start; missing/ended campaigns and rate limits never lead to an unsafe start',async()=>{
 const f=ioFixture({1:9,2:11,3:11});f.io.action=async(id,a)=>{f.calls.push([id,a]);};
 const r=await advanceExperiment(plan,{},f.io,plan.startAt+DAY);assert.equal(r.state,'error');assert.deepEqual(f.calls,[[1,'pause']]);
 const missing=ioFixture();missing.status.delete(3);assert.equal((await advanceExperiment(plan,{},missing.io,plan.startAt)).state,'error');assert.equal(missing.calls.length,0);
 const ended=ioFixture({1:7,2:11,3:11});assert.equal((await advanceExperiment(plan,{},ended.io,plan.startAt)).state,'blocked');assert.equal(ended.calls.length,0);
 const limited=ioFixture({1:9,2:11,3:11});limited.io.action=async()=>{throw Object.assign(Error('WB 429'),{retryAt:plan.startAt+DAY+3600000});};
 const e=await advanceExperiment(plan,{},limited.io,plan.startAt+DAY);assert.equal(e.state,'error');assert.equal(e.retryAt,plan.startAt+DAY+3600000);
 let reads=0;limited.io.read=async()=>{reads++;return [];};await advanceExperiment(plan,e,limited.io,plan.startAt+DAY+60000);assert.equal(reads,0);
});
test('stock/budget/manual gates stop the current campaign without starting another; unexpected WB pause is not reversed',async()=>{
 const f=ioFixture({1:9,2:11,3:11});f.setGate('Нет остатка');let r=await advanceExperiment(plan,{},f.io,plan.startAt);assert.equal(r.state,'blocked');assert.deepEqual(f.calls,[[1,'pause']]);
 const g=ioFixture();r=await advanceExperiment(plan,{},g.io,plan.startAt);g.status.set(1,11);r=await advanceExperiment(plan,r,g.io,plan.startAt+60000);assert.equal(r.state,'blocked');assert.equal(g.calls.length,1);
});
test('stop and end pause every active owned campaign and wait for readback before finishing',async()=>{
 const f=ioFixture({1:9,2:9,3:11});let r=await advanceExperiment(plan,{},f.io,plan.startAt+60000,true);assert.equal(r.state,'stopped');assert.deepEqual(f.calls,[[1,'pause'],[2,'pause']]);
 const e=ioFixture({1:11,2:9,3:11});r=await advanceExperiment(plan,{},e.io,plan.startAt+21*DAY);assert.equal(r.state,'finished');assert.deepEqual(e.calls,[[2,'pause']]);
});
async function sqlFixture(){const pg=new PGlite();for(const p of ['154_wb_ad_groups.sql','155_wb_ad_experiments.sql'])await pg.exec(fs.readFileSync(new URL('../migrations/'+p,import.meta.url),'utf8'));const db={query:(...a)=>pg.query(...a),connect:async()=>({query:(...a)=>pg.query(...a),release(){}})};const id='00000000-0000-0000-0000-000000000001';await pg.query("INSERT INTO wb_ad_groups(market,id,name,created_at,updated_at) VALUES('WB2',$1,'Нож777',1,1)",[id]);for(const cid of [1,2,3])await pg.query("INSERT INTO wb_ad_group_members VALUES('WB2',$1,$2)",[id,cid]);const f=ioFixture();let validates=0;const api=createAdExperiments({db,snapshot:async()=>({campaigns:[1,2,3].map(id=>({id,status:11}))}),clock:()=>plan.startAt-60000,io:{validate:async()=>{validates++;},forMarket:()=>f.io}});return {pg,db,id,api,f,validates:()=>validates};}
test('real SQL draft persists without actions, activation is explicit/versioned and blocks group edits/manual starts',async()=>{
 const f=await sqlFixture();try{
 await f.api.change('WB2',f.id,{...input,version:0,operation:'save'});let r=(await f.api.list('WB2'))[0];assert.equal(r.enabled,false);assert.equal(f.validates(),0);await f.api.run('WB2');assert.equal(f.f.calls.length,0);
 assert.equal((await f.api.list('WB')).length,0);
 await assert.rejects(()=>f.api.change('WB2',f.id,{...input,version:0,operation:'start'}),/уже изменён/);
 await f.api.change('WB2',f.id,{...input,version:r.version,operation:'start'});r=(await f.api.list('WB2'))[0];assert.equal(r.enabled,true);assert.equal(f.validates(),1);assert.deepEqual([...(await f.api.managedIds('WB2'))],[1,2,3]);
 await assert.rejects(()=>f.api.blockEdit(f.db,'WB2',f.id),/остановите тест/);await assert.rejects(()=>f.api.manualAction('WB2',1,'start'),/остановите тест/);
 await f.api.manualAction('WB2',1,'pause');r=(await f.api.list('WB2'))[0];assert.equal(r.enabled,false);assert.equal(r.stopping,true);
 await f.api.run('WB2');r=(await f.api.list('WB2'))[0];assert.equal(r.stopping,false);assert.equal(r.runtime.state,'stopped');await f.api.blockEdit(f.db,'WB2',f.id);
 }finally{await f.pg.close();}
});
const html=fs.readFileSync(new URL('../../index.html',import.meta.url),'utf8');
function fn(n){const a=html.indexOf('function '+n+'(');return html.slice(a,html.indexOf('\n}',a)+2);}
test('freshness tolerates a normal 15-minute cycle and distinguishes WB retry from partial data',()=>{
 const ctx={Date,Number,Boolean,esc:String};vm.createContext(ctx);vm.runInContext(fn('adsFreshnessHtml'),ctx);const now=Date.parse('2026-11-01T00:00:00Z'),d={updatedAt:now-16*60000,campaigns:[]};assert.doesNotMatch(ctx.adsFreshnessHtml(d,now),/ad-warning/);assert.match(ctx.adsFreshnessHtml({...d,updatedAt:now-21*60000},now),/старше 20/);assert.match(ctx.adsFreshnessHtml({...d,nextAttemptAt:now+60000,lastError:'HTTP 429'},now),/ограничил запросы/);assert.match(ctx.adsFreshnessHtml({...d,lastError:'timeout'},now),/Часть статистики/);
});
test('a restarted SQL worker continues the saved rotation and persists confirmation/history',async()=>{
 const f=await sqlFixture();try{
 await f.api.change('WB2',f.id,{...input,version:0,operation:'start'});
 let now=plan.startAt;const worker=()=>createAdExperiments({db:f.db,snapshot:async()=>null,clock:()=>now,io:{forMarket:()=>f.f.io}});
 await worker().run('WB2');let r=(await f.api.list('WB2'))[0];assert.equal(r.runtime.state,'running');assert.equal(r.runtime.campaignId,1);assert.equal(r.runtime.history.length,1);
 now+=DAY;await worker().run('WB2');r=(await f.api.list('WB2'))[0];assert.equal(r.runtime.campaignId,2);assert.deepEqual(f.f.calls,[[1,'start'],[1,'pause'],[2,'start']]);assert.equal(r.runtime.history.length,2);
 }finally{await f.pg.close();}
});
test('test form and preview render three named slots, escape names and show the first seven days',()=>{
 const extract=n=>{const i=html.indexOf('function '+n+'('),end=html.slice(i+10).search(/\n(?:async )?function |\n(?:let|const) /);return html.slice(i,end<0?undefined:i+10+end);};
 let sheet='';const fields={wbTestCampaign0:{value:'1'},wbTestCampaign1:{value:'2'},wbTestCampaign2:{value:'3'},wbTestDate:{value:'2026-11-02'},wbTestTime:{value:'00:00'},wbTestDays:{value:'21'},wbTestPreview:{}};
 const ctx={Date,Number,String,Set,Math,clearTimeout:()=>{},wbAdTestPollTimer:0,wbAdTestEditor:null,adsMarket:'WB2',adsDashboardData:{campaigns:[1,2,3].map(id=>({id,name:'<Нож> '+id})),groups:[{id:'g',name:'<Нож777>',campaignIds:[1,2,3]}]},esc:x=>String(x).replaceAll('<','&lt;').replaceAll('>','&gt;'),showSheet:s=>sheet=s,document:{getElementById:n=>fields[n]}};
 vm.createContext(ctx);vm.runInContext(['wbAdTestStatus','openWbAdTest','rHistory','wbAdTestInput','previewWbAdTest'].map(extract).join('\n'),ctx);ctx.openWbAdTest('g');assert.match(sheet,/&lt;Нож777&gt;/);assert.doesNotMatch(sheet,/<Нож777>/);for(let i=0;i<3;i++)assert.ok(sheet.includes('id="wbTestCampaign'+i+'"'));assert.match(sheet,/Запустить тест/);assert.doesNotMatch(sheet,/Сохранить план|Показать план|Перед включением/);assert.equal(ctx.previewWbAdTest(),true);assert.match(fields.wbTestPreview.innerHTML,/Первые 7 дней/);fields.wbTestCampaign2.value='2';assert.equal(ctx.previewWbAdTest(),false);
});

test('automatic preparation pauses all three active campaigns while waiting for tomorrow, then starts only the first',async()=>{
 const p={...plan,autoPrepare:true},f=ioFixture({1:9,2:9,3:9});
 let runtime=await advanceExperiment(p,{},f.io,p.startAt-60000);
 assert.equal(runtime.state,'waiting');assert.deepEqual(f.calls,[[1,'pause'],[2,'pause'],[3,'pause']]);
 runtime=await advanceExperiment(p,runtime,f.io,p.startAt);assert.equal(runtime.state,'running');assert.deepEqual(f.calls.at(-1),[1,'start']);assert.deepEqual([...f.status.values()],[9,11,11]);
});
test('one-click start persists ownership and prepares rules atomically without external actions in the transaction',async()=>{
 const f=await sqlFixture();try{
 let prepared=0,now=plan.startAt+12345;
 const api=createAdExperiments({db:f.db,snapshot:async()=>({campaigns:[1,2,3].map(id=>({id,status:9}))}),clock:()=>now,io:{validate:async()=>({nmId:777}),prepare:async(c,m,ids)=>{prepared++;assert.equal(m,'WB2');assert.deepEqual(ids,[1,2,3]);assert.equal((await c.query('SELECT COUNT(*)::int AS n FROM wb_ad_experiments')).rows[0].n,0);},forMarket:()=>f.f.io}});
 await api.change('WB2',f.id,{...input,version:0,operation:'start',autoPrepare:true,startMode:'now'});
 const row=(await api.list('WB2'))[0];assert.equal(prepared,1);assert.equal(row.enabled,true);assert.equal(row.plan.startAt,now);assert.equal(row.plan.nmId,'777');assert.equal(f.f.calls.length,0);
 await api.run('WB2');assert.equal((await api.list('WB2'))[0].runtime.state,'running');assert.deepEqual(f.f.calls,[[1,'start']]);
 await assert.rejects(()=>api.change('WB2',f.id,{...input,version:0,operation:'start',autoPrepare:true,startMode:'now'}),/уже изменён/);assert.equal(prepared,1);
 }finally{await f.pg.close();}
});
test('failed preparation rolls back activation and a saved draft never prepares campaigns',async()=>{
 const f=await sqlFixture();try{
 let prepares=0;const api=createAdExperiments({db:f.db,snapshot:async()=>({campaigns:[1,2,3].map(id=>({id,status:9}))}),clock:()=>plan.startAt-60000,io:{validate:async()=>({nmId:777}),prepare:async()=>{prepares++;throw Error('prepare failed');},forMarket:()=>f.f.io}});
 await assert.rejects(()=>api.change('WB2',f.id,{...input,version:0,operation:'start',autoPrepare:true}),/prepare failed/);assert.equal((await api.list('WB2')).length,0);
 await api.change('WB2',f.id,{...input,version:0,operation:'save',autoPrepare:true});assert.equal(prepares,1);assert.equal((await api.list('WB2'))[0].enabled,false);assert.equal(f.f.calls.length,0);
 }finally{await f.pg.close();}
});
test('automatic preparation still pauses safely on stock or budget blocks and never starts before confirming pauses',async()=>{
 const p={...plan,autoPrepare:true},f=ioFixture({1:9,2:9,3:9});f.setGate('Дневной лимит уже достигнут.');
 const blocked=await advanceExperiment(p,{},f.io,p.startAt);assert.equal(blocked.state,'blocked');assert.equal(f.calls.filter(x=>x[1]==='start').length,0);assert.ok([...f.status.values()].every(x=>x===11));
 const g=ioFixture({1:9,2:9,3:9});g.io.action=async(id,a)=>g.calls.push([id,a]);const result=await advanceExperiment(p,{},g.io,p.startAt);assert.equal(result.state,'error');assert.equal(g.calls.filter(x=>x[1]==='start').length,0);
});
test('automatic mode retains stock, freshness and enabled spending caps while allowing campaigns without local limits',async()=>{
 const source=fs.readFileSync(new URL('../src/wb-ads.js',import.meta.url),'utf8'),start=source.indexOf('async function experimentStartBlock('),end=source.indexOf('\nconst wbCampaignGroups=',start);
 let rule={},stockReason='',snap={updatedAt:Date.now(),day:'today',campaigns:[{id:1,status:11,nmIds:[777],todaySpend:5}]};
 const ctx={Date,Number,String,Array,storedSnapshot:async()=>snap,rules:async()=>new Map([[1,rule]]),inventoryFor:async()=>new Map([[1,{}]]),stockBlock:()=>stockReason,localDate:()=> 'today'};vm.createContext(ctx);vm.runInContext(source.slice(start,end),ctx);
 assert.equal(await ctx.experimentStartBlock('WB2',1,'777',true),'');
 rule={enabled:true,dailyLimit:4};assert.match(await ctx.experimentStartBlock('WB2',1,'777',true),/лимит уже достигнут/);
 rule={};stockReason='Нет остатка';assert.equal(await ctx.experimentStartBlock('WB2',1,'777',true),'Нет остатка');stockReason='';
 rule={stockPaused:true};assert.match(await ctx.experimentStartBlock('WB2',1,'777',true),/остатков/);rule={manualPaused:true};assert.match(await ctx.experimentStartBlock('WB2',1,'777',true),/Ручная пауза/);rule={};
 snap={...snap,updatedAt:Date.now()-21*60000};rule={enabled:true,dailyLimit:100};assert.match(await ctx.experimentStartBlock('WB2',1,'777',true),/свежие/);rule={};assert.equal(await ctx.experimentStartBlock('WB2',1,'777',true),'');snap={...snap,updatedAt:Date.now()-71*60000};assert.match(await ctx.experimentStartBlock('WB2',1,'777',true),/состава/);
 assert.match(source,/experimentTimer=setInterval/);assert.match(source,/schedule_enabled=FALSE/);
});

function deferredFixture(initial={1:11,2:11,3:11}){const f=ioFixture(initial);let observedAt=plan.startAt,rows=[...f.status].map(([id,status])=>({id,status})),reads=0;f.io.protocol='count-v1';f.io.read=async()=>{reads++;return {rows,observedAt,nextAt:observedAt+901000}};return {...f,refresh:at=>{observedAt=at;rows=[...f.status].map(([id,status])=>({id,status}));},reads:()=>reads};}
test('base-token status cache starts once and confirms in a later allowed slot without rereading details or mistaking pending start for manual pause',async()=>{
 const f=deferredFixture();let r=await advanceExperiment(plan,{},f.io,plan.startAt);assert.equal(r.state,'starting');assert.deepEqual(f.calls,[[1,'start']]);assert.ok(r.pendingStartAt>plan.startAt);
 const count=f.reads();r=await advanceExperiment(plan,r,f.io,plan.startAt+60000);assert.equal(r.state,'starting');assert.equal(f.reads(),count);assert.equal(f.calls.length,1);
 f.refresh(plan.startAt+901000);r=await advanceExperiment(plan,r,f.io,plan.startAt+901000);assert.equal(r.state,'running');assert.equal(r.pendingStartAt,0);assert.equal(f.calls.length,1);
 f.status.set(1,11);f.refresh(plan.startAt+1802000);r=await advanceExperiment(plan,r,f.io,plan.startAt+1802000);assert.equal(r.state,'blocked');assert.equal(f.calls.length,1);
});
test('delayed WB observations require confirmed pauses in later slots before another campaign starts',async()=>{
 const f=deferredFixture({1:9,2:11,3:9});let r=await advanceExperiment(plan,{},f.io,plan.startAt+DAY);assert.equal(r.state,'pausing');assert.deepEqual(f.calls,[[1,'pause'],[3,'pause']]);assert.ok(!f.calls.some(x=>x[1]==='start'));
 f.refresh(plan.startAt+DAY+901000);r=await advanceExperiment(plan,r,f.io,plan.startAt+DAY+901000);assert.equal(r.state,'starting');assert.deepEqual(f.calls.at(-1),[2,'start']);
});
test('old details-reader backoff does not block a new independent status method, while current-protocol retry remains persisted',async()=>{
 const f=deferredFixture(),old={state:'error',error:'rate limit exceeded',retryAt:plan.startAt+3600000};const r=await advanceExperiment(plan,old,f.io,plan.startAt);assert.equal(r.state,'starting');assert.equal(r.statusProtocol,'count-v1');const reads=f.reads();await advanceExperiment(plan,r,f.io,plan.startAt+60000);assert.equal(f.reads(),reads);
});
test('an observation predating the daily switch never starts the new slot',async()=>{
 const f=deferredFixture();f.refresh(plan.startAt-1000);const r=await advanceExperiment(plan,{},f.io,plan.startAt);assert.equal(r.state,'checking');assert.equal(f.calls.length,0);
});

test('freshness separates a fresh campaign list from a real WB statistics block',()=>{
 const ctx={Date,Number,Boolean,esc:String};
 vm.createContext(ctx);
 vm.runInContext(fn('adsFreshnessHtml'),ctx);
 const now=Date.parse('2026-12-17T17:00:00Z');
 const html=ctx.adsFreshnessHtml({updatedAt:now,listAt:now,statsAt:now-7200000,
   listDelay:{retryAt:now+3600000},statsDelay:{source:'wb',message:'429',retryAt:now+4*3600000}},now);
 assert.doesNotMatch(html,/Список кампаний:.*Статистика:/);
 assert.equal(ctx.adsFreshnessHtml({updatedAt:now,listAt:now,statsAt:now},now),'');
 assert.equal(ctx.adsFreshnessHtml({updatedAt:now,campaigns:[]},now),'');
 assert.match(html,/Клики, заказы и расходы: WB ограничил запросы/);
 assert.doesNotMatch(html,/Список кампаний: WB ограничил/);
});

test('unconfirmed calendar day 12 returns to first slot until a WB confirmation, then rotates after 24 hours',async()=>{
 const {advanceConfirmed}=await import('../src/wb-ad-experiments.js');
 const f=ioFixture();let now=plan.startAt+11*DAY;
 f.setGate('Нужны свежие данные');
 let r=await advanceConfirmed(plan,{day:12,state:'blocked',campaignId:3},f.io,now);
 assert.equal(r.day,1);assert.equal(r.nextAt,0);assert.equal(r.state,'blocked');
 now+=2*DAY;f.setGate('');
 r=await advanceConfirmed(plan,r,f.io,now);
 assert.equal(r.day,1);assert.equal(r.nextAt,now+DAY);
 r=await advanceConfirmed(plan,r,f.io,now+DAY-1);
 assert.equal(r.nextAt,now+DAY);
 r=await advanceConfirmed(plan,r,f.io,now+DAY);
 assert.equal(r.day,2);assert.deepEqual(f.calls,[[1,'start'],[1,'pause'],[2,'start']]);
});
test('hourly campaign report under cap is valid at 43 min but cannot bypass budget or stale data',async()=>{
 const source=fs.readFileSync(new URL('../src/wb-ads.js',import.meta.url),'utf8');
 const row={id:1,status:11,nmIds:[777],todaySpend:5,statsUpdatedAt:Date.now()-43*60000};
 const snap={updatedAt:row.statsUpdatedAt,day:'today',campaigns:[row]};
 const ctx={storedSnapshot:async()=>snap,rules:async()=>new Map([[1,{enabled:true,dailyLimit:100}]]),inventoryFor:async()=>new Map([[1,{}]]),stockBlock:()=>'',localDate:()=> 'today'};
 vm.runInNewContext(source.slice(source.indexOf('async function experimentStartBlock('),source.indexOf('\nconst wbCampaignGroups=')),ctx);
 const gate=()=>ctx.experimentStartBlock('WB2',1,'777',true);
 assert.equal(await gate(),'');row.maxTodaySpend=100;assert.match(await gate(),/лимит уже/);
 row.maxTodaySpend=5;row.statsUpdatedAt=Date.now()-71*60000;assert.match(await gate(),/свежие/);
});

test('stable running test reads one cached status per tick, while real switches still require confirmation',async()=>{
 const f=ioFixture({1:9,2:11,3:11});let reads=0;
 const read=f.io.read;f.io.read=async ids=>{reads++;return read(ids)};
 let r=await advanceExperiment(plan,{},f.io,plan.startAt);
 assert.equal(r.state,'running');assert.equal(reads,1);assert.deepEqual(f.calls,[]);
 reads=0;r=await advanceExperiment(plan,r,f.io,plan.startAt+DAY);
 assert.equal(r.state,'running');assert.deepEqual(f.calls,[[1,'pause'],[2,'start']]);assert.equal(reads,3);
});
