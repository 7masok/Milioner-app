import test from 'node:test';
import assert from 'node:assert/strict';
import {bounds,discountBounds,discountProjection,priceReason,setMinimum,priceAds,absentFromManageableList} from '../src/wb-price-ads.js';
const range=bounds({enabled:true,min:250,max:332.5});
const p={remoteId:42,sku:'cat',currency:'RUB',finalPrice:332.5,price:350,clubFinalPrice:100};
test('seller price, inclusive boundaries, every size, no stale start',()=>{
 for(const price of [250,332.5])assert.equal(priceReason(range,{...p,finalPrice:price},Date.now()),'');
 for(const v of [null,{...p,finalPrice:249.99},{...p,finalPriceMax:332.51},{...p,currency:'KZT'}])assert.ok(priceReason(range,v,Date.now()));
 assert.ok(priceReason(range,p,1));
 for(const min of [null,0,-1,400,1.555])assert.throws(()=>bounds({enabled:true,min,max:350}));
});
test('never substitute a search bid or a different article',async()=>{
 await assert.rejects(setMinimum(async()=>({bids:[{nm_id:42,bids:[{type:'search',value:12}]},{nm_id:99,bids:[{type:'combined',value:17}]}]}),5,42));
});
test('create once, set combined CPM before start, pause outside and reuse',async()=>{
 const r={market:'WB2',nm:42,...range,note:'',running:false},calls=[];
 let product={...p};
 const db={query:async(sql,a)=>{
  if(sql.includes('FROM wb_price_snapshots'))return {rows:[{payload:{rows:[product]},fetched_at:Date.now()}]};
  if(sql.startsWith('SELECT *')||sql.includes('RETURNING nm'))return {rows:[{...r}]};
  if(sql.includes('SET cid='))r.cid=a[2];
  if(sql.includes('SET running='))r.running=sql.includes('SET running=true');
  return {rows:[]};
 }};
 const svc=priceAds({db,check:async()=>'',status:async()=>{},api:async(m,path,method,body)=>{
  assert.equal(m,'WB2');calls.push(path);
  if(path.endsWith('save-ad')){assert.deepEqual(body.nms,[42]);assert.equal(body.bid_type,'unified');assert.equal(body.payment_type,'cpm');return 7;}
  if(path.endsWith('/min'))return {bids:[{nm_id:42,bids:[{type:'combined',value:12200}]}]};
  if(method==='PATCH')assert.deepEqual(body.bids[0].nm_bids,[{nm_id:42,bid_kopecks:12200,placement:'combined'}]);
 }});
 const run=()=>svc.run('WB2');
 await Promise.all([run(),run()]);product.finalPrice=350;await run();product.finalPrice=300;await run();r.enabled=false;await run();
 assert.deepEqual(calls.map(x=>x.split('/').pop()),['save-ad','min','bids','start?id=7','pause?id=7','min','bids','start?id=7','pause?id=7']);
});
import {PGlite} from '@electric-sql/pglite';
test('persist rule, create outside range without spending, block missing stock and disable',async()=>{
 const db=new PGlite();
 try{
 await db.exec('create table wb_price_snapshots(market text,payload jsonb,fetched_at bigint);create table wb_ad_limits(market text,campaign_id bigint,manual_paused boolean)');
 await db.query('insert into wb_price_snapshots values ($1,$2,$3)',['WB2',JSON.stringify({rows:[p]}),Date.now()]);
 let eligible=false;
 const calls=[],svc=priceAds({db,api:async(m,path)=>{calls.push(path);return 8},check:async()=> 'Нет остатка'});
 let result;
 const save=body=>svc.handle({method:'PUT',params:{market:'WB2',nm:'42'},body},{json:x=>result=x});
 await save({enabled:true,min:100,max:300});
 assert.equal(result.note,'Цена вне диапазона');assert.equal(Number(result.id),8);
 await save({enabled:true,min:100,max:350});assert.equal(result.note,'Нет остатка');
 await save({enabled:false});assert.equal(result.enabled,false);
 assert.deepEqual(calls,['/adv/v2/seacat/save-ad']);
 assert.equal((await svc.records('WB')).length,0);
 }finally{await db.close()}
});
test('explicit CPM refusal disables retries and only an eligible campaign can be attached',async()=>{
 const db=new PGlite();
 try{
 await db.exec('create table wb_price_snapshots(market text,payload jsonb,fetched_at bigint);create table wb_ad_limits(market text,campaign_id bigint,manual_paused boolean)');
 await db.query('insert into wb_price_snapshots values ($1,$2,$3)',['WB2',JSON.stringify({rows:[p]}),Date.now()]);
 let eligible=false;
 const calls=[],svc=priceAds({db,api:async(m,path)=>{calls.push(path);throw Object.assign(Error('Invalid Params: creating CPM campaigns with unified bid is not available'),{status:400})},choices:async()=>eligible?[{id:42}]:[],check:async()=> 'Нет остатка'});
 let result;
 const save=(campaignId,retryVersion)=>svc.handle({method:'PUT',params:{market:'WB2',nm:'42'},body:{enabled:true,min:300,max:350,campaignId,retryVersion}},{json:x=>result=x});
 await save();assert.equal(result.enabled,false);assert.equal(result.blocked,true);
 assert.match(result.note,/Автоповтор отключён/);
 const version=result.retryVersion;
 await svc.run('WB2');await assert.rejects(save(),/отклонил/);
 assert.deepEqual(calls,['/adv/v2/seacat/save-ad']);
 calls.length=0;
 await save(undefined,version);
 assert.equal(result.blocked,true);
 await assert.rejects(save(undefined,version),/Обновите/);
 eligible=true;
 await assert.rejects(save(undefined,result.retryVersion),/Обновите/);
 await svc.run('WB2');await assert.rejects(save(3),/недоступна/);
 await save(42);assert.equal(Number(result.id),42);assert.equal(result.note,'Нет остатка');
 assert.deepEqual(calls,['/adv/v2/seacat/save-ad']);
 }finally{await db.close()}
});

test('manual CPM after legacy refusal: exact zone minima, manual funding only',async()=>{
 const db=new PGlite();
 try{
 await db.exec('create table wb_price_snapshots(market text,payload jsonb,fetched_at bigint);create table wb_ad_limits(market text,campaign_id bigint,manual_paused boolean)');
 await db.query('insert into wb_price_snapshots values ($1,$2,$3)',['WB2',JSON.stringify({rows:[p]}),Date.now()]);
 let result,renames=0,creates=0,paid=0,starts=0,total=0;
 const currency='KZT';
 const svc=priceAds({db,check:async()=>'',status:async()=>{},api:async(m,path,method,body)=>{
 if(path.endsWith('rename')){assert.equal(method,'POST');assert.deepEqual(body,{advertId:123,name:'cat'});renames++;return}
 if(path.endsWith('save-ad')){
  if(body.bid_type==='unified')throw Object.assign(Error('creating CPM campaigns with unified bid is not available'),{status:400});
  assert.deepEqual(body,{name:'cat',nms:[42],bid_type:'manual',payment_type:'cpm',placement_types:['search','recommendations']});creates++;return 123;
 }
 if(path.endsWith('/min'))return {bids:[{nm_id:42,bids:[{currency,type:'recommendation',value:11900},{currency,type:'search',value:15500}]}]};
 if(method==='PATCH'){assert.deepEqual(body.bids[0].nm_bids.map(b=>[b.placement,b.bid_kopecks]),[['search',15500],['recommendations',11900]]);return body}
 if(path.endsWith('/config'))return {currency,minTopUp:500000};
 if(path.endsWith('/budget'))return {adverts:[{advertId:123,currency,total}]};
 if(path.endsWith('/balance'))return {currency,balance:0,net:5000};
 if(path.endsWith('deposit?id=123')){paid++;assert.deepEqual(body,{type:1,sum:5000,return:true});return {currency,total:5000}}
 if(path.endsWith('start?id=123'))starts++;
 }});
 const save=body=>svc.handle({method:'PUT',params:{market:'WB2',nm:'42'},body},{json:x=>result=x});
 const rule={enabled:true,min:300,max:350};
 await save(rule);
 const create={...rule,manualCpm:true,version:result.version};
 await save(create);assert.match(result.note,/ручного пополнения/);assert.deepEqual([paid,starts],[0,0]);total=5000;await save(rule);assert.equal(result.running,true,result.note);assert.equal(result.manual,true);
 await assert.rejects(save({renameToSku:true,id:124,name:'cat'}),/артикул/);
 await assert.rejects(save({renameToSku:true,id:123,name:'other'}),/артикул/);
 await save({renameToSku:true,id:123,name:'cat'});assert.deepEqual(result,{ok:true,id:123,name:'cat'});assert.equal(renames,1);
 await assert.rejects(save(create),/Обновите/);
 await save({enabled:false});await save(rule);assert.deepEqual([creates,paid,starts],[1,0,2]);
 }finally{await db.close()}
});


test('existing WB ads require duplicate confirmation and stopped binding can switch to active manual CPM without a start',async()=>{
 const db=new PGlite();
 try{
  await db.exec('create table wb_price_snapshots(market text,payload jsonb,fetched_at bigint)');
  await db.query('insert into wb_price_snapshots values ($1,$2,$3)',['WB2',JSON.stringify({rows:[p]}),Date.now()]);
  const other={id:7,active:true,manual:true},old={id:8,manual:true};
  const calls=[];
  const svc=priceAds({db,choices:async()=>[other,old],api:async(m,path)=>calls.push(path),check:async()=> 'Нет остатка'});
  let result;
  const save=body=>svc.handle({method:'PUT',params:{market:'WB2',nm:'42'},body:{enabled:true,min:300,max:350,...body}},{json:x=>result=x});
  await assert.rejects(save({manualCpm:true,version:null}),/уже есть/);
  await assert.rejects(save({confirmDuplicate:'7'}),/уже есть/);
  await save({campaignId:8});
  assert.ok(result.canReplace);
  const change={campaignId:7,replaceId:8,version:result.version};
  await assert.rejects(save({...change,version:'old'}),/статус/);
  other.blocked=true;
  await assert.rejects(save(change),/недоступна/);
  other.blocked=false;old.active=true;
  await assert.rejects(save(change),/статус/);
  old.active=false;
  await save(change);
  assert.equal(Number(result.id),7);
  assert.ok(result.manual&&result.running);
  assert.equal(result.note,'Запущена');
  assert.deepEqual(calls,[]);
 }finally{await db.close()}
});

test('an absent binding is replaceable only on a recent complete manageable list',()=>{
 const now=Date.now(),fresh={listAt:now-60000,campaigns:[{id:7,status:9}]};
 assert.equal(absentFromManageableList(fresh,8,now),true);
 for(const invalid of [null,{...fresh,listAt:now-71*60000},{...fresh,listAt:now+1},{...fresh,campaigns:null},{...fresh,listDelay:{message:'Ошибка WB'}},{...fresh,campaigns:[{id:8,status:9}]}])
   assert.equal(absentFromManageableList(invalid,8,now),false);
 assert.equal(absentFromManageableList(fresh,7,now),false);
});

test('explicit replacement of retired binding pauses only the selected active campaign outside percent range',async()=>{
 const db=new PGlite();
 try{
  await db.exec('create table wb_price_snapshots(market text,payload jsonb,fetched_at bigint)');
  const item={...p,price:900,priceMax:900,finalPrice:756,discount:16};
  await db.query('insert into wb_price_snapshots values ($1,$2,$3)',['WB2',JSON.stringify({rows:[item]}),Date.now()]);
  let snapshot={listAt:Date.now()-71*60000,campaigns:[{id:7,status:9}]};
  const calls=[],statuses=[];
  const svc=priceAds({db,choices:async()=>[{id:7,active:true,manual:true}],
    absentBinding:async(m,id)=>{assert.equal(m,'WB2');return absentFromManageableList(snapshot,id)},
    states:async()=>new Map(snapshot.campaigns.map(c=>[c.id,c.status])),
    api:async(m,path)=>{assert.equal(m,'WB2');calls.push(path)},
    status:async(m,id,status)=>statuses.push([m,id,status]),
    check:async()=>assert.fail('never start a campaign outside the range')});
  await svc.records('WB2');
  await db.exec("insert into wb_price_ads(market,nm,lo,hi,enabled,cid,running,note) values ('WB2',42,81000,90000,true,8,false,'Цена вне диапазона')");
  let result;
  const read=()=>svc.handle({method:'GET',params:{market:'WB2',nm:'42'}},{json:x=>result=x});
  const save=body=>svc.handle({method:'PUT',params:{market:'WB2',nm:'42'},body},{json:x=>result=x});
  await read();assert.equal(result.canReplace,false);
  const change={enabled:true,discountMin:0,discountMax:10,campaignId:7,replaceId:8,version:result.version};
  await assert.rejects(save(change),/статус/);
  snapshot.listAt=Date.now();snapshot.campaigns.push({id:8,status:9});
  await read();assert.equal(result.canReplace,false);await assert.rejects(save(change),/статус/);
  snapshot.campaigns.pop();
  await read();assert.equal(result.canReplace,true);assert.equal(Number(result.id),8);
  assert.deepEqual(calls,[]);
  await assert.rejects(save({...change,version:'stale'}),/статус/);
  await save(change);
  assert.equal(Number(result.id),7);assert.equal(result.running,false);
  assert.equal(result.legacyRange,false);assert.equal(result.discountMax,10);
  assert.equal(result.note,'Цена вне диапазона');
  assert.deepEqual(calls,['/adv/v0/pause?id=7']);assert.deepEqual(statuses,[['WB2',7,11]]);
 }finally{await db.close()}
});

test('campaign list price indicator uses current seller price, cabinet and confirmed rule state without external or business writes',async()=>{
 const db=new PGlite();
 try{
  await db.exec('create table wb_price_snapshots(market text,payload jsonb,fetched_at bigint)');
  const service=priceAds({db,api:async()=>assert.fail('no WB request'),check:async()=>assert.fail('no start checks'),status:async()=>assert.fail('no campaign state change')});
  await service.records('WB2');
  await db.query('insert into wb_price_snapshots values ($1,$2,$3),($4,$5,$6)',['WB2',JSON.stringify({rows:[{...p,finalPrice:330}]}),Date.now(),'WB',JSON.stringify({rows:[{...p,finalPrice:280}]}),Date.now()]);
  await db.exec("insert into wb_price_ads(market,nm,lo,hi,enabled,cid,running,note) values ('WB2',42,25000,30000,true,8,false,'Цена вне диапазона'),('WB',42,25000,30000,true,8,true,'Запущена'),('WB2',43,25000,30000,false,9,false,'Цена вне диапазона')");
  const before=(await service.records('WB2'));
  const result=await service.displayStatuses('WB2');
  assert.deepEqual(result.get(8),{enabled:true,reason:'Цена вне диапазона',running:false,note:'Цена вне диапазона'});
  assert.equal(result.has(9),false);
  assert.equal((await service.displayStatuses('WB')).get(8).reason,'');
  await db.query('update wb_price_snapshots set fetched_at=$1 where market=$2',[Date.now()-71*60000,'WB2']);
  assert.equal((await service.displayStatuses('WB2')).get(8).reason,'Нет свежей цены WB');
  await db.query('update wb_price_snapshots set fetched_at=$1,payload=$2 where market=$3',[Date.now(),JSON.stringify({rows:[{...p,finalPrice:300}]}),'WB2']);
  assert.equal((await service.displayStatuses('WB2')).get(8).reason,'');
  assert.deepEqual(await service.records('WB2'),before);
 }finally{await db.close()}
});

test('external launch in WB outside range pauses despite false running flag, respects retry and never starts active campaign twice',async()=>{
 const db=new PGlite();
 try {
  await db.exec('create table wb_price_snapshots(market text,payload jsonb,fetched_at bigint)');
  const outside={...p,finalPrice:350},inside={...p,finalPrice:290};
  await db.query('insert into wb_price_snapshots values ($1,$2,$3)',['WB2',JSON.stringify({rows:[outside]}),Date.now()]);
  const actual=new Map([[8,9],[9,9]]),calls=[];let fail=true;const retryAt=Date.now()+60000;
  const service=priceAds({db,states:async market=>market==='WB2'?actual:new Map(),check:async()=>assert.fail('must not start'),status:async(m,id,status)=>{assert.equal(m,'WB2');actual.set(id,status)},api:async(m,path)=>{
   assert.equal(m,'WB2');calls.push(path);assert.equal(path,'/adv/v0/pause?id=8');
   if(fail)throw Object.assign(Error('WB API cooldown'),{status:429,retryAt});
  }});
  await service.records('WB2');
  await db.exec("insert into wb_price_ads(market,nm,lo,hi,enabled,cid,running,note) values ('WB2',42,25000,30000,true,8,false,'Цена вне диапазона'),('WB2',43,25000,30000,false,9,false,'Выключено')");
  await service.run('WB2');assert.deepEqual(calls,['/adv/v0/pause?id=8']);
  let row=(await service.records('WB2')).find(r=>Number(r.cid)===8);assert.match(row.note,/Пауза не подтверждена/);assert.equal(row.running,false);assert.equal(actual.get(8),9);assert.equal((await service.displayStatuses('WB2')).get(8).retryAt,retryAt);
  await service.run('WB2');assert.equal(calls.length,1,'respect WB cooldown even if local flag is false');
  await db.query('update wb_price_ads set retry=0 where market=$1 and cid=$2',['WB2',8]);fail=false;await service.run('WB2');assert.equal(calls.length,2);assert.equal(actual.get(8),11);assert.equal(actual.get(9),9,'disabled rule must not control manual WB launch');
  await service.run('WB2');assert.equal(calls.length,2,'confirmed pause is not sent again');
  await db.query('update wb_price_snapshots set payload=$1,fetched_at=$2 where market=$3',[JSON.stringify({rows:[inside]}),Date.now(),'WB2']);actual.set(8,9);
  await service.run('WB2');assert.equal(calls.length,2,'already active inside range: no start, bids or funding');
  row=(await service.records('WB2')).find(r=>Number(r.cid)===8);assert.equal(row.running,true);
 }finally{await db.close()}
});


test('price returns inside range after Warehouse manual stop: no restart or bid change until explicit release',async()=>{
 const db=new PGlite();
 try {
  await db.exec('create table wb_price_snapshots(market text,payload jsonb,fetched_at bigint)');
  await db.query('insert into wb_price_snapshots values ($1,$2,$3)',['WB2',JSON.stringify({rows:[{...p,finalPrice:350}]}),Date.now()]);
  let manual=true;const actual=new Map([[8,11]]),calls=[];
  const svc=priceAds({db,states:async()=>actual,check:async()=>manual?'Ручная пауза':'',status:async(m,id,status)=>actual.set(id,status),api:async(m,path,method,body)=>{calls.push(path);if(path.endsWith('/min'))return {bids:[{nm_id:42,bids:[{type:'combined',value:12000}]}]};}});
  await svc.records('WB2');await db.exec("insert into wb_price_ads(market,nm,lo,hi,enabled,cid,running,note) values ('WB2',42,25000,30000,true,8,false,'Пауза')");
  await svc.run('WB2');
  await db.query('update wb_price_snapshots set payload=$1,fetched_at=$2 where market=$3',[JSON.stringify({rows:[{...p,finalPrice:280}]}),Date.now(),'WB2']);
  await svc.run('WB2');await svc.run('WB2');assert.deepEqual(calls,[]);assert.equal(actual.get(8),11);
  manual=false;await svc.run('WB2');assert.equal(actual.get(8),9);assert.equal(calls.filter(v=>v.includes('/start?')).length,1);
 }finally{await db.close()}
});


test('discount bounds allow zero, decimal percent, and preserve legacy all-size ranges until saved',()=>{
 const item={price:500,priceMax:500,discount:15,currency:'RUB',finalPrice:425};
 assert.deepEqual(discountBounds({enabled:true,discountMin:0,discountMax:15},item),{lo:42500,hi:50000,discountLo:0,discountHi:1500});
 assert.deepEqual(discountProjection({lo:42500,hi:50000},item),{discountMin:0,discountMax:15,legacyRange:true});
 assert.deepEqual(discountProjection({lo:42500,hi:50000,discount_lo:0,discount_hi:1500},{...item,price:700}),{discountMin:0,discountMax:15,legacyRange:false});
 assert.deepEqual(discountProjection({lo:42500,hi:50000},{...item,priceMax:800}),{discountMin:null,discountMax:null,legacyRange:true});
 assert.deepEqual(discountBounds({enabled:true,discountMin:0,discountMax:15.25},item),{lo:42375,hi:50000,discountLo:0,discountHi:1525});
 for(const [discountMin,discountMax] of [[null,15],['0',15],[-1,15],[16,15],[0,100],[0,15.001]])assert.throws(()=>discountBounds({enabled:true,discountMin,discountMax},item));
 assert.throws(()=>discountBounds({enabled:true,discountMin:0,discountMax:15},{...item,price:0}));
 const rule={enabled:true,lo:42500,hi:50000,discount_lo:0,discount_hi:1500};
 for(const discount of [0,15])assert.equal(priceReason(rule,{...item,discount,price:700,finalPrice:700*(1-discount/100)},Date.now()),'');
 assert.equal(priceReason(rule,{...item,discount:16},Date.now()),'Цена вне диапазона');
 assert.equal(priceReason(rule,{...item,discount:null},Date.now()),'Нет свежей цены WB');
 assert.equal(priceReason(rule,item,1),'Нет свежей цены WB');
});

test('percent configuration persists zero and controls existing campaign on confirmed seller discount without extra requests',async()=>{
 const db=new PGlite();
 try{
  await db.exec('create table wb_price_snapshots(market text,payload jsonb,fetched_at bigint)');
  const item={remoteId:42,sku:'sample',currency:'RUB',price:500,priceMax:500,finalPrice:425,discount:15};
  const snapshot=async(row)=>db.query('insert into wb_price_snapshots values ($1,$2,$3)',['WB2',JSON.stringify({rows:[row]}),Date.now()]);
  await snapshot(item);
  const calls=[], actual=new Map([[8,9]]);
  const svc=priceAds({db,states:async()=>actual,check:async()=>assert.fail('must not start an active campaign'),status:async(m,id,status)=>actual.set(id,status),api:async(m,path)=>calls.push(path)});
  await svc.records('WB2');
  await db.exec("insert into wb_price_ads(market,nm,lo,hi,enabled,cid,running,note) values ('WB2',42,42500,50000,true,8,true,'Запущена')");
  let result;
  const request=(method,body)=>svc.handle({method,params:{market:'WB2',nm:'42'},body},{json:x=>result=x});
  await request('GET');assert.equal(result.legacyRange,true);assert.equal(result.discountMin,0);assert.equal(result.discountMax,15);
  assert.equal((await svc.records('WB2'))[0].discount_lo,null);assert.deepEqual(calls,[]);
  await request('PUT',{enabled:true,discountMin:0,discountMax:15});assert.equal(result.legacyRange,false);assert.equal(result.discountMin,0);assert.equal(result.discountMax,15);
  assert.equal(Number((await svc.records('WB2'))[0].discount_lo),0);assert.deepEqual(calls,[]);
  const update=async(row)=>db.query('update wb_price_snapshots set fetched_at=$1,payload=$2 where market=$3',[Date.now(),JSON.stringify({rows:[row]}),'WB2']);
  await update({...item,price:700,priceMax:700,finalPrice:595});
  assert.equal((await svc.displayStatuses('WB2')).get(8).reason,'');await svc.run('WB2');assert.deepEqual(calls,[]);
  await update({...item,discount:16,price:700,priceMax:700,finalPrice:588});
  assert.equal((await svc.displayStatuses('WB2')).get(8).reason,'Цена вне диапазона');await svc.run('WB2');assert.deepEqual(calls,['/adv/v0/pause?id=8']);
  await request('PUT',{enabled:false});assert.equal(result.enabled,false);assert.equal(result.discountMin,0);assert.equal(result.discountMax,15);
 }finally{await db.close()}
});
