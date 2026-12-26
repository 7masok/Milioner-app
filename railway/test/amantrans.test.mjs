import test from 'node:test';
import assert from 'node:assert/strict';
import {amanIdentity,amanOrder,amanEdit,createAmanService,amanRouter} from '../src/amantrans.js';
const token=(id=7,role='RoleClient')=>'header.'+Buffer.from(JSON.stringify({id,role,exp:4000000000})).toString('base64url')+'.fixture';
const raw=(id,name='Кошелёк')=>({id,name,track_code:'SAME-TRACK',amount:1,price:3,weight:0.13,tariff_price:3.2,box_price:0.026,delivery_price:0.416,usd:455.1,created_at:'2026-10-17T08:00:00Z',status:{name:'SUB_FILIAL',name_ru:'В филиале'},customer:{id:7,phone:'not-returned'}});
function fixture(readDeclarations){
 let stored=null,at=1000000,source=[raw(11),raw(12,'Ошибочная запись')],mode='',calls=[],nextId=15;
 const service=createAmanService({readDeclarations,now:()=>at,read:async()=>structuredClone(stored),write:async data=>{stored=structuredClone(data)},fetchImpl:async(url,options)=>{
  const u=new URL(url),body=options.body?JSON.parse(options.body):null;calls.push({url:u,options,body});
  assert.equal(u.origin,'https://api.amantrans.com.kz');assert.equal(options.redirect,'error');assert.ok(options.signal);
  if(u.pathname==='/auth/sign-in-client')return new Response(JSON.stringify({token:token()}));
  if(mode==='unauthorized')return new Response('private credentials must not be reflected',{status:401});
  if(u.pathname==='/amantrans/orders'){
   if(mode==='offline')throw Error('offline');
   if(mode==='foreign')return Response.json({content:[{...raw(99),customer:{id:8}}],totalPages:1});
   if(mode==='partial'&&u.searchParams.get('page')==='1')throw Error('offline');
   const search=u.searchParams.get('forSearch')||'',matches=source.filter(x=>!search||x.track_code.includes(search)||x.name.includes(search));
   if(search&&mode==='foreign-fuzzy')matches.unshift({...raw(99,search),track_code:'OTHER-TRACK',customer:{id:8}});
   if(search&&mode==='foreign-exact')matches.unshift({...raw(99),track_code:search,customer:{id:8}});
   if(mode==='paged'&&search){const page=Number(u.searchParams.get('page'));return Response.json({content:matches.slice(page,page+1),totalPages:matches.length});}
   return Response.json({content:matches,totalPages:mode==='partial'?2:1});
  }
  if(u.pathname==='/amantrans/orders/create'){
   if(mode==='write-timeout')throw Error('lost response');const id=nextId++;source.push({...raw(id),...body});if(mode==='create-applied-timeout')throw Error('response lost after create');return Response.json(mode==='no-id'?{ok:true}:{id});
  }
  if(u.pathname==='/amantrans/orders/update'){const row=source.find(x=>x.id===body.id);assert.ok(row);if(mode==='edit-timeout')throw Error('response lost');Object.assign(row,body);if(mode==='edit-applied-timeout')throw Error('response lost after update');return Response.json(row);}
  if(u.pathname==='/amantrans/order_turkey/get-status-info')return Response.json([{update_date:'2026-10-28T19:01:00Z',status_to:{name_ru:'В филиале'},moderator_phone:'not-returned'}]);
  assert.fail(u.pathname);
 }});
 return {service,calls,connect:()=>service.connect({phone:'+77000000001',password:'fixture-only'}),get stored(){return stored},get source(){return source},set mode(value){mode=value},advance:ms=>at+=ms};
}
const fields={name:'Исправленное название',track:'SAME-TRACK',priceUsd:3,amount:2};
test('background sync recovers a pending create with a placeholder declaration already in transit',async()=>{
 const track='RECOVERY-TRACK';
 const purchase={id:'p1',shipmentId:'shipment',productId:'sku',status:'to_forwarder',amantransTrack:track,amantransPendingTrack:track,qty:20,buyTotal:1289};
 const f=fixture(async()=>({purchases:[purchase],products:[{id:'sku',name:'Клевер голубой'}]}));
 await f.connect();
 f.mode='write-timeout';
 const body={purchaseKey:'shipment',fields:{name:'Клевер голубой',track,priceUsd:1289,amount:20,shippingMethod:'Avto'}};
 await assert.rejects(f.service.registerPurchase(body));
 f.mode='';
 const order={...raw(55,'Заполните название и цену'),track_code:track,status:{name:'ON_ROAD_CHINA'},price:3};
 f.source.push(order,{...order,id:56});
 f.advance(300001);await f.service.syncIfDue();
 assert.equal((await f.service.get()).purchaseLinks.shipment,undefined,'duplicate track cannot be recovered');
 f.source.pop();
 f.advance(300001);await f.service.syncIfDue();
 const snapshot=await f.service.get();
 assert.deepEqual(snapshot.purchaseLinks.shipment,{id:'55',track});
 assert.equal(order.name,'Клевер голубой');
 assert.equal(order.price,1289);
 assert.equal(order.amount,20);
 assert.equal((await f.service.registerPurchase(body)).createdOrderId,'55');
 assert.equal(f.calls.filter(call=>call.url.pathname.endsWith('/create')).length,1);
 assert.equal(f.calls.filter(call=>call.url.pathname.endsWith('/update')).length,1);
});
test('background declaration sync updates the unique carrier shipment before and during transit',async()=>{
 const purchase={id:'p1',shipmentId:'405',productId:'sku',status:'to_forwarder',workflowStageId:'departed',amantransTrack:'SAME-TRACK',qty:540,buyTotal:77004};
 const product={id:'sku',name:'Балерина аттитюд'};
 const f=fixture(async()=>({purchases:[purchase],products:[product]}));
 f.source.pop();
 Object.assign(f.source[0],{name:'Подставка под горячее',amount:100,price:64307,status:{name:'NEW',name_ru:'Новый'}});
 await f.connect();
 f.advance(300001);
 await f.service.syncIfDue();
 const edits=()=>f.calls.filter(call=>call.options.method==='PUT');
 assert.deepEqual(edits().map(call=>call.body),[{id:11,name:product.name,track_code:'SAME-TRACK',price:77004,amount:540}]);
 assert.equal((await f.service.get()).orders[0].amount,540);
 assert.equal(f.calls.filter(call=>call.url.pathname.endsWith('/create')).length,0);
 f.advance(300001);await f.service.syncIfDue();assert.equal(edits().length,1);
 purchase.buyTotal=78000;
 purchase.status='to_me';
 f.source[0].status={name:'ON_ROAD',name_ru:'В пути'};
 f.advance(300001);await f.service.syncIfDue();
 assert.equal(edits().length,2);
 assert.deepEqual(edits()[1].body,{id:11,name:product.name,track_code:'SAME-TRACK',price:78000,amount:540});
 assert.equal((await f.service.get()).orders[0].status,'ON_ROAD');
});
test('declaration sync skips ambiguous tracks and verifies a lost write response without repeating it',async()=>{
 const purchase={id:'p1',productId:'sku',status:'to_forwarder',amantransTrack:'SAME-TRACK',qty:2,buyTotal:350};
 const rows=[purchase,{...purchase,id:'p2'}];
 const f=fixture(async()=>({purchases:rows,products:[{id:'sku',name:'Товар Склада'}]}));
 const edits=()=>f.calls.filter(call=>call.options.method==='PUT');
 for(const row of f.source)row.status={name:'NEW'};
 await f.connect();
 f.advance(300001);await f.service.syncIfDue();assert.equal(edits().length,0,'two carrier records');
 f.source.pop();
 f.advance(300001);await f.service.syncIfDue();assert.equal(edits().length,0,'two warehouse purchases');
 rows.pop();
 purchase.status='received';
 f.advance(300001);await f.service.syncIfDue();assert.equal(edits().length,0,'received purchase');
 purchase.status='to_forwarder';
 f.mode='edit-applied-timeout';
 f.advance(300001);await f.service.syncIfDue();assert.equal(edits().length,1);assert.ok(f.stored.declarationUpdates['11']);
 f.mode='';
 f.advance(300001);await f.service.syncIfDue();assert.equal(edits().length,1);assert.equal(f.stored.declarationUpdates['11'],undefined);
});
test('only client identities and exact safe IDs can be used for carrier operations',()=>{
 assert.equal(amanIdentity(token()).accountId,'7');assert.throws(()=>amanIdentity(token(7,'RoleAdmin')));assert.throws(()=>amanIdentity('invalid'));
 assert.throws(()=>amanOrder(raw('9007199254740993')));assert.throws(()=>amanIdentity(token('9007199254740993')));
});
test('full carrier costs are separate from product price and unknown values stay unknown',()=>{
 const row=amanOrder(raw(11));assert.equal(row.priceUsd,3);assert.equal(row.weight,0.13);assert.ok(Math.abs(row.totalKzt-201.1542)<0.000001);assert.equal(row.deliveryUsd,0.416);
 const unknown=amanOrder({...raw(11),weight:null,usd:null});assert.equal(unknown.weight,null);assert.equal(unknown.totalKzt,null);assert.equal(row.customer,undefined);
});
test('client edits never accept weight, tariffs, statuses, account IDs or arbitrary fields',()=>{
 assert.equal(amanEdit(fields).amount,2);
 for(const patch of [{weight:1},{tariff_price:5},{status:'ISSUE'},{customer_id:8},{id:12}])assert.throws(()=>amanEdit({...fields,...patch}));
 for(const amount of [0,-1,1.5,NaN])assert.throws(()=>amanEdit({...fields,amount}));
 assert.throws(()=>amanEdit({...fields,priceUsd:''}));assert.throws(()=>amanEdit({...fields,track:'<img>'}));
});
test('account connection returns full duplicate-track records without exposing access secrets',async()=>{
 const f=fixture(),view=await f.connect();assert.equal(view.orders.length,2);assert.notEqual(view.orders[0].id,view.orders[1].id);assert.equal(view.orders[0].track,view.orders[1].track);
 assert.equal(view.connected,true);assert.equal(view.deleteSupported,false);assert.equal(view.phoneHint,'•••0001');
 const serialized=JSON.stringify(view);assert.doesNotMatch(serialized,/fixture-only|header\.|not-returned|77000000001/);
 assert.equal(f.calls[0].body.clientType,'client');assert.equal(f.calls[0].body.phone,'77000000001');
 const count=f.calls.length;await f.service.get();await f.service.syncIfDue();assert.equal(f.calls.length,count,'cache views never request the carrier');
});
test('the five-minute worker reuses credentials and preserves the last full snapshot on failure',async()=>{
 const f=fixture();await f.connect();f.advance(300001);f.mode='partial';await assert.rejects(f.service.syncIfDue());assert.equal(f.stored.orders.length,2);assert.ok(f.stored.lastError);
 const count=f.calls.length;await f.service.syncIfDue();assert.equal(f.calls.length,count,'failed sources respect the saved cooldown');
});
test('upstream expired login cannot return a warehouse 401 or reflect carrier error bodies',async()=>{
 const f=fixture();await f.connect();f.mode='unauthorized';await assert.rejects(f.service.sync(),error=>error.status===409&&!error.message.includes('private credentials'));
});
test('a foreign account or failed new connection never replaces a working account',async()=>{
 const f=fixture();await f.connect();const original=structuredClone(f.stored);f.mode='foreign';await assert.rejects(f.connect());assert.deepEqual(f.stored,original);
});
test('an unrelated foreign search result does not block the exact match, but a foreign exact track prevents any write',async()=>{
 const f=fixture(),track='EXACT-CARRIER-TRACK';
 f.source.pop();
 f.source[0].track_code=track;
 await f.connect();
 f.mode='foreign-fuzzy';
 const body={purchaseKey:'purchase-exact',fields:{...fields,track,shippingMethod:'Avto'}};
 assert.equal((await f.service.registerPurchase(body)).createdOrderId,'11');
 f.mode='foreign-exact';
 await assert.rejects(f.service.registerPurchase({...body,purchaseKey:'other-purchase'}),error=>error.status===409&&error.carrierAccountConflict);
 assert.equal(f.calls.filter(call=>call.url.pathname.endsWith('/create')||call.url.pathname.endsWith('/update')).length,0);
});
test('hiding an erroneous duplicate is reversible and makes no carrier write',async()=>{
 const f=fixture();await f.connect();const count=f.calls.length;let view=await f.service.hide('12',true);assert.equal(view.orders.find(x=>x.id==='12').hidden,true);assert.equal(view.orders.find(x=>x.id==='11').hidden,false);
 view=await f.service.hide('12',false);assert.equal(view.orders.find(x=>x.id==='12').hidden,false);assert.equal(f.calls.length,count);
 await assert.rejects(f.service.hide('999',true));
});
test('editing chooses an exact provider ID among duplicate tracks and rejects stale drafts',async()=>{
 const f=fixture(),view=await f.connect();const body={fields,operationId:'update-fixture-001',fingerprint:view.orders[1].fingerprint};
 await f.service.send('12',body);assert.equal(f.source[1].name,fields.name);assert.equal(f.source[0].name,'Кошелёк');
 const updates=()=>f.calls.filter(x=>x.options.method==='PUT').length;assert.equal(updates(),1);await f.service.send('12',body);assert.equal(updates(),1);
 await f.service.sync();await assert.rejects(f.service.send('12',{...body,operationId:'update-fixture-002'}),error=>error.status===409);assert.equal(updates(),1);
});
test('creation is tied to the connected account and an uncertain response is never resent',async()=>{
 const f=fixture();await f.connect();const body={fields:{...fields,shippingMethod:'Avto'},operationId:'create-fixture-001'};f.mode='write-timeout';
 await assert.rejects(f.service.send(null,body));await assert.rejects(f.service.send(null,body));
 const posts=f.calls.filter(x=>x.url.pathname==='/amantrans/orders/create');assert.equal(posts.length,1);assert.equal(posts[0].body.customer_id,7);assert.equal(posts[0].body.shipping_method,'Avto');
 assert.equal(f.stored.operations[body.operationId].state,'pending');
});
test('accepted creates are remembered across a new service instance and refreshed separately',async()=>{
 const f=fixture();await f.connect();const body={fields:{...fields,shippingMethod:'Avto'},operationId:'create-fixture-001'},result=await f.service.send(null,body);assert.equal(result.sent,true);assert.equal(result.refreshNeeded,true);
 const next=createAmanService({read:async()=>structuredClone(f.stored),write:async()=>assert.fail('receipt should be read only'),fetchImpl:async()=>assert.fail('no repeated create')});
 assert.equal((await next.send(null,body)).sent,true);await f.service.sync();assert.equal((await f.service.get()).orders.length,3);
});
test('history is queried by exact order ID and never returns moderator personal data',async()=>{
 const f=fixture();await f.connect();const out=await f.service.history('11');assert.equal(out.history[0].status,'В филиале');assert.doesNotMatch(JSON.stringify(out),/moderator|not-returned/);
 const request=f.calls.at(-1);assert.equal(request.url.searchParams.get('id'),'11');assert.equal(request.url.searchParams.get('country'),'China');await assert.rejects(f.service.history('999'));
});
test('disconnect removes stored access but retains the last read-only carrier snapshot',async()=>{
 const f=fixture();await f.connect();const view=await f.service.disconnect();assert.equal(view.connected,false);assert.equal(view.orders.length,2);assert.equal(f.stored.password,undefined);assert.equal(f.stored.token,undefined);await assert.rejects(f.service.send(null,{fields:{...fields,shippingMethod:'Avto'},operationId:'create-fixture-001'}));
});
test('all carrier routes keep owner-session and trusted-origin middleware; no remote delete exists',()=>{
 assert.equal(amanRouter.stack[0].name,'requireConfiguredSession');assert.equal(amanRouter.stack[1].name,'requireTrustedOrigin');
 const routes=amanRouter.stack.filter(x=>x.route).map(x=>x.route);assert.ok(routes.length>=8);assert.ok(routes.every(x=>!x.methods.delete));
 for(const r of routes.filter(x=>!x.methods.get))assert.equal(r.stack[0].handle.name,'requireWritesEnabled');
});

test('paying registers a purchase with the same numeric total and a durable shipment identity',async()=>{
 const f=fixture();await f.connect();const body={purchaseKey:'po-paid-fixture',fields:{name:'Первый товар',track:'NEW-TRACK',priceUsd:7480,amount:140,shippingMethod:'Avto'}};
 const first=await f.service.registerPurchase(body);assert.equal(first.createdOrderId,'15');assert.equal(first.sent,true);
 const sent=f.calls.filter(x=>x.url.pathname==='/amantrans/orders/create');assert.equal(sent.length,1);assert.equal(sent[0].body.price,7480);assert.equal(sent[0].body.amount,140);assert.equal(sent[0].body.name,'Первый товар');assert.equal(sent[0].body.customer_id,7);
 await f.service.registerPurchase(body);assert.equal(f.calls.filter(x=>x.url.pathname==='/amantrans/orders/create').length,1);
 const saved=structuredClone(f.stored),restarted=createAmanService({read:async()=>structuredClone(saved),write:async()=>{},fetchImpl:async()=>assert.fail('a linked receipt must survive restart')});
 assert.equal((await restarted.registerPurchase(body)).createdOrderId,'15');
 await f.service.registerPurchase({...body,fields:{...body.fields,amount:141}});assert.equal(f.source.find(x=>x.id===15).amount,140,'later track sync never overwrites provider quantity');
 assert.equal(f.calls.filter(x=>x.url.pathname==='/amantrans/orders/create').length,1);
 assert.doesNotMatch(JSON.stringify(await f.service.get()),/purchaseKey|NEW-TRACK.*beforeIds|fixture-only/);
});
test('paying searches every page and links the sole exact free track without changing the carrier record',async()=>{
 const f=fixture(),track='EXISTING-TRACK';
 f.source.push({...raw(21),track_code:'PREFIX-'+track},{...raw(22),track_code:track});
 await f.connect();f.mode='paged';
 const body={purchaseKey:'paid-existing',fields:{name:'Складское название',track,priceUsd:10000,amount:2,shippingMethod:'Avto'}};
 const result=await f.service.registerPurchase(body);
 assert.equal(result.createdOrderId,'22');assert.equal(result.purchaseLinks[body.purchaseKey].track,track);
 assert.equal(f.source.find(row=>row.id===22).name,'Кошелёк');assert.equal(f.source.find(row=>row.id===22).amount,1);
 await assert.rejects(f.service.registerPurchase({...body,purchaseKey:'other-purchase'}),/уже связано с другой закупкой/);
 assert.equal(f.calls.filter(x=>x.options.method==='PUT'||x.url.pathname.endsWith('/create')).length,0);
});

test('ambiguous tracking and incomplete lookups never create a carrier record',async()=>{
 const f=fixture();await f.connect();
 const body={purchaseKey:'paid-ambiguous',fields:{name:'Первый товар',track:'SAME-TRACK',priceUsd:10000,amount:2,shippingMethod:'Avto'}};
 await assert.rejects(f.service.registerPurchase(body),/несколько отправлений/);
 f.mode='partial';await assert.rejects(f.service.registerPurchase(body));
 assert.equal(f.calls.filter(x=>x.url.pathname.endsWith('/create')).length,0);
 f.mode='write-timeout';const next={...body,fields:{...body.fields,track:'NEW-TRACK'}};
 await assert.rejects(f.service.registerPurchase(next));
 await assert.rejects(f.service.registerPurchase(next),/повторно не отправляется/);
 assert.equal(f.calls.filter(x=>x.url.pathname.endsWith('/create')).length,1);
});

test('a real track that already exists replaces the temporary purchase link without a carrier write',async()=>{
 const f=fixture(),track='EXISTING-REAL';
 f.source.push({...raw(22,'Поставка перевозчика'),track_code:track});
 await f.connect();
 const body={purchaseKey:'paid-temp-existing',fields:{name:'Первый товар',track:'TMP-WAREHOUSE',priceUsd:7480,amount:140,shippingMethod:'Avto'}};
 await f.service.registerPurchase(body);
 const edit={...body,orderId:'15',accountId:'7',previousTrack:'TMP-WAREHOUSE',editOperationId:'existing-track-fixture-0001',fields:{...body.fields,track}};
 const result=await f.service.registerPurchase(edit);
 assert.deepEqual(result.purchaseLinks[body.purchaseKey],{id:'22',track,replacesId:'15'});
 assert.equal((await f.service.registerPurchase(edit)).createdOrderId,'22');
 assert.equal(f.source.find(row=>row.id===15).track_code,'TMP-WAREHOUSE');
 assert.equal(f.calls.filter(x=>x.url.pathname.endsWith('/create')).length,1);
 assert.equal(f.calls.filter(x=>x.options.method==='PUT').length,0);
});

test('old auto-created duplicates are repaired only when the receipt identifies a unique pre-existing record',async()=>{
 const f=fixture(),track='OLD-DUPLICATE',rawTrack={track_code:track};
 f.source.push({...raw(21,'Исходное отправление'),...rawTrack},{...raw(22,'Дубль'),...rawTrack});
 await f.connect();
 const receipt={purchaseKey:'legacy',orderId:'22',state:'done',beforeIds:['21'],fields:rawTrack};
 f.stored.operations={old:receipt};
 f.source.push({...raw(23),...rawTrack});
 assert.equal((await f.service.sync()).purchaseLinks.legacy.id,'22','ambiguous carrier records are left alone');
 f.source.pop();
 assert.deepEqual((await f.service.sync()).purchaseLinks.legacy,{id:'21',track,replacesId:'22'});
 assert.equal(f.source.filter(row=>row.track_code===track).length,2);
 assert.equal(f.calls.filter(x=>x.options.method==='PUT'||x.url.pathname.endsWith('/create')).length,0);
});

test('temporary to real tracking updates the same carrier ID and preserves live quantity, value and name',async()=>{
 const f=fixture();await f.connect();const body={purchaseKey:'warehouse-purchase',fields:{name:'Первый товар',track:'TMP-WAREHOUSE',priceUsd:7480,amount:140,shippingMethod:'Avto'}};
 const created=await f.service.registerPurchase(body);assert.equal(created.createdOrderId,'15');assert.equal(created.purchaseLinks['warehouse-purchase'].id,'15');
 const provider=f.source.find(x=>x.id===15);provider.name='Подтверждённое название';provider.amount=139;provider.price=7000;
 const edit={...body,orderId:'15',accountId:'7',previousTrack:'TMP-WAREHOUSE',editOperationId:'track-change-fixture-0001',fields:{...body.fields,track:'YT-REAL-TRACK'}};
 const result=await f.service.registerPurchase(edit);assert.equal(result.createdOrderId,'15');assert.equal(result.syncedTrack,'YT-REAL-TRACK');assert.equal(result.purchaseLinks['warehouse-purchase'].track,'YT-REAL-TRACK');
 const writes=f.calls.filter(x=>x.url.pathname==='/amantrans/orders/update');assert.equal(writes.length,1);assert.equal(writes[0].body.id,15);assert.equal(writes[0].body.track_code,'YT-REAL-TRACK');assert.equal(writes[0].body.name,'Подтверждённое название');assert.equal(writes[0].body.price,7000);assert.equal(writes[0].body.amount,139);assert.equal(writes[0].body.weight,undefined);
 await f.service.registerPurchase(edit);assert.equal(f.calls.filter(x=>x.url.pathname==='/amantrans/orders/update').length,1);assert.equal(f.calls.filter(x=>x.url.pathname==='/amantrans/orders/create').length,1);
 await assert.rejects(f.service.registerPurchase({...edit,accountId:'8'}),/другому аккаунту/);await assert.rejects(f.service.registerPurchase({...edit,orderId:'12'}),/ID отправления/);
});
test('a lost creation response recovers its own record and then changes its temporary track without a second create',async()=>{
 const f=fixture();await f.connect();const body={purchaseKey:'lost-create-fixture',fields:{name:'Первый товар',track:'TMP-WAREHOUSE',priceUsd:7480,amount:140,shippingMethod:'Avto'}};
 f.mode='create-applied-timeout';await assert.rejects(f.service.registerPurchase(body));f.mode='';
 const result=await f.service.registerPurchase({...body,editOperationId:'lost-create-change-0001',fields:{...body.fields,track:'REAL-AFTER-LOST'}});assert.equal(result.createdOrderId,'15');assert.equal(result.syncedTrack,'REAL-AFTER-LOST');assert.equal(f.calls.filter(x=>x.url.pathname==='/amantrans/orders/create').length,1);assert.equal(f.calls.filter(x=>x.url.pathname==='/amantrans/orders/update').length,1);
});
test('a lost successful track update is verified by exact ID under the new track and never sent twice',async()=>{
 const f=fixture();await f.connect();const body={purchaseKey:'lost-update-fixture',fields:{name:'Первый товар',track:'TMP-WAREHOUSE',priceUsd:7480,amount:140,shippingMethod:'Avto'}};
 await f.service.registerPurchase(body);const edit={...body,editOperationId:'lost-update-change-0001',fields:{...body.fields,track:'REAL-AFTER-LOST'}};
 f.mode='edit-applied-timeout';await assert.rejects(f.service.registerPurchase(edit));f.mode='';const result=await f.service.registerPurchase(edit);assert.equal(result.createdOrderId,'15');assert.equal(result.syncedTrack,'REAL-AFTER-LOST');assert.equal(f.calls.filter(x=>x.url.pathname==='/amantrans/orders/update').length,1);
});
test('a changed external track is not overwritten, and an uncertain unsuccessful update is not retried',async()=>{
 const f=fixture();await f.connect();const body={purchaseKey:'conflict-fixture',fields:{name:'Первый товар',track:'TMP-WAREHOUSE',priceUsd:7480,amount:140,shippingMethod:'Avto'}};await f.service.registerPurchase(body);
 const edit={...body,previousTrack:'TMP-WAREHOUSE',editOperationId:'conflict-change-0001',fields:{...body.fields,track:'MY-REAL-TRACK'}};
 f.source.find(x=>x.id===15).track_code='EXTERNAL-TRACK';await f.service.sync();await assert.rejects(f.service.registerPurchase(edit),/временно не найдено/);assert.equal(f.calls.filter(x=>x.url.pathname==='/amantrans/orders/update').length,0);
 f.source.find(x=>x.id===15).track_code='TMP-WAREHOUSE';f.mode='edit-timeout';await assert.rejects(f.service.registerPurchase(edit));f.mode='';await assert.rejects(f.service.registerPurchase(edit),/повторно не отправляется/);assert.equal(f.calls.filter(x=>x.url.pathname==='/amantrans/orders/update').length,1);
});

test('linked purchase retries an unapplied update and confirms the original warehouse amount',async()=>{
 const purchase={id:'p1',productId:'sku',status:'to_forwarder',amantransTrack:'SAME-TRACK',qty:20,buyTotal:1289};
 const f=fixture(async()=>({purchases:[purchase],products:[{id:'sku',name:'Warehouse item'}]}));
 f.source.pop();
 await f.connect();
 const body={purchaseKey:'p1',fields:{name:'Warehouse item',track:'SAME-TRACK',priceUsd:1289,amount:20,shippingMethod:'Avto'}};
 f.mode='edit-timeout';
 assert.equal((await f.service.registerPurchase(body)).declarationConfirmed,false);
 f.mode='';
 f.advance(300001);await f.service.syncIfDue();
 assert.equal((await f.service.registerPurchase(body)).declarationConfirmed,true);
 assert.equal(f.source[0].price,1289);
 assert.equal(f.calls.filter(call=>call.options.method==='PUT').length,2);
 assert.equal(f.calls.filter(call=>call.url.pathname.endsWith('/create')).length,0);
});

test('an existing accepted parcel replaces the short-track link without writing to Aman Trans',async()=>{
 const key='purchase-428',short='800235947304',track='80023594730400010001';
 const purchase={id:'one',shipmentId:key,productId:'p',status:'to_forwarder',amantransTrack:track,amantransAccountId:'7',amantransOrderId:'11',qty:50,buyTotal:24104};
 const rows=[purchase],f=fixture(async()=>({purchases:rows,products:[{id:'p',name:'Перечница голд'}]}));
 Object.assign(f.source[0],{track_code:short,status:{name:'NEW'}});
 Object.assign(f.source[1],{track_code:track,status:{name:'CHINA'},weight:15,box_price:3,delivery_price:48,usd:470.7});
 await f.connect();
 assert.equal((await f.service.registerPurchase({purchaseKey:key,fields:{name:'Перечница',track:short,amount:50,priceUsd:24104,shippingMethod:'Avto'}})).createdOrderId,'11');
 const body={purchaseKey:key,previousOrderId:'11',orderId:'12',track,accountId:'7'};
 await assert.rejects(f.service.rebindPurchase({...body,accountId:'8'}),/Аккаунт/);
 rows.push({...purchase,shipmentId:'other',amantransOrderId:'12'});
 await assert.rejects(f.service.rebindPurchase(body),/другой закупке/);
 rows.pop();
 const linked=await f.service.rebindPurchase(body);
 assert.deepEqual(linked.purchaseLinks[key],{id:'12',track,replacesId:'11',manualLinkOnly:true});
 assert.equal(linked.orders.find(x=>x.id==='12').totalKzt,24005.7);
 assert.equal((await f.service.rebindPurchase(body)).purchaseLinks[key].id,'12','safe after lost response');
 purchase.amantransOrderId='12';f.advance(300001);await f.service.syncIfDue();
 await f.service.registerPurchase({purchaseKey:key,fields:{name:'Перечница',track,amount:50,priceUsd:24104,shippingMethod:'Avto'}});
 assert.equal(f.calls.filter(x=>/orders\/(create|update)/.test(x.url.pathname)).length,0);
 assert.equal(f.source.length,2);
 assert.equal(purchase.qty,50);
 assert.equal(purchase.buyTotal,24104);
});

test('over 200 historical purchase receipts do not block a new registration or lose old bindings',async()=>{
 const f=fixture();await f.connect();
 for(let i=0;i<210;i++)f.stored.operations['historical-'+i]={purchaseKey:'old-'+i,orderId:String(1000+i),state:'done',fields:{track_code:'OLD-'+i},lastTrack:'OLD-'+i,at:1};
 const prev=structuredClone(f.stored.operations);
 const body={purchaseKey:'new-500',fields:{name:'Новая поставка',track:'TMP-NEW500',priceUsd:8855,amount:35,shippingMethod:'Avto'}};
 const created=await f.service.registerPurchase(body);
 assert.equal(created.createdOrderId,'15');
 assert.equal(created.purchaseLinks['old-0'].id,'1000');
 for(const [key,value] of Object.entries(prev))assert.deepEqual(f.stored.operations[key],value);
 assert.equal((await f.service.registerPurchase(body)).createdOrderId,'15');
 assert.equal(f.calls.filter(c=>c.url.pathname.endsWith('/create')).length,1);
});

test('unresolved operations protect their own purchase without blocking an independent exact-track registration',async()=>{
 const f=fixture();await f.connect();
 const uncertain={purchaseKey:'uncertain-one',fields:{name:'Товар',track:'UNCERTAIN-TRACK',priceUsd:100,amount:2,shippingMethod:'Avto'}};
 f.mode='write-timeout';await assert.rejects(f.service.registerPurchase(uncertain));f.mode='';
 for(let i=0;i<200;i++)f.stored.operations['manual-'+i]={state:'pending',at:1};
 const pending=structuredClone(f.stored.operations);
 const next={purchaseKey:'new-independent',fields:{...uncertain.fields,track:'INDEPENDENT-TRACK'}};
 assert.equal((await f.service.registerPurchase(next)).createdOrderId,'15');
 for(const [key,value] of Object.entries(pending))assert.deepEqual(f.stored.operations[key],value);
 await assert.rejects(f.service.registerPurchase(uncertain),/повторно не отправляется/);
 await assert.rejects(f.service.send(null,{fields:{...uncertain.fields,track:'MANUAL-TRACK'},operationId:'manual-new-fixture'}),/Очередь ручных отправок заполнена/);
 assert.equal(f.calls.filter(c=>c.url.pathname.endsWith('/create')).length,2,'only uncertain initial attempt and independent purchase');
});
