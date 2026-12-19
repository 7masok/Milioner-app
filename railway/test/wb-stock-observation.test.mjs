import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFileSync} from 'node:fs';
import {preserveWbValidation,linkFingerprint} from '../src/wb-link-validation.js';
const ui=readFileSync(new URL('../../wb-variants-v1.js',import.meta.url),'utf8');
const html=readFileSync(new URL('../../index.html',import.meta.url),'utf8');
const storeHelpers=['productStoreCodes','productStoreLinksHtml','isLegacyVariantRow'].map(name=>{const start=html.indexOf('function '+name+'(');return html.slice(start,html.indexOf('\nfunction ',start+10));}).join('\n');
const backend=readFileSync(new URL('../src/wb-stock-sync.js',import.meta.url),'utf8');
function product(id,stock,amount,at=Date.now()){
 return {id,name:id,stock,variantGroupId:'g',reserved:0,wb:id,wbVariant:{market:'WB',nmId:'1',chrtId:Number(id),barcode:id,wbAmount:0,checkedAt:Date.now()-4*86400000,stockObservation:amount===undefined?undefined:{amount,at,warehouseId:'wh',pending:false}}};
}
function harness(rows){
 const group={id:'g',kind:'variant-group',name:'Кольца'};let readonly=false,sheet='';
 const context={window:{},state:{products:[group,...rows]},warehouseRemoteReady:false,document:{documentElement:{hasAttribute:()=>readonly},createElement:()=>({}),head:{appendChild(){}}},stockProducts(){},reserved:p=>p.reserved||0,productDisplayStock:p=>p.stock,productAvailableStock:p=>Math.max(0,p.stock-(p.reserved||0)),productCard:()=>'',openProduct(){},buildProductRenderStats:()=>({products:[]}),prod:id=>context.state.products.find(p=>p.id===id),esc:x=>String(x),isBundleProduct:()=>false,packagingProductBlock:()=>'',setTimeout(){},showSheet:s=>sheet=s};
 vm.createContext(context);vm.runInContext("let productStoreFilter='all',productRankSort='name';\n"+storeHelpers,context);vm.runInContext(ui,context);
 return {context,group,card:()=>context.productCard(group),open:()=>{context.openProduct('g');return sheet},readonly:v=>readonly=v};
}
test('reload displays cached quantities immediately with update marker, then replaces them with server data',()=>{
 const h=harness([product('1',0,44)]),before=JSON.stringify(h.context.state);
 assert.match(h.card(),/В продаже: 0/);assert.match(h.card(),/WB: 44 шт. · обновляется/);assert.match(h.card(),/Обновляется/);assert.doesNotMatch(h.card(),/Остатки: —/);
 assert.match(h.open(),/WB: 44 шт. · обновляется/);assert.match(h.open(),/последние данные/);assert.equal(JSON.stringify(h.context.state),before);
 h.context.state.products[1]=product('1',44,undefined);h.context.warehouseRemoteReady=true;
 assert.match(h.card(),/В продаже: 44/);assert.match(h.card(),/WB: 0 шт. · снимок/);assert.doesNotMatch(h.card(),/WB: —|склад:/);
 const authoritative=JSON.stringify(h.context.state);
 h.readonly(true);assert.match(h.card(),/В продаже: 44/);assert.match(h.card(),/Обновляется/);h.readonly(false);assert.match(h.card(),/В продаже: 44/);
 assert.equal(JSON.stringify(h.context.state),authoritative);assert.notEqual(before,authoritative);
});
test('old WB observations retain numbers with snapshot label; incomplete or mixed warehouses never manufacture totals',()=>{
 const rows=[product('1',20,0),product('2',24,0)],h=harness(rows);h.context.warehouseRemoteReady=true;
 assert.match(h.card(),/WB: 0 шт/);assert.doesNotMatch(h.card(),/снимок/);
 rows[1].wbVariant.stockObservation.at=Date.now()-31*60000;assert.match(h.card(),/WB: 0 шт. · снимок/);assert.doesNotMatch(h.card(),/color:#a40000/);
 rows[1].wbVariant.stockObservation.at=Date.now();rows[1].wbVariant.stockObservation.warehouseId='other';assert.match(h.card(),/WB: обновляется/);
 rows[1].wbVariant.stockObservation.warehouseId='wh';rows[1].wbVariant.stockObservation.amount=null;assert.match(h.card(),/WB: обновляется/);
 rows[1].wbVariant.stockObservation.amount=24;rows[0].wbVariant.stockObservation.amount=20;rows[0].reserved=1;rows[0].wbVariant.stockObservation.amount=19;
 assert.match(h.card(),/В продаже: 43/);assert.doesNotMatch(h.card(),/color:#a40000/);
 rows[0].wbVariant.stockObservation.pending=true;assert.match(h.card(),/WB: 43 шт. · обновляется/);
});
test('no WB history keeps warehouse quantities visible without fake marketplace zero',()=>{
 const row=product('1',44,undefined);delete row.wbVariant.wbAmount;const h=harness([row]);
 assert.match(h.card(),/В продаже: 44/);assert.match(h.card(),/WB: обновляется/);assert.doesNotMatch(h.card(),/WB: 0|WB: —/);
});
test('server observations survive an older client but cannot follow a changed characteristic',()=>{
 const old=product('1',44,44),next=structuredClone(old);next.stock=40;delete next.wbVariant.stockObservation;
 preserveWbValidation({products:[old]},{products:[next]});assert.deepEqual(next.wbVariant.stockObservation,old.wbVariant.stockObservation);assert.equal(next.stock,40);
 next.wbVariant.chrtId=2;preserveWbValidation({products:[old]},{products:[next]});assert.equal(next.wbVariant.stockObservation,undefined);
});
test('background observation persistence changes metadata only, rejects relink races and omits missing WB amounts',async()=>{
 const rows=[product('1',44,undefined),product('2',32,undefined),product('3',5,undefined)];const state={products:rows,movements:[{id:'m',qty:-1}],purchases:[{id:'b',remainingQty:4}],reservations:[{qty:1}]};
 const before=structuredClone(state),items=rows.map(p=>({productId:p.id,chrtId:p.wbVariant.chrtId,fingerprint:linkFingerprint(p,'wb')}));rows[2].wb='relinked';
 let persisted=0;const queries=[];const client={query:async(sql,args)=>{queries.push({sql,args});return {rowCount:1,rows:[{payload:JSON.stringify(state)}]}}};
 const ctx={transaction:fn=>fn(client),hydrateWarehouseProducts:async(_c,s)=>s,persistWarehouseProducts:async(_c,products)=>{persisted++;state.products=products},warehousePayloadForStorage:s=>({...s,products:undefined}),linkFingerprint,Date};
 vm.createContext(ctx);vm.runInContext(backend.replace(/^import .*;\r?\n/gm,'').replace(/export /g,'')+'\nthis.persist=persistWbStockObservations;this.read=readStocks;',ctx);
 await ctx.persist('WB','wh',items,new Map([[1,0],[3,5]]),new Set([1]),Date.now());
 assert.equal(persisted,1);assert.equal(state.products[0].wbVariant.stockObservation.amount,0);assert.equal(state.products[0].wbVariant.stockObservation.pending,true);assert.equal(state.products[1].wbVariant.stockObservation,undefined);assert.equal(state.products[2].wbVariant.stockObservation,undefined);
 assert.deepEqual(structuredClone(state.products.map(p=>p.stock)),before.products.map(p=>p.stock));for(const k of ['movements','purchases','reservations'])assert.deepEqual(structuredClone(state[k]),before[k]);
 assert.ok(queries[0].sql.includes('pg_advisory_xact_lock'));assert.ok(queries[1].sql.includes('FOR UPDATE'));assert.ok(queries.some(x=>x.sql.includes('revision=revision+1')));
});
test('malformed/missing stock response is never a confirmed zero',async()=>{
 const ctx={setTimeout,clearTimeout,AbortController,fetch:async()=>({ok:true,text:async()=>JSON.stringify({stocks:[{chrtId:1,amount:0},{chrtId:2,amount:null},{chrtId:3},{chrtId:4,amount:'bad'},{chrtId:5,amount:7}]})})};vm.createContext(ctx);vm.runInContext(backend.replace(/^import .*;\r?\n/gm,'').replace(/export /g,'')+'\nthis.read=readStocks;',ctx);
 assert.deepEqual(structuredClone([...await ctx.read('test','wh',[1,2,3,4,5])]),[[1,0],[5,7]]);
});

test('Inferno can publish positive stock for an exact new size and skips unknown zero or malformed rows',()=>{
 const ctx={};vm.createContext(ctx);
 const start=backend.indexOf('export function wbStockChanges(');
 vm.runInContext(backend.slice(start,backend.indexOf('export function wbStockPublishReady',start)).replace('export ',''),ctx);
 const items=[{chrtId:1,amount:5},{chrtId:2,amount:0},{chrtId:3,amount:5},{chrtId:4,amount:0}];
 const actual=new Map([[4,3]]);
 assert.deepEqual(Array.from(ctx.wbStockChanges(items,actual,new Set([3])),x=>x.chrtId),[1,4]);
 assert.deepEqual(Array.from(ctx.wbStockChanges(items,actual),x=>x.chrtId),[4]);
});

test('pending size is read only and a confirmed zero is verified on WB1 and WB2',async()=>{
 for(const market of ['WB','WB2']){
  const field=market==='WB'?'wb':'wb2';
  const products=Array.from({length:20},(_,i)=>({id:String(i+1),[field]:String(i+1),stock:i<2?0:1,
    wbVariant:{market,nmId:'1',chrtId:i+1,barcode:String(i+1)},wbSizeStockPending:{[market]:i===0}}));
  let reads=0,saved;const writes=[];
  const ctx={config:{},credentialFor:async()=>1,pool:{query:async()=>({rows:[{}]})},parse:()=>({products}),
   hydrateWarehouseProducts:async(_,s)=>s,hydrateWarehouseReservations:async(_,s)=>s,sharedAvailable:()=>({products,amount:id=>products[Number(id)-1].stock}),
   catalog:async()=>[{vendorCode:'a',nmId:'1',sizes:products.map(p=>({chrtId:+p.id,barcodes:[p.id]}))}],
   normalizeWbText:String,wbStockAliases:()=>[],validateWbLink:()=>({valid:true}),linkFingerprint:()=>'',warehouseId:async()=>1,
   readStocks:async(_,wh,ids)=>{reads++;return new Map(ids.map(id=>[id,id===2&&reads>1?0:1]))},
   writeStocks:async(_,wh,rows)=>writes.push(...rows),persistWbStockObservations:async(m,w,i,actual,pending)=>{saved={actual,pending}}};
  vm.runInNewContext(backend.slice(backend.indexOf('export function wbStockChanges(')).replace(/export /g,''),ctx);
  const result=await ctx.syncWbStockMarket(market);
  assert.deepEqual(structuredClone(writes),[{chrtId:2,amount:0}]);
  assert.equal(result.confirmed,1);assert.equal(saved.actual.get(1),1);assert.equal(saved.actual.get(2),0);assert.equal(saved.pending.size,0);
 }
});
test('size list explains a positive WB count when inventory is pending',()=>{
 const row=product('1',0,4);row.wbSizeStockPending={WB:true};
 assert.match(harness([row]).open(),/Подтверди размер инвентаризацией/);
});

test('WB 429 backs off per cabinet and retries with a fresh synchronization',async()=>{
 const timers=[],calls=[];
 const ctx={setTimeout:(fn,delay)=>{timers.push({fn,delay});return {}},clearTimeout(){},
  runStockSync:async key=>{calls.push(key);if(calls.length===1)throw Object.assign(Error('limit'),{status:429,retryDelay:95000});return {ok:true}}};
 vm.runInNewContext(backend.slice(backend.indexOf('const stockJobs='),backend.indexOf('async function runStockSync(')).replace('export ',''),ctx);
 await assert.rejects(ctx.syncWbStockMarket('WB'),/limit/);
 assert.equal(timers[0].delay,95000);
 assert.equal((await ctx.syncWbStockMarket('WB1')).reason,'retry-scheduled');
 await ctx.syncWbStockMarket('WB2');timers[0].fn();
 assert.deepEqual(calls,['WB','WB2','WB']);
});
test('missing size label uses explicit barcode only for the matching WB characteristic',async()=>{
 const src=readFileSync(new URL('../src/wb-sync.js',import.meta.url),'utf8');
 const ctx={};
 vm.runInNewContext(src.slice(src.indexOf('export async function resolveWbSizeOrders'),src.indexOf('async function upsert(market, rows)')).replace('export ',''),ctx);
 const variant={market:'WB',barcode:'123',nmId:'4',chrtId:5,size:'18'};
 const rows=[5,6].map(chrtId=>({sku:'group',productName:'ring',raw:{identity:{...variant,size:'',chrtId}}}));
 await ctx.resolveWbSizeOrders({query:async()=>({rows:[{sku:'123',variant}]})},'WB',rows);
 assert.deepEqual(rows.map(r=>r.sku),['123','group']);
});
test('one stock path for a size and a regular product, no special zero timer',()=>{
 const ctx={};
 vm.runInNewContext(backend.slice(backend.indexOf('function parts('),backend.indexOf('function sharedAvailable'))+backend.slice(backend.indexOf('export function wbStockPublishReady'),backend.indexOf('export function publishSaved')).replaceAll('export ',''),ctx);
 for(const p of [{id:'s',wb:'sku',stock:1},{...product('4',1,1),stock:1}]){
   assert.deepEqual([...ctx.changedWbMarkets([p],[{...p,stock:0}])],['WB']);
   assert.equal(ctx.changedWbMarkets([p],[{...p,name:'edit'}]).length,0);
 }
 assert.ok(!backend.includes('zeroOnly'));
});
test('edits during an upload run once more with latest quantity',async()=>{
 let release,stock=3;const sent=[];
 const ctx={runStockSync:async()=>{sent.push(stock);if(sent.length===1)await new Promise(r=>release=r);return {ok:true}}};
 vm.runInNewContext(backend.slice(backend.indexOf('const stockJobs='),backend.indexOf('async function runStockSync(')).replace('export ',''),ctx);
 const send=()=>ctx.syncWbStockMarket('WB',{fresh:true});
 const a=send();stock=1;const b=send();stock=0;const c=send();release();
 await Promise.all([a,b,c]);assert.deepEqual(sent,[3,0]);
});
