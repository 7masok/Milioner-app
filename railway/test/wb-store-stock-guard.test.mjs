import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import {PGlite} from '@electric-sql/pglite';
import {wbGuardStore,readWbGuardSource,wbGuardFboStock,wbGuardSources} from '../src/wb-store-stock-guard.js';
import {campaignInventory,stockBlock} from '../src/wb-ad-inventory.js';


test('save/read uses the right independent WB shop, invalidates only its stale unsent auto-discounts',async()=>{
 const db=new PGlite(), config={storeProfile:''};
 try{
  await db.exec(readFileSync(new URL('../migrations/162_wb_store_stock_guard.sql',import.meta.url),'utf8'));
  await db.exec(`CREATE TABLE wb_price_protection(market text,nm_id int,auto_zero_enabled bool,auto_zero_lock bool,
    manual_price_lock bool,promo_block bool,own_stock_known bool,own_available int);
   CREATE TABLE wb_price_update_queue(market text,nm_id int,source text,status text);
   INSERT INTO wb_price_protection VALUES('WB',1,true,true,false,false,true,0),('WB2',1,true,true,false,false,true,0),
    ('WB2',2,true,true,false,false,true,0),('WB2',3,true,true,false,true,true,0);
   INSERT INTO wb_price_update_queue VALUES('WB',1,'protection','pending'),('WB2',1,'protection','pending'),
    ('WB2',2,'protection','sent'),('WB2',3,'protection','pending');`);
  const client={query:async(sql,args)=>sql.includes('pg_advisory_xact_lock')?{rows:[]}:db.query(sql,args),release(){}};
  const routes={};
  const ctx=vm.createContext({
   config,pool:{query:client.query,connect:async()=>client},wbGuardStore,readWbGuardSource,wbGuardSources,
   marketName:value=>{if(!['WB','WB2'].includes(value))throw Error('wrong market');return value;},
   asyncRoute:fn=>fn,requireWritesEnabled(){},
   wbPriceProtectionRouter:{get(path,handler){routes.get=handler;},post(path,middleware,handler){routes.post=handler;}},
  });
  const source=readFileSync(new URL('../src/wb-price-protection.js',import.meta.url),'utf8');
  vm.runInContext(source.slice(source.indexOf('function guardMarket'),source.indexOf("wbPriceProtectionRouter.post('/market-prices/protection'")),ctx);
  const invoke=async (method,market,source)=>{
   const handle=routes[method];
   let response,status=200;
   await handle({query:{market},body:{market,source,confirm:true}},{status(n){status=n;return this;},json(value){response=value;return this;}},e=>{throw e});
   return JSON.parse(JSON.stringify({status,response}));
  };
  config.storeProfile='';
  assert.equal((await invoke('get','WB')).response.defaultSource,'fbs');
  assert.equal((await invoke('post','WB2','')).status,400);
  assert.deepEqual((await invoke('post','WB2','both')).response,{ok:true,store:'WB2',source:'both'});
  assert.equal(await readWbGuardSource(client,'WB',''),null);
  assert.equal(await readWbGuardSource(client,'WB2',''),'both');
  assert.deepEqual((await db.query('SELECT market,nm_id FROM wb_price_update_queue ORDER BY market,nm_id')).rows,[
   {market:'WB',nm_id:1},{market:'WB2',nm_id:2},{market:'WB2',nm_id:3}]);
  assert.equal((await db.query("SELECT own_stock_known FROM wb_price_protection WHERE market='WB'")).rows[0].own_stock_known,true);
  assert.equal((await db.query("SELECT own_stock_known FROM wb_price_protection WHERE market='WB2' AND nm_id=1")).rows[0].own_stock_known,false);
  config.storeProfile='WB3';
  assert.equal(wbGuardStore('WB','WB3'),'WB3');
  assert.equal((await invoke('get','WB')).response.defaultSource,'both');
  assert.deepEqual((await invoke('post','WB','fbo')).response,{ok:true,store:'WB3',source:'fbo'});
  assert.equal(await readWbGuardSource(client,'WB',''),null);
  assert.equal(await readWbGuardSource(client,'WB','WB3'),'fbo');
  await assert.rejects(()=>invoke('get','WB2'),/Магазин недоступен/);
 }finally{await db.close();}
});

test('each selected source drives ad pause; absent or stale stock never counts as zero',()=>{
 const now=Date.parse('2026-11-01T12:00Z'),campaigns=[{id:41760745,nmIds:[123]}];
 const ads=(source,own,quantity,at=now)=>campaignInventory({
   products:[{id:'fishing',stock:own,wb2Identity:{nmId:123}}],
   purchases:[{productId:'fishing',qty:100,status:'to_me'}],
 },[],'WB2',campaigns,now,{fetchedAt:at,items:quantity==null?{}:{123:{quantity}}},source).get(41760745);
 assert.equal(ads('fbs',0,27).allEmpty,true);
 assert.equal(ads('fbs',3,0).available,3);
 assert.equal(ads('fbo',3,0).allEmpty,true);
 assert.equal(ads('fbo',null,8).available,8);
 assert.equal(ads('fbo',3,null).allEmpty,false);
 assert.match(stockBlock(ads('fbo',0,0,now-3600001)),/подтверждения/);
 assert.equal(ads('both',0,0).allEmpty,true);
 assert.equal(ads('both',0,8).allEmpty,false);
 assert.equal(ads('both',0,null).allEmpty,false);
 assert.equal(ads('both',null,0).allEmpty,false);
 assert.equal(ads('both',3,5).available,8);
 assert.equal(wbGuardFboStock({items:{123:{quantity:0}},fetchedAt:now,error:'HTTP 429'},123,now),null);
});

test('the mobile stock setting will not save both boxes unchecked, then sends the chosen shop and both',async()=>{
 const ui=readFileSync(new URL('../../prices-v1.js',import.meta.url),'utf8');
 const source=ui.slice(ui.indexOf('let wbStockGuardEditor'),ui.indexOf('window.openPriceBulkProtection='));
 const posts=[],status={isConnected:true,textContent:''},loading={isConnected:true};
 const fields={wbStockGuardLoading:loading,wbStockGuardStatus:status,wbStockGuardFbs:{checked:false},wbStockGuardFbo:{checked:false}};
 const context=vm.createContext({window:{},document:{getElementById:id=>fields[id]},MILLIONER_API:'',
  priceUi:{market:'WB'},pEsc:String,bumpPriceEpoch(){},priceCache:new Map(),showSheet(html){context.html=html;},
  fetch:async(url,opts)=>{if(opts.method==='POST')posts.push(JSON.parse(opts.body));return {ok:true,json:async()=>({ok:true,store:'WB2',source:'fbs'})};}});
 vm.runInContext(source,context);
 await context.window.openWbStockGuard('WB2');
 assert.match(context.html,/Учёт остатков · WB2/);
 const button={disabled:false};
 await context.window.saveWbStockGuard(button);
 assert.match(status.textContent,/хотя бы один/);
 assert.equal(posts.length,0);
 fields.wbStockGuardFbs.checked=fields.wbStockGuardFbo.checked=true;
 await context.window.saveWbStockGuard(button);
 assert.deepEqual(posts,[{market:'WB2',source:'both',confirm:true}]);
 assert.match(status.textContent,/Сохранено/);
});

test('price protection uses the same WB2 source and queues zero discount only on a confirmed zero',async()=>{
 const now=100_000_000, queries=[];
 const fixture={source:'both',own:0,fbo:10};
 const client={async query(sql,args){
  queries.push({sql,args});
  if(sql.includes('FROM wb_store_stock_guard'))return {rows:[{source:fixture.source}]};
  if(sql.includes('FROM wb_price_snapshots'))return {rows:[{payload:{rows:[{remoteId:123,productId:'fishing',price:650,discount:12}]}}]};
  if(sql.includes('FROM wb_price_protection'))return {rows:[{nmId:123,autoZeroEnabled:true}]};
  if(sql.includes('FROM wb_stock_snapshots'))return {rows:[{fetched_at:now,payload:{items:fixture.fbo==null?{}:{123:{quantity:fixture.fbo}}}}]};
  return {rows:[]};
 },release(){}};
 const ctx=vm.createContext({
  pool:{query:client.query,connect:async()=>client},config:{storeProfile:''},wbGuardStore,wbGuardFboStock,
  readWbGuardSource,express:{Router:()=>({use(){},get(){},post(){}})},requireWritesEnabled(){},requireTrustedOrigin(){},
  asyncRoute:fn=>fn,hydrateWarehouseProducts:async(_,state)=>({...state,products:[{id:'fishing',stock:fixture.own}]}),
  hydrateWarehouseReservations:async(_,state)=>state,
 });
 const source=readFileSync(new URL('../src/wb-price-protection.js',import.meta.url),'utf8');
 vm.runInContext(source.replace(/^import .*;$/gm,'').replace(/export /g,'')+'\nglobalThis.run=syncWbPriceProtection;',ctx);
 const synced=async ({mode,own,fbo,expected})=>{
  queries.length=0;Object.assign(fixture,{source:mode,own,fbo});
  await ctx.run('WB2',now);
  const lock=queries.find(q=>q.sql.includes('SET auto_zero_lock=true'));
  const queue=queries.find(q=>q.sql.includes('INSERT INTO wb_price_update_queue'));
  assert.equal(Boolean(lock),expected);
  assert.equal(Boolean(queue),expected);
  if(queue)assert.equal(queue.args[3],0);
 };
 await synced({mode:'fbs',own:0,fbo:12,expected:true});
 await synced({mode:'fbo',own:12,fbo:0,expected:true});
 await synced({mode:'fbo',own:0,fbo:null,expected:false});
 await synced({mode:'both',own:0,fbo:12,expected:false});
 await synced({mode:'both',own:0,fbo:0,expected:true});
 await synced({mode:'both',own:null,fbo:0,expected:false});
});

test('WB3 stock source expands only its own cell; the same button saves and collapses',async()=>{
 const ui=readFileSync(new URL('../../prices-v1.js',import.meta.url),'utf8');
 const source=ui.slice(ui.indexOf('function pricePickerMarketLabel'),ui.indexOf('function setPriceTabs'))+
   ui.slice(ui.indexOf('let wbStockGuardEditor'),ui.indexOf('window.openPriceBulkProtection='));
 const calls=[],status={isConnected:true},fields={priceMarketMenu:{isConnected:true},modal:{classList:{contains:()=>true}},priceMarketStockStatus:status};
 let rejectSave=false;
 const context=vm.createContext({window:{unifiedWarehouseEnabled:true,renderPrices(){throw Error('unrelated store must not refresh')}},document:{getElementById:id=>fields[id]},MILLIONER_API:'',
 PRICE_MARKETS:['Kaspi','WB','WB2','WB3','Ozon'],priceIsWbMarket:market=>market.startsWith('WB'),
 priceUi:{market:'WB2'},pEsc:String,bumpPriceEpoch(market){assert.equal(market,'WB3')},priceCache:new Map(),showSheet(html){context.html=html;},location:{assign(){throw Error('must not navigate')}},
 fetch:async(url,opts)=>{calls.push({url,body:opts.body&&JSON.parse(opts.body)});if(opts.method==='POST'&&rejectSave)return {ok:false,json:async()=>({error:'Ошибка сохранения'})};return {ok:true,json:async()=>({ok:true,store:'WB3',source:'both'})};}});
 vm.runInContext(source,context);
 const toggle=()=>context.window.expandPriceMarketStock('WB3');
 context.window.openPriceMarketMenu();assert.equal(calls.length,0);
 await toggle();
 assert.match(context.html,/<h3>Магазин/);assert.match(context.html,/class="price-market-stock-cell"/);
 assert.match(context.html,/aria-label="Учёт остатков WB3" aria-expanded="true"/);
 assert.match(context.html,/aria-label="FBO WB3" checked/);assert.match(context.html,/aria-label="FBS WB3" checked/);
 assert.doesNotMatch(context.html,/Свернуть|>Сохранить<|price-market-stock-line/);
 assert.equal(calls[0].url,'/api/market-prices/stock-guard?market=WB3');
 context.window.setPriceMarketStock('fbo',false);context.window.setPriceMarketStock('fbs',false);
 await toggle();assert.equal(calls.length,1);assert.match(context.html,/Выбери склад/);
 context.window.setPriceMarketStock('fbs',true);assert.equal(calls.length,1);
 await toggle();
 assert.deepEqual(calls[1].body,{market:'WB3',source:'fbs',confirm:true});
 assert.equal(context.priceUi.market,'WB2');assert.doesNotMatch(context.html,/price-market-stock-cell/);
 await toggle();assert.equal(calls.length,2);assert.match(context.html,/aria-label="FBS WB3" checked/);
 context.window.setPriceMarketStock('fbo',true);await toggle();
 assert.deepEqual(calls[2].body,{market:'WB3',source:'both',confirm:true});
 await toggle();context.window.setPriceMarketStock('fbs',false);
 rejectSave=true;await toggle();assert.match(context.html,/Ошибка сохранения/);assert.match(context.html,/price-market-stock-cell/);
 rejectSave=false;await toggle();assert.deepEqual(calls[4].body,{market:'WB3',source:'fbo',confirm:true});
 assert.doesNotMatch(context.html,/price-market-stock-cell/);
 await toggle();await toggle();assert.equal(calls.length,5);
});
