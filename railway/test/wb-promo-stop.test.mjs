import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import {PGlite} from '@electric-sql/pglite';
import {promoStopSpec,promoStopCrossed,wbPromoStopObservedPrice,saveWbPromoStop,saveWbPromoStops,saveWbCompactProtection,syncWbPromoStops} from '../src/wb-price-protection.js';
import {promoCandidateMeetsStop} from '../src/wb-promotions.js';
const read=p=>readFileSync(new URL(p,import.meta.url),'utf8');
async function fixture(){
 const pg=new PGlite();
 for(const name of ['005_wb_ad_limits','131_wb_price_sync_queue','132_wb_promo_preferences','134_wb_price_schedules','135_wb_price_upload_verification','136_wb_price_controls','144_wb_price_protection_overrides','157_wb_promo_stops','160_wb_auto_zero_stock_source','162_wb_store_stock_guard','165_wb_week_guard'])await pg.exec(read('../migrations/'+name+'.sql'));
 const client={query:(sql,args)=>sql.includes('pg_advisory_xact_lock')?Promise.resolve({rows:[]}):pg.query(sql,args),release(){}},db={connect:async()=>client};
 const snapshot=async(market,price,discount,finalPrice)=>pg.query(`INSERT INTO wb_price_snapshots(market,payload) VALUES($1,$2) ON CONFLICT(market) DO UPDATE SET payload=excluded.payload`,[market,JSON.stringify({rows:[{remoteId:'1',price,discount,finalPrice}]})]);
 await snapshot('WB',1000,0);await snapshot('WB2',1000,0);
 return {pg,db,snapshot,one:async table=>(await pg.query('SELECT * FROM '+table+" WHERE market='WB' AND nm_id=1")).rows[0]};
}
test('price and percentage stops are equivalent, strict at boundary, reject invalid input and track seller effective price',()=>{
 const a=promoStopSpec({mode:'price',value:800},1000),b=promoStopSpec({mode:'percent',value:20},1000);assert.equal(a.minPrice,b.minPrice);
 assert.equal(promoStopCrossed(a,{price:1000,discount:20}),false);assert.equal(promoStopCrossed(a,{price:1000,discount:21}),true);
 assert.equal(promoStopCrossed(a,{price:900,discount:12}),true);assert.equal(promoStopCrossed(a,{price:1200,discount:30}),false);
 for(const input of [{mode:'percent',value:100},{mode:'price',value:1001},{mode:'percent',value:-1},{mode:'price',value:0},{mode:'price',value:'bad'}])assert.throws(()=>promoStopSpec(input,1000));
 assert.equal(promoStopSpec({mode:'percent',value:0},1000).minPrice,1000);
});
test('stop restores the frozen price twice without duplicate writes or a permanent block',async()=>{
 const f=await fixture();try{
  await saveWbPromoStop('WB',1,{mode:'percent',value:20},'fixture',f.db);
  await f.snapshot('WB',1000,20);assert.equal((await syncWbPromoStops('WB',100,f.db)).changed,0);
  await f.snapshot('WB',900,15);await syncWbPromoStops('WB',200,f.db);
  let stop=await f.one('wb_promo_stops'),queue=await f.one('wb_price_update_queue'),pref=await f.one('wb_price_protection');
  assert.equal(stop.base_price,1000);assert.equal(stop.restoring,true);assert.equal(stop.triggered_at,200);assert.equal(pref,undefined);assert.equal(stop.enabled,true);assert.equal(queue.desired_price,1000);assert.equal(queue.desired_discount,0);
  await syncWbPromoStops('WB',300,f.db);assert.deepEqual(await f.one('wb_price_update_queue'),queue);
  assert.equal((await f.pg.query("SELECT count(*)::int AS n FROM wb_control_history WHERE action='promo-stop-trigger'")).rows[0].n,1);
  assert.equal((await f.pg.query("SELECT count(*)::int AS n FROM wb_price_protection WHERE market='WB2'")).rows[0].n,0);
  await f.pg.query("UPDATE wb_price_update_queue SET status='sent',upload_id=42 WHERE market='WB'");
  await f.snapshot('WB',1000,0);await syncWbPromoStops('WB',400,f.db);assert.equal((await f.one('wb_promo_stops')).restoring,true);assert.equal((await f.one('wb_price_update_queue')).upload_id,42);
  await f.pg.query("DELETE FROM wb_price_update_queue WHERE market='WB'");await syncWbPromoStops('WB',500,f.db);assert.equal((await f.one('wb_promo_stops')).restoring,false);
  await f.snapshot('WB',1000,19,810);assert.equal((await syncWbPromoStops('WB',600,f.db)).changed,0);
  await f.snapshot('WB',1000,0,790);await syncWbPromoStops('WB',700,f.db);
  stop=await f.one('wb_promo_stops');assert.equal(stop.triggered_at,700);assert.equal(stop.enabled,true);assert.equal(stop.restoring,true);
  assert.equal((await f.one('wb_price_update_queue')).desired_discount,0);
  assert.equal((await f.pg.query("SELECT count(*)::int AS n FROM wb_control_history WHERE action='promo-stop-trigger'")).rows[0].n,2);
 }finally{await f.pg.close()}
});
test('stop trigger waits on an in-flight upload and retains promotion opt-in while resetting rejected participation and stopping night changes',async()=>{
 const f=await fixture();try{
  await saveWbPromoStop('WB',1,{mode:'price',value:800},'fixture',f.db);
  await f.pg.exec("INSERT INTO wb_promo_preferences(market,nm_id,enabled) VALUES('WB',1,true);INSERT INTO wb_price_schedules(market,nm_id,enabled,base_price) VALUES('WB',1,true,500);");
  await f.pg.exec("INSERT INTO wb_price_update_queue(market,nm_id,desired_discount,status,upload_id,source) VALUES('WB',1,25,'checking',77,'promo')");
  await f.snapshot('WB',1000,25);await syncWbPromoStops('WB',100,f.db);
  const q=await f.one('wb_price_update_queue');assert.equal(q.upload_id,77);assert.equal(q.status,'checking');const pref=await f.one('wb_promo_preferences');assert.equal(pref.enabled,true);assert.equal(pref.status,'idle');
  const schedule=await f.one('wb_price_schedules');assert.equal(schedule.enabled,false);assert.equal(schedule.base_price,null);
  await assert.rejects(saveWbPromoStop('WB',1,{enabled:false},'fixture',f.db),/дождитесь возврата/);
 }finally{await f.pg.close()}
});
test('disabling a stop is local configuration only; blocked, queued and multi-size arming are rejected atomically',async()=>{
 const f=await fixture();try{
  await saveWbPromoStop('WB',1,{mode:'price',value:800},'fixture',f.db);await saveWbPromoStop('WB',1,{enabled:false},'fixture',f.db);
  await f.snapshot('WB',1000,30);await syncWbPromoStops('WB',100,f.db);assert.equal(await f.one('wb_price_update_queue'),undefined);
  await f.pg.exec("INSERT INTO wb_price_protection(market,nm_id,promo_block) VALUES('WB',1,true)");
  await assert.rejects(saveWbPromoStop('WB',1,{mode:'price',value:800},'fixture',f.db),/Сначала выключите/);
  await f.pg.exec("UPDATE wb_price_protection SET promo_block=false;INSERT INTO wb_price_update_queue(market,nm_id,desired_discount,status) VALUES('WB',1,10,'pending')");
  await assert.rejects(saveWbPromoStop('WB',1,{mode:'price',value:800},'fixture',f.db),/Дождитесь применения/);
  assert.equal((await f.one('wb_promo_stops')).enabled,false);
  await f.pg.exec("DELETE FROM wb_price_update_queue;UPDATE wb_price_snapshots SET payload='{\"rows\":[{\"remoteId\":\"1\",\"price\":1000,\"discount\":0,\"canEditPrice\":false}]}'::jsonb WHERE market='WB'");
  await assert.rejects(saveWbPromoStop('WB',1,{mode:'price',value:800},'fixture',f.db),/Разные цены по размерам/);
 }finally{await f.pg.close()}
});
test('editing the threshold keeps the original baseline and trigger SQL failure rolls back all changes',async()=>{
 const f=await fixture();try{
  await saveWbPromoStop('WB',1,{mode:'percent',value:20},'fixture',f.db);
  await f.snapshot('WB',900,0);await saveWbPromoStop('WB',1,{mode:'percent',value:25},'fixture',f.db);
  const stop=await f.one('wb_promo_stops');assert.equal(stop.base_price,1000);assert.equal(stop.min_price,750);
  await f.snapshot('WB',900,20);
  const failDb={connect:async()=>({release(){},query:async(sql,args)=>{
    if(sql.includes('INSERT INTO wb_control_history'))throw Error('fixture history failure');return f.pg.query(sql,args);
  }})};
  await assert.rejects(syncWbPromoStops('WB',100,failDb),/fixture history failure/);
  assert.equal((await f.one('wb_promo_stops')).restoring,false);assert.equal(await f.one('wb_price_protection'),undefined);assert.equal(await f.one('wb_price_update_queue'),undefined);
 }finally{await f.pg.close()}
});
test('inline stop uses the ordinary save action without duplicate buttons',()=>{
 const ui=read('../../prices-v1.js'),html=read('../../index.html');
 assert.ok(ui.includes('pricePromoStopEditor(row,index)+'));assert.ok(ui.includes('await writeInlinePromoStop(row,stopSettings)'));
 assert.ok(!ui.includes('Установить стоп\''));assert.ok(!ui.includes('Сохранить стоп'));
 assert.equal((html.match(/id="priceBulkPromoStop"/g)||[]).length,1);
 assert.match(html,/onclick="openPriceBulkPromoStop\(\)"[^>]*>Стоп акции/);
 assert.match(ui,/window.openPriceBulkPromoStop=/);assert.match(ui,/window.savePriceBulkPromoStop=/);
});

test('compact percent stop, reserve and promo prohibition share one row; untouched legacy stop is not migrated',async()=>{
 const ui=read('../../prices-v1.js'),start=ui.indexOf('function priceStopPercentValue'),end=ui.indexOf('function documentSelection',start),nodes={priceStopPercent:{value:'30',dataset:{},validity:{}},priceStopBase:{value:'350'},priceEditCurrent:{value:'350'},priceEditDiscount:{value:'0'}};
 const row={market:'WB2',remoteId:1,price:350,discount:0,weekGuard:true,promoStop:{enabled:true,mode:'price',value:245,basePrice:350,minPrice:245}};
 const writes=[],confirmations=[],alerts=[];let accepted=true;
 const c={window:null,document:{getElementById:id=>nodes[id],querySelector:()=>null},pEsc:String,pNum:Number,marketLabel:x=>x,activeRows:()=>[row],priceExpanded:{},inputNumber:id=>Number(nodes[id]?.value),paintPrices(){},setPriceStatus(){},priceErrorText:e=>e.message,alert:s=>alerts.push(s),confirm:s=>{confirmations.push(s);return accepted},MILLIONER_API:'https://fixture.test',fetch:async(url,opts)=>{writes.push(JSON.parse(opts.body));return{ok:true,json:async()=>({ok:true})}},remotePriceUpdate(){assert.fail('no price change')}};
 c.window=c;vm.runInNewContext(ui.slice(start,end)+ui.slice(ui.indexOf('window.submitPriceEdit='),ui.indexOf('window.ozonProtectionRows=')),c);
 const html=c.pricePromoStopEditor(row,0);
 assert.match(html,/price-protection-compact[\s\S]*priceStopPercent[\s\S]*value="30"[\s\S]*weekGuard[\s\S]*Запас 7 дн\.[\s\S]*promoBlock/);
 assert.doesNotMatch(html,/priceStopAmount|Убрать стоп|возврат к/);
 assert.match(c.pricePromoStopEditor({...row,promoStop:{...row.promoStop,restoring:true}},0),/disabled[\s\S]*Возврат цены/);
 assert.equal(c.priceStopSettingsFromInput(row),null);
 await c.submitPriceEdit(0);assert.deepEqual(writes,[]);assert.equal(row.promoStop.mode,'price');
 nodes.priceStopPercent.dataset.edited='1';nodes.priceStopPercent.value='';nodes.priceStopPercent.validity.badInput=true;
 await c.submitPriceEdit(0);assert.deepEqual(writes,[]);assert.equal(alerts.length,1);
 nodes.priceStopPercent.validity.badInput=false;accepted=false;
 await c.submitPriceEdit(0);assert.deepEqual(writes,[]);assert.match(confirmations.at(-1),/выключение стопа/);
 accepted=true;await c.submitPriceEdit(0);assert.equal(writes[0].enabled,false);assert.equal(row.promoStop.enabled,false);
 nodes.priceStopPercent.dataset.edited='1';nodes.priceStopPercent.value='0';
 await c.submitPriceEdit(0);assert.deepEqual(writes[1],{market:'WB2',remoteId:1,confirm:true,enabled:true,mode:'percent',value:0});
 assert.equal(row.promoStop.minPrice,350);
});

test('bulk stops freeze each original price, share the percentage and roll back the entire group on an invalid floor',async()=>{
 const f=await fixture();try{
  await f.pg.query("UPDATE wb_price_snapshots SET payload=$1 WHERE market='WB'",[JSON.stringify({rows:[{remoteId:'1',price:1000,discount:0},{remoteId:'2',price:500,discount:0}]})]);
  const result=await saveWbPromoStops('WB',['1','2','1'],{mode:'percent',value:20},'fixture',f.db);assert.equal(result.count,2);
  let rows=(await f.pg.query("SELECT * FROM wb_promo_stops WHERE market='WB' ORDER BY nm_id")).rows;assert.deepEqual(rows.map(r=>Number(r.base_price)),[1000,500]);assert.deepEqual(rows.map(r=>Number(r.min_price)),[800,400]);
  await assert.rejects(saveWbPromoStops('WB',[1,2],{mode:'price',value:600},'fixture',f.db),/выше исходной/);
  rows=(await f.pg.query("SELECT * FROM wb_promo_stops WHERE market='WB' ORDER BY nm_id")).rows;assert.deepEqual(rows.map(r=>Number(r.min_price)),[800,400]);
  await f.pg.query("UPDATE wb_price_snapshots SET payload=$1 WHERE market='WB'",[JSON.stringify({rows:[{remoteId:'1',price:900,discount:0},{remoteId:'2',price:450,discount:0}]})]);
  await saveWbPromoStops('WB',[1,2],{mode:'price',value:350},'fixture',f.db);rows=(await f.pg.query("SELECT * FROM wb_promo_stops WHERE market='WB' ORDER BY nm_id")).rows;assert.deepEqual(rows.map(r=>Number(r.base_price)),[1000,500]);assert.deepEqual(rows.map(r=>Number(r.min_price)),[350,350]);
  await saveWbPromoStops('WB',[1,2],{enabled:false},'fixture',f.db);assert.equal((await f.pg.query("SELECT count(*)::int AS n FROM wb_promo_stops WHERE enabled")).rows[0].n,0);assert.equal((await f.pg.query('SELECT count(*)::int AS n FROM wb_price_update_queue')).rows[0].n,0);
 }finally{await f.pg.close()}
});

test('compact mass editor preserves mixed and untouched fields and binds edits to captured selected store',async()=>{
 const ui=read('../../prices-v1.js'),html=read('../../index.html'),a=ui.indexOf('let priceBulkStopContext=null;'),b=ui.indexOf('window.togglePriceProtection=',a),nodes={priceBulkStopValue:{value:'',dataset:{},validity:{}},priceBulkWeekGuard:{dataset:{}},priceBulkPromoBlock:{dataset:{}},priceBulkStopSave:{disabled:true},priceBulkStopError:{textContent:'',isConnected:true}},selected=new Map([['WB',new Set(['1','2'])],['WB2',new Set(['3'])]]),requests=[];
 let sheet='',closed=0;
 const rows=[{market:'WB',remoteId:1,name:'Первый',price:1000,weekGuard:true,promoBlocked:false,currency:'RUB'},{market:'WB',remoteId:2,name:'Второй',price:400,promoStop:{enabled:true,mode:'percent',value:20,basePrice:500},weekGuard:false,promoBlocked:true,currency:'RUB'}];
 const c={window:null,document:{getElementById:id=>nodes[id]},priceUi:{market:'WB'},priceIsWbMarket:()=>true,priceSelection:m=>selected.get(m||c.priceUi.market),priceSelectionId:r=>String(r.remoteId),priceVisibleRows:()=>rows.map(row=>({row})),showSheet(v){sheet=v},pEsc:String,MILLIONER_API:'https://warehouse.test',fetch:async(url,options)=>{requests.push({url,body:JSON.parse(options.body)});return {ok:true,json:async()=>({ok:true,count:2})}},bumpPriceEpoch(){},closeModal(){closed++},renderPrices:async()=>{},setPriceStatus(){},priceErrorText:e=>e.message};c.window=c;
 vm.runInNewContext(ui.slice(ui.indexOf('function priceStopPercentValue'),ui.indexOf('function pricePromoStopEditor'))+ui.slice(a,b),c);
 c.openPriceBulkPromoStop();assert.match(sheet,/price-protection-compact/);assert.match(sheet,/placeholder="Разные"/);assert.match(sheet,/Стоп акции, %[\s\S]*Запас 7 дн\.[\s\S]*Без акций/);assert.doesNotMatch(html,/id="priceBulkProtection"/);assert.doesNotMatch(sheet,/Снять ручной замок/);assert.equal(nodes.priceBulkWeekGuard.indeterminate,true);assert.equal(nodes.priceBulkPromoBlock.indeterminate,true);assert.equal(nodes.priceBulkStopSave.disabled,true);
 await c.savePriceBulkPromoStop();assert.equal(requests.length,0);
 nodes.priceBulkStopValue.dataset.edited='1';nodes.priceBulkStopValue.value='20';c.previewPriceBulkPromoStop();assert.equal(nodes.priceBulkStopSave.disabled,true);
 nodes.priceBulkPromoBlock.dataset.edited='1';nodes.priceBulkPromoBlock.checked=false;c.previewPriceBulkPromoStop();assert.equal(nodes.priceBulkStopSave.disabled,false);
 c.priceUi.market='WB2';await c.savePriceBulkPromoStop();assert.deepEqual(requests[0].body,{market:'WB',remoteIds:['1','2'],promoBlock:false,stopPercent:20,confirm:true});assert.equal(requests[0].url,'https://warehouse.test/api/market-prices/protection/compact-bulk');assert.equal(selected.get('WB2').has('3'),true);assert.equal(selected.get('WB').size,0);assert.equal(closed,1);
});

test('mass protection edits one atomic transaction; untouched fields, manual locks and other shops are retained',async()=>{
 const f=await fixture();try{
  await f.pg.query("UPDATE wb_price_snapshots SET payload=$1 WHERE market='WB'",[JSON.stringify({rows:[{remoteId:'1',price:1000,discount:0},{remoteId:'2',price:500,discount:0}]})]);
  await saveWbPromoStops('WB',[1,2],{mode:'percent',value:20},'fixture',f.db);
  await f.pg.query("INSERT INTO wb_price_protection(market,nm_id,manual_price_lock,promo_block,week_guard) VALUES('WB',1,true,true,false),('WB',2,false,false,true),('WB2',1,true,true,true)");
  await saveWbCompactProtection('WB',[1,2],{weekGuard:true},'fixture',f.db);
  const all=async table=>(await f.pg.query('SELECT * FROM '+table+' ORDER BY market,nm_id')).rows;
  let stops=await all('wb_promo_stops'),prefs=await all('wb_price_protection');
  assert.deepEqual(stops.map(r=>Number(r.value)),[20,20]);assert.deepEqual(prefs.map(r=>[r.market,r.manual_price_lock,r.promo_block,r.week_guard]),[['WB',true,true,true],['WB',false,false,true],['WB2',true,true,true]]);
  await saveWbCompactProtection('WB',[1,2],{stopPercent:30,promoBlock:false,weekGuard:false},'fixture',f.db);
  stops=await all('wb_promo_stops');prefs=await all('wb_price_protection');
  assert.deepEqual(stops.map(r=>Number(r.min_price)),[700,350]);assert.deepEqual(prefs.map(r=>[r.market,r.manual_price_lock,r.promo_block,r.week_guard]),[['WB',true,false,false],['WB',false,false,false],['WB2',true,true,true]]);
  await f.pg.query("UPDATE wb_promo_stops SET restoring=true WHERE market='WB' AND nm_id=2");
  await saveWbCompactProtection('WB',[1,2],{stopPercent:10,weekGuard:true,promoBlock:false},'fixture',f.db);
  assert.deepEqual((await all('wb_promo_stops')).map(r=>[Number(r.min_price),r.restoring]),[[900,false],[450,true]]);
  assert.deepEqual((await all('wb_price_protection')).map(r=>r.week_guard),[true,true,true]);
  await assert.rejects(saveWbCompactProtection('WB',[1],{stopPercent:10,promoBlock:true},'fixture',f.db),/Без акций/);
  await assert.rejects(saveWbCompactProtection('WB',[1,3],{weekGuard:true},'fixture',f.db),/снимке/);
  await f.pg.query("UPDATE wb_promo_stops SET restoring=false WHERE market='WB'");
  await saveWbCompactProtection('WB',[1,2],{stopPercent:null},'fixture',f.db);assert.ok((await all('wb_promo_stops')).every(r=>!r.enabled));
  await saveWbCompactProtection('WB',[1,2],{stopPercent:0},'fixture',f.db);assert.deepEqual((await all('wb_promo_stops')).map(r=>Number(r.min_price)),[1000,500]);
  await assert.rejects(saveWbCompactProtection('WB',[1],{manualPriceLock:true},'fixture',f.db),/Выберите изменение/);
  await saveWbCompactProtection('WB',[1],{manualPriceLock:false},'fixture',f.db);assert.deepEqual((await all('wb_price_protection')).map(r=>r.manual_price_lock),[false,false,true]);
 }finally{await f.pg.close()}
});

test('compact stop save updates all 23 selected items including a restoring one without replacing the active WB upload',async()=>{
 const f=await fixture();try{
  const ids=Array.from({length:23},(_,i)=>i+1),rows=ids.map(remoteId=>({remoteId:String(remoteId),price:350,discount:0}));
  await f.pg.query("UPDATE wb_price_snapshots SET payload=$1 WHERE market='WB'",[JSON.stringify({rows})]);
  await saveWbPromoStops('WB',ids,{mode:'percent',value:20},'fixture',f.db);
  await f.pg.query("UPDATE wb_price_snapshots SET payload=$1 WHERE market='WB'",[JSON.stringify({rows:rows.map(r=>r.remoteId==='2'?{...r,price:300,discount:30}:r)})]);
  await syncWbPromoStops('WB',123,f.db);
  await f.pg.query("UPDATE wb_price_update_queue SET status='sent',upload_id=42 WHERE market='WB' AND nm_id=2");
  const queue=async()=>(await f.pg.query("SELECT * FROM wb_price_update_queue WHERE market='WB' AND nm_id=2")).rows[0];
  const before=await queue();assert.equal(before.upload_id,42);
  assert.equal((await saveWbCompactProtection('WB',ids,{stopPercent:30,weekGuard:true},'fixture',f.db)).count,23);
  const stops=(await f.pg.query("SELECT * FROM wb_promo_stops WHERE market='WB' ORDER BY nm_id")).rows;
  assert.equal(stops.length,23);assert.ok(stops.every(r=>r.enabled&&Number(r.value)===30&&Number(r.base_price)===350&&Math.abs(Number(r.min_price)-245)<1e-6));
  assert.equal(stops[1].restoring,true);assert.equal(Number(stops[1].triggered_at),123);assert.deepEqual(await queue(),before);
  await saveWbCompactProtection('WB',[2],{stopPercent:null},'fixture',f.db);
  let stop=(await f.pg.query("SELECT * FROM wb_promo_stops WHERE market='WB' AND nm_id=2")).rows[0];
  assert.equal(stop.enabled,false);assert.equal(stop.restoring,true);assert.deepEqual(await queue(),before);
  await f.pg.query("UPDATE wb_price_snapshots SET payload=$1 WHERE market='WB'",[JSON.stringify({rows})]);
  await f.pg.query("DELETE FROM wb_price_update_queue WHERE market='WB' AND nm_id=2");
  await syncWbPromoStops('WB',456,f.db);
  stop=(await f.pg.query("SELECT * FROM wb_promo_stops WHERE market='WB' AND nm_id=2")).rows[0];
  assert.equal(stop.restoring,false);assert.equal(stop.enabled,false);assert.equal(await queue(),undefined);
 }finally{await f.pg.close()}
});

test('calendar stop allows the exact floor, rejects below-floor offers and risky discount rounding',()=>{
 const stop={enabled:true,minPrice:804},row={price:1000,discount:0};
 assert.equal(promoCandidateMeetsStop(stop,row,{planPrice:803}),false);
 assert.equal(promoCandidateMeetsStop(stop,row,{planPrice:805}),false);
 assert.equal(promoCandidateMeetsStop({...stop,minPrice:800},row,{planPrice:800}),true);
 assert.equal(promoCandidateMeetsStop(stop,row,{planPrice:810}),true);
 assert.equal(promoCandidateMeetsStop(stop,{...row,discount:25},{planPrice:850}),false);
 assert.equal(promoCandidateMeetsStop({...stop,restoring:true},row,{planPrice:900}),false);
 assert.equal(promoCandidateMeetsStop({enabled:false},row,{planPrice:600}),true);
});
test('migration re-arms only untouched system blocks, on both stores without losing active returns',async()=>{
 const f=await fixture();try{
  await f.pg.exec(`
    INSERT INTO wb_promo_stops(market,nm_id,base_price,min_price,value,triggered_at,restoring) VALUES
      ('WB',1,1000,800,800,100,true),('WB',2,1000,800,800,100,false),('WB',3,1000,800,800,100,false),
      ('WB',4,1000,800,800,100,false),('WB2',1,1100,850,850,100,false),('WB',5,1000,800,800,100,false);
    INSERT INTO wb_price_protection(market,nm_id,promo_block,updated_at) VALUES
      ('WB',1,true,100),('WB',2,true,101),('WB',3,true,100),('WB',4,true,100),('WB2',1,true,100),('WB',5,false,100);
    INSERT INTO wb_control_history(market,nm_id,action,actor,created_at) VALUES
      ('WB',1,'promo-stop-trigger','system',100),('WB',2,'promo-stop-trigger','system',100),
      ('WB',4,'promo-stop-trigger','system',100),('WB',4,'promo-stop','owner',200),
      ('WB2',1,'promo-stop-trigger','system',100),('WB',5,'promo-stop-trigger','system',100);`);
  await f.pg.exec(read('../migrations/161_wb_repeat_promo_stops.sql'));
  const changed=await f.pg.query('SELECT s.market,s.nm_id,s.restoring,p.promo_block FROM wb_promo_stops s JOIN wb_price_protection p USING (market,nm_id) WHERE s.enabled ORDER BY s.market');
  assert.deepEqual(changed.rows.map(x=>[x.market,x.nm_id,x.restoring,x.promo_block]),[['WB',1,true,false],['WB2',1,false,false]]);
  await f.pg.exec(read('../migrations/161_wb_repeat_promo_stops.sql'));
  assert.equal((await f.pg.query('SELECT count(*)::int n FROM wb_promo_stops WHERE enabled')).rows[0].n,2);
 }finally{await f.pg.close()}
});

test('calendar scan skips the cheap offer in favor of one at the floor, then rechecks before upload',async()=>{
 const source=read('../src/wb-promotions.js');
 const begin=source.indexOf('async function promoEligibleStep('),end=source.indexOf('async function promoVerifyStep(');
 const marks=[],queued=[],uploads=[];
 const ctx={promoCandidateMeetsStop,wbPromoStopObservedPrice,number:v=>Number(v)||0,promotionPayload:x=>x,candidateFromRaw:(raw,p)=>({...raw,...p}),
   betterPromoCandidate:(a,b)=>!a||b.planPrice<a.planPrice?b:a,clampDiscount:Number,
   markPromoMarketState:async(_m,x)=>marks.push(x),updatePreference:async()=>{},
   requestPromo:async(_t,path,options)=>{
    if(options.method==='POST'){uploads.push(JSON.parse(options.body));return {data:{uploadID:9}};}
    return {data:{nomenclatures:[{nmId:'1',planPrice:path.includes('promotionID=10')?700:800}]}}
   },
   queuePromoDiscount:async(...x)=>{queued.push(x);return true},requiredDiscount:(row,candidate)=>Math.ceil((1-candidate.planPrice/row.price)*100-1e-6),
   currentQueueRow:async()=>null,WB_PROMO_SLOT_MS:15,WB_PROMO_RESCAN_MS:60,WB_PROMO_PRICE_WAIT_MS:15,console:{info(){}}
 };
 vm.runInNewContext(source.slice(begin,end),ctx);
 const byNm=new Map([['1',{price:1000,discount:0}]]),prefs=[{nmId:'1',status:'idle'}],stops=new Map([['1',{enabled:true,minPrice:800}]]);
 let state={payload:{promotions:[{promotionId:10},{promotionId:11}]}};
 await ctx.promoEligibleStep('WB','fake',prefs,byNm,state,100,stops);
 state=marks.at(-1);assert.equal(state.payload.candidates.length,0);
 await ctx.promoEligibleStep('WB','fake',prefs,byNm,state,200,stops);
 state=marks.at(-1);assert.equal(state.payload.assignments.length,1);assert.equal(state.payload.assignments[0].promotionId,11);
 assert.equal(queued.length,1);assert.equal(queued[0][2],20);
 byNm.get('1').discount=20;
 await ctx.promoUploadStep('WB','fake',prefs,byNm,state,300,new Map([['1',{enabled:true,minPrice:810}]]));
 assert.equal(uploads.length,0);
 await ctx.promoUploadStep('WB','fake',prefs,byNm,state,400,stops);
 assert.equal(uploads[0].data.promotionID,11);
});

import {weekCoverage,weekDemand,syncWbDiscountBlocks} from '../src/wb-price-protection.js';
test('week stock combines warehouse and WB, strict threshold and unknowns',()=>{
 assert.equal(weekCoverage(6,4,10).low,false);
 assert.equal(weekCoverage(20,1,111,37).low,false);
 assert.equal(weekCoverage(18,2,111,37).low,true);
 assert.equal(weekCoverage(6,3,10).low,true);
 assert.equal(weekCoverage(0,0,0).low,true);assert.equal(weekCoverage(1,0,0).low,false);
 assert.equal(weekCoverage(null,0,7),null);
 assert.equal(weekCoverage(0,null,7),null);
 const native=[{qty:1,rawJson:{order:{rid:'a',nmId:1}}},{qty:2,status:'cancel',rawJson:{order:{nmId:1}}}];
 assert.equal(weekDemand(native,[{srid:'a',nmId:'1',qty:1},{srid:'b',nmId:'1',qty:1},{srid:'c',nmId:'1',qty:1,orderStatus:'cancel'}]).get('1'),2);
});
test('weekly guard preserves promotion settings and base price, sends zero seller discount only in selected store',async()=>{
 const f=await fixture();
 try{
 const c=await f.db.connect();
 await c.query("UPDATE wb_price_snapshots SET payload=$1 WHERE market='WB'",[JSON.stringify({rows:[{remoteId:'1',discount:15,price:1000}]})]);
 await c.query("INSERT INTO wb_price_protection(market,nm_id,week_guard,week_check) VALUES('WB',1,true,$1)",[JSON.stringify(weekCoverage(3,2,6))]);
 await c.query("INSERT INTO wb_promo_preferences(market,nm_id,enabled,status,updated_at) VALUES('WB',1,true,'participating',1)");
 await syncWbDiscountBlocks('WB',100,c);
 assert.equal((await f.one('wb_price_protection')).promo_block,false);
 assert.equal((await f.one('wb_promo_preferences')).enabled,true);
 assert.equal((await f.one('wb_promo_preferences')).status,'participating');
 assert.equal((await f.one('wb_price_update_queue')).desired_discount,0);
 assert.equal((await f.one('wb_price_update_queue')).desired_price,null);
 assert.equal((await c.query("SELECT * FROM wb_price_protection WHERE market='WB2'")).rows.length,0);
 }finally{await f.pg.close()}
});
import {syncWeekGuard} from '../src/wb-price-protection.js';
test('weekly worker subtracts reservations, ignores stale stock and expired orders, triggers once',async()=>{
 const f=await fixture(),now=Date.now();
 try{
 const c=await f.db.connect();
 await f.pg.exec(`CREATE TABLE warehouse_state(id integer,payload jsonb);
 INSERT INTO warehouse_state VALUES(1,'{"settings":{"purchaseCoverDays":37}}');
 CREATE TABLE warehouse_products(id text,name text,payload jsonb);
 CREATE TABLE warehouse_reservations(id text,reservation_date bigint,payload jsonb);
 CREATE TABLE warehouse_purchases(id text,purchase_date bigint,payload jsonb);
 CREATE TABLE marketplace_order_lines(market text,raw_json jsonb,qty integer,status text,state text,creation_date bigint);
 CREATE TABLE IF NOT EXISTS wb_stock_snapshots(market text,payload jsonb,fetched_at bigint,last_error text);
 INSERT INTO warehouse_products VALUES('a','A','{"id":"a","stock":7}');
 INSERT INTO warehouse_reservations VALUES('r',0,'{"id":"r","qty":2,"productId":"a","active":true}');
 INSERT INTO wb_price_protection(market,nm_id,week_guard) VALUES('WB',1,true);
 INSERT INTO marketplace_order_lines VALUES('WB','{"order":{"nmId":1}}',8,'sold','',${now-1000}),('WB','{"order":{"nmId":1}}',37,'sold','',${now-20*86400000}),('WB','{"order":{"nmId":1}}',99,'sold','',1);
 INSERT INTO wb_stock_snapshots(market,payload,fetched_at,last_error) VALUES('WB','{"items":{"1":{"quantity":2}}}',1,'');
 UPDATE wb_price_snapshots SET payload='{"rows":[{"remoteId":"1","productId":"a","discount":15}]}' WHERE market='WB'`);
 await syncWeekGuard('WB',now,c);
 assert.equal((await f.one('wb_price_protection')).promo_block,false);
 await c.query('UPDATE wb_stock_snapshots SET fetched_at=$1',[now]);
 await syncWeekGuard('WB',now,c);await syncWeekGuard('WB',now,c);
 const p=await f.one('wb_price_protection');
 assert.equal(p.week_check.stock,7);assert.equal(p.week_check.orders,45);assert.equal(p.week_check.days,37);assert.equal(p.promo_block,false);
 assert.equal((await c.query("SELECT * FROM wb_control_history WHERE action='week-stock-low'")).rows.length,1);
 const D=86400000,today=Math.floor((now+5*3600000)/D)*D-5*3600000;
 await f.pg.exec("CREATE TABLE warehouse_movements(product_id text,movement_date bigint,payload jsonb); INSERT INTO wb_store_stock_guard(store_id,source,updated_at) VALUES('WB1','fbs',1),('WB3','fbs',1)");
 for(const [date,before,after] of [[today-30*D+D/2,5,0],[today-20*D+D/2,0,7]]){
   const payload={productId:'a',date,type:'инвентаризация',qty:after-before,stockBalance:{version:1,productId:'a',date,type:'инвентаризация',scope:'sale',qty:after-before,before,after}};
   await c.query("INSERT INTO warehouse_movements VALUES('a',$1,$2::jsonb)",[date,JSON.stringify(payload)]);
 }
 await syncWeekGuard('WB',now,c);
 const extended=(await f.one('wb_price_protection')).week_check;assert.equal(extended.days,37);assert.equal(extended.calendarDays,46);
 await c.query("UPDATE wb_store_stock_guard SET source='both'");
 await syncWeekGuard('WB',now,c);
 assert.equal((await f.one('wb_price_protection')).week_check.days,37);
 }finally{await f.pg.close()}
});

test('same product in two stores, only WB2 lacks seven days',async()=>{
 const f=await fixture(),now=Date.now();
 try{
 const c=await f.db.connect();
 await f.pg.exec(`CREATE TABLE warehouse_state(id integer,payload jsonb);
 INSERT INTO warehouse_state VALUES(1,'{"settings":{"purchaseCoverDays":37}}');
 CREATE TABLE warehouse_products(id text,name text,payload jsonb);
 CREATE TABLE warehouse_reservations(id text,reservation_date bigint,payload jsonb);
 CREATE TABLE warehouse_purchases(id text,purchase_date bigint,payload jsonb);
 CREATE TABLE marketplace_order_lines(market text,raw_json jsonb,qty integer,status text,state text,creation_date bigint);
 CREATE TABLE IF NOT EXISTS wb_stock_snapshots(market text,payload jsonb,fetched_at bigint,last_error text);
 INSERT INTO warehouse_products VALUES('a','A','{"id":"a","stock":7}');
 INSERT INTO warehouse_reservations VALUES('r',0,'{"id":"r","qty":2,"productId":"a","active":true}');
 INSERT INTO wb_price_protection(market,nm_id,week_guard) VALUES('WB',1,true),('WB2',1,true);
 INSERT INTO marketplace_order_lines VALUES('WB','{"order":{"nmId":1}}',7,'sold','',${now-1000}),('WB','{"order":{"nmId":1}}',99,'sold','',1),('WB2','{"order":{"nmId":1}}',9,'sold','',${now-1000}),('WB2','{"order":{"nmId":1}}',35,'sold','',${now-20*86400000});
 INSERT INTO wb_stock_snapshots(market,payload,fetched_at,last_error) VALUES('WB','{"items":{"1":{"quantity":2}}}',${now},''),('WB2','{"items":{"1":{"quantity":3}}}',${now},'');
 UPDATE wb_price_snapshots SET payload='{"rows":[{"remoteId":"1","productId":"a","discount":15}]}'`);
 for(const m of ['WB2','WB']){
   await syncWeekGuard(m,now,c);
   await syncWbDiscountBlocks(m,now,c);
 }
 assert.deepEqual((await c.query("SELECT market,promo_block FROM wb_price_protection ORDER BY market")).rows,[{market:'WB',promo_block:false},{market:'WB2',promo_block:false}]);
 assert.deepEqual((await c.query('SELECT market,desired_discount FROM wb_price_update_queue')).rows,[{market:'WB2',desired_discount:0}]);
 const sql="SELECT nm_id FROM wb_price_protection WHERE market=$1 AND week_guard AND week_check->>'low'='true'";
 assert.doesNotMatch(read('../src/wb-ads.js'),/weekly=await pool.query|FROM wb_price_protection WHERE market/,'discount protection does not control campaign status');
 assert.equal((await c.query(sql,['WB'])).rows.length,0);
 assert.equal((await c.query(sql,['WB2'])).rows.length,1);
 await c.query("UPDATE warehouse_products SET payload=$1",[JSON.stringify({id:'a',stock:45})]);
 await syncWeekGuard('WB2',now+1000,c);
 await syncWbDiscountBlocks('WB2',now+1000,c);
 assert.equal((await c.query(sql,['WB2'])).rows.length,0);
 assert.equal((await c.query("SELECT * FROM wb_price_update_queue WHERE market='WB2'")).rows.length,0);
 const pref=(await c.query("SELECT * FROM wb_price_protection WHERE market='WB2'")).rows[0];
 assert.equal(pref.week_guard,true);assert.equal(pref.week_check.low,false);
 }finally{await f.pg.close()}
});

test('weekly discount guard includes only free arrived warehouse lots, excludes transit and FBO reserve, and avoids double counting released lots',async()=>{
 const f=await fixture(),now=Date.now();
 try{
  const c=await f.db.connect();
  await f.pg.exec(`CREATE TABLE warehouse_state(id integer,payload jsonb);
  INSERT INTO warehouse_state VALUES(1,'{"settings":{"purchaseCoverDays":37}}');
  CREATE TABLE warehouse_products(id text,name text,payload jsonb);
  CREATE TABLE warehouse_reservations(id text,reservation_date bigint,payload jsonb);
  CREATE TABLE warehouse_purchases(id text,purchase_date bigint,payload jsonb);
  CREATE TABLE warehouse_movements(product_id text,movement_date bigint,payload jsonb);
  CREATE TABLE marketplace_order_lines(market text,raw_json jsonb,qty integer,status text,state text,creation_date bigint);
  CREATE TABLE IF NOT EXISTS wb_stock_snapshots(market text,payload jsonb,fetched_at bigint,last_error text);
  INSERT INTO warehouse_products VALUES('a','A','{"id":"a","stock":8}');
  INSERT INTO warehouse_reservations VALUES('r',0,'{"id":"r","qty":2,"productId":"a","active":true}');
  INSERT INTO warehouse_reservations VALUES('f',0,'{"id":"f","source":"FBO","qty":0,"warehouseQty":5,"productId":"a","active":true}');
  INSERT INTO warehouse_reservations VALUES('inactive',0,'{"id":"inactive","source":"FBO","qty":0,"warehouseQty":99,"productId":"a","active":false}');
  INSERT INTO warehouse_purchases VALUES('received',0,'{"id":"received","productId":"a","status":"received","qty":100}');
  INSERT INTO warehouse_purchases VALUES('arrived',0,'{"id":"arrived","productId":"a","status":"at_warehouse","qty":20,"warehouseWrittenOffQty":3}');
  INSERT INTO warehouse_purchases VALUES('in-transit',0,'{"id":"in-transit","productId":"a","status":"to_me","qty":100}');
  INSERT INTO warehouse_purchases VALUES('other',0,'{"id":"other","productId":"b","status":"at_warehouse","qty":100}');
  INSERT INTO wb_price_protection(market,nm_id,week_guard) VALUES('WB',1,true);
  INSERT INTO wb_store_stock_guard(store_id,source,updated_at) VALUES('WB1','fbs',1),('WB3','fbs',1);
  INSERT INTO marketplace_order_lines VALUES('WB','{"order":{"nmId":1}}',74,'sold','',${now-1});
  UPDATE wb_price_snapshots SET payload='{"rows":[{"remoteId":"1","productId":"a","discount":15}]}' WHERE market='WB'`);
  // FBS-only never waits for an unrelated/missing FBO snapshot.
  await syncWeekGuard('WB',now,c);await syncWbDiscountBlocks('WB',now,c);
  let p=await f.one('wb_price_protection');
  assert.equal(p.week_check.stock,18); // 8 - 2 + 20 - 3 - 5
  assert.equal(p.week_check.low,false);
  assert.equal(await f.one('wb_price_update_queue'),undefined);
  // Moving five units to sale is a transfer, not new stock.
  await c.query("UPDATE warehouse_purchases SET payload=jsonb_set(payload,'{qty}','15') WHERE id='arrived'");
  await c.query("UPDATE warehouse_products SET payload=jsonb_set(payload,'{stock}','13') WHERE id='a'");
  await syncWeekGuard('WB',now+1000,c);
  assert.equal((await f.one('wb_price_protection')).week_check.stock,18);
  // A real write-off reduces free stock; the protection reacts at the same boundary.
  await c.query("UPDATE warehouse_purchases SET payload=jsonb_set(payload,'{warehouseWrittenOffQty}','8') WHERE id='arrived'");
  await syncWeekGuard('WB',now+2000,c);await syncWbDiscountBlocks('WB',now+2000,c);
  p=await f.one('wb_price_protection');
  assert.equal(p.week_check.stock,13);
  assert.equal(p.week_check.low,true);
  assert.equal((await f.one('wb_price_update_queue')).desired_discount,0);
  assert.equal(p.promo_block,false);
  // Customer reservations in excess of sale stock also consume free replenishment.
  await c.query("UPDATE warehouse_reservations SET payload=jsonb_set(payload,'{qty}','15') WHERE id='r'");
  await syncWeekGuard('WB',now+3000,c);
  assert.equal((await f.one('wb_price_protection')).week_check.stock,0);
  // Mixed scope still includes a verified FBO quantity; stale data remains unknown.
  await c.query("UPDATE wb_store_stock_guard SET source='both'");
  await c.query("UPDATE warehouse_reservations SET payload=jsonb_set(payload,'{qty}','2') WHERE id='r'");
  await c.query("INSERT INTO wb_stock_snapshots(market,payload,fetched_at,last_error) VALUES('WB',$1,1,'')",[JSON.stringify({items:{1:{quantity:2}}})]);
  await syncWeekGuard('WB',now+4000,c);
  assert.equal((await f.one('wb_price_protection')).week_check,null);
  await c.query("UPDATE wb_stock_snapshots SET fetched_at=$1",[now]);
  await syncWeekGuard('WB',now+5000,c);
  assert.equal((await f.one('wb_price_protection')).week_check.stock,15);
 }finally{await f.pg.close()}
});
