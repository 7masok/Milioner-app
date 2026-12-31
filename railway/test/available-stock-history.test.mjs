import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFileSync} from 'node:fs';
import {availableStockTotals,stockHistoryWindow,isMidnightCapture,stockHistoryPoints,combineStockHistory,recoverAvailableStockHistory,captureAvailableStock,readAvailableStockHistory} from '../src/available-stock-history.js';
import {PACE_DAY as D} from '../src/home-order-pace.js';
const midnight=Date.parse('2027-01-01T00:00:00+05:00');
const state={
 settings:{extraProductWarehouses:[{key:'loc-bay',name:'Байстор'},{key:'loc-empty',name:'Пустой'}]},
 products:[{id:'a',stock:20},{id:'b',stock:4,stockWarehouseKey:'loc-bay'},{id:'c',stock:0,stockWarehouseDisabled:true},{id:'d',stock:2,stockWarehouseDisabled:true},{id:'e',stock:0,stockWarehouseDisabled:true,wb:'sku'},{id:'bundle',kind:'bundle',stock:999,components:[{productId:'a',qty:2},{productId:'b',qty:1}]}],
 reservations:[{productId:'a',active:true,qty:4},{productId:'a',active:false,qty:99},{productId:'bundle',active:true,qty:3},{productId:'b',active:true,source:'FBO',qty:2,warehouseQty:11}],
 purchases:[{productId:'a',status:'at_warehouse',qty:15,warehouseWrittenOffQty:3},{productId:'b',status:'at_warehouse',qty:10},{productId:'c',status:'at_warehouse',qty:100},{productId:'e',status:'at_warehouse',qty:3},{productId:'a',status:'to_me',qty:1000},{productId:'missing',status:'at_warehouse',qty:999}]
};
test('same physical total as the existing Available card, per accounting warehouse',()=>{
 const original=structuredClone(state);
 const actual=availableStockTotals(state);
 assert.deepEqual(actual,{all:37,main:27,'loc-bay':10,'loc-empty':0});
 assert.deepEqual(state,original);
 assert.deepEqual(availableStockTotals(state,{inferno:true}),{all:37,inferno:37});
 const html=readFileSync(new URL('../../index.html',import.meta.url),'utf8');
 const source=html.slice(html.indexOf('function productMapAdd('),html.indexOf('function productInventoryRow('));
 const ctx=vm.createContext({state,window:{},isBundleProduct:p=>p.kind==='bundle'&&p.components?.length>0,bundleComponents:p=>p.components,productSearchHaystack:()=>'',purchaseStatus:p=>p.status,purchaseDisplayUnitCost:()=>0});
 vm.runInContext(source,ctx);
 const stats=ctx.buildProductRenderStats();
 const active=state.products.filter(p=>p.kind!=='bundle'&&(p.stockWarehouseDisabled!==true||Number(p.stock)!==0||p.wb));
 const sum=active.reduce((n,p)=>n+(stats.stockMap.get(p.id)||0)+(stats.atWarehouseMap.get(p.id)||0),0);
 assert.equal(actual.all,sum);
});
test('midnight is Almaty minute, and exactly 365 dates including today',()=>{
 assert.equal(isMidnightCapture(midnight),true);
 assert.equal(isMidnightCapture(midnight+59999),true);
 assert.equal(isMidnightCapture(midnight+60000),false);
 assert.equal(isMidnightCapture(midnight-1),false);
 assert.deepEqual(stockHistoryWindow(midnight+10*D/24),{from:midnight-364*D,to:midnight});
});
test('missing or out of time dates remain unknown, real zeros stay zero and all requires both DBs',()=>{
 const rows=[{day:midnight,captured_at:midnight+100,totals:{main:0,all:0},source:'daily'},{day:midnight-D,captured_at:midnight-D+75000,totals:{main:9},source:'daily'},{day:midnight-2*D,captured_at:midnight-2*D+10,totals:{all:9},source:'backup'},{day:midnight-365*D,captured_at:midnight-365*D,totals:{main:3},source:'daily'}];
 const main=stockHistoryPoints(rows,'main',midnight);
 assert.equal(main.length,1);assert.equal(main[0].qty,0);
 const all=stockHistoryPoints(rows,'all',midnight);
 const child=[{day:midnight,qty:8,capturedAt:midnight+200,source:'daily'}];
 assert.deepEqual(combineStockHistory([{points:all},{points:child}],midnight).points,[{day:midnight,qty:8,capturedAt:midnight+200,source:'daily'}]);
 assert.deepEqual(combineStockHistory([{points:all},null],midnight).points,[]);
 assert.equal(combineStockHistory([{points:all},null],midnight).partial,true);
});
test('migration, complete backup recovery only in midnight minute, no overwriting, no stock mutation',async()=>{
 const {PGlite}=await import('@electric-sql/pglite');
 const db=new PGlite();
 try{
  await db.exec(readFileSync(new URL('../migrations/171_available_stock_history.sql',import.meta.url),'utf8'));
  await db.exec(readFileSync(new URL('../migrations/004_warehouse_backups.sql',import.meta.url),'utf8'));
  for(const [day,at,payload] of [[midnight-D,100,state],[midnight-D,200,{...state,products:[]}],[midnight-2*D,60000,state],[midnight-3*D,0,{products:state.products}]]){
   await db.query('INSERT INTO warehouse_backups(payload,created_at) VALUES($1,$2)',[JSON.stringify(payload),day+at]);
  }
  assert.equal(await recoverAvailableStockHistory(db,{},midnight),1);
  const r=await readAvailableStockHistory(db,'main',midnight);
  assert.equal(r.points.length,1);assert.equal(r.points[0].qty,27);assert.equal(r.points[0].source,'backup');
  assert.equal(await recoverAvailableStockHistory(db,{},midnight),0);
  await assert.rejects(readAvailableStockHistory(db,'bad',midnight));
  assert.equal(await captureAvailableStock({connect(){throw Error('must not access DB outside minute')}},{},midnight+60000),false);
 }finally{await db.close()}
});
test('one daily capture uses consistent read and never creates backdated points',async()=>{
 const queries=[];let inserted=false;
 const client={release(){},async query(sql,args){
  queries.push([sql,args]);
  if(sql.includes('transaction_timestamp'))return {rows:[{at:midnight+123}]};
  if(sql.startsWith('SELECT 1 FROM available'))return {rowCount:inserted?1:0};
  if(sql.includes('FROM warehouse_state'))return {rowCount:1,rows:[{payload:JSON.stringify(state)}]};
  if(sql.includes('SELECT payload FROM warehouse_products')||sql.includes('FROM warehouse_purchases')||sql.includes('FROM warehouse_reservations'))return {rows:[]};
  if(sql.includes('INSERT INTO available_stock_history'))inserted=true;
  return {rowCount:0,rows:[]};
 }};
 const db={connect:async()=>client};
 assert.equal(await captureAvailableStock(db,{},midnight+1),true);
 assert.equal(await captureAvailableStock(db,{},midnight+250),true);
 const writes=queries.filter(([sql])=>sql.includes('INSERT INTO available_stock_history'));
 assert.equal(writes.length,1);
 assert.deepEqual(JSON.parse(writes[0][1][2]),availableStockTotals(state));
 assert.ok(queries.some(([sql])=>sql==='BEGIN ISOLATION LEVEL REPEATABLE READ'));
 assert.equal(queries.some(([sql])=>/^(UPDATE|DELETE|INSERT) (?!INTO available_stock_history)/.test(sql)),false);
});
test('chart has real date gaps and stock card opens interactive history only on demand',async()=>{
 const html=readFileSync(new URL('../../index.html',import.meta.url),'utf8');
 const source=html.slice(html.indexOf('const STOCK_HISTORY_DAY='),html.indexOf('function renderProductSummary('));
 const nodes={productStockQty:{textContent:'37 шт.'}},calls=[];
 const ctx=vm.createContext({globalThis:{unifiedWarehouseEnabled:true},specificProductWarehouseSelected:()=>true,productWarehouseFilter:'loc-bay',productWarehouseName:()=> 'Байстор',MILLIONER_API:'https://example.test',esc:s=>s,document:{getElementById:id=>nodes[id]},showSheet:s=>{nodes.stockHistoryBody={innerHTML:s};nodes.stockHistorySelected={};},apiJson:async url=>{calls.push(url);return {from:midnight-364*D,to:midnight,points:[{day:midnight-2*D,qty:0},{day:midnight,qty:37}]}}});
 vm.runInContext(source,ctx);
 assert.equal(calls.length,0);
 await ctx.openAvailableStockHistory();
 assert.deepEqual(calls,['https://example.test/api/unified/available-stock-history?warehouse=loc-bay']);
 assert.match(nodes.stockHistoryBody.innerHTML,/2 из 365 дней/);
 assert.match(nodes.stockHistoryBody.innerHTML,/\+37 шт/);
 assert.match(nodes.stockHistoryBody.innerHTML,/<path d=" M[^L]+ M/);
 assert.match(nodes.stockHistorySelected.textContent,/01\.01\.2027.*37 шт/);
 ctx.chooseStockHistoryDay(363);assert.match(nodes.stockHistorySelected.textContent,/нет записи/);
 ctx.chooseStockHistoryDay(362);assert.match(nodes.stockHistorySelected.textContent,/0 шт/);
 assert.match(html,/id="productAvailableCard"[^>]+onclick="openAvailableStockHistory\(\)"/);
});
