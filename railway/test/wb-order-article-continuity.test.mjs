import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFileSync} from 'node:fs';
import {createWbOrderProductResolver} from '../src/wb-order-product.js';
import {ordersRouter} from '../src/orders.js';
import {pool} from '../src/db.js';
const old='Пустое сердце',current='Стикмэн Пустое сердце';
const p={id:'heart',name:current,wb:current,wb2:current,wbIdentity:{nmId:'111',chrtId:222},wb2Identity:{nmId:'333',chrtId:444,vendorCode:current}};
const row={market:'WB2',orderId:'6629016724',entryId:'6629016724',sku:old,raw_json:JSON.stringify({identity:{nmId:'333',chrtId:444,barcode:'555',article:old}})};
test('same verified WB2 characteristic resolves former and current seller articles without storing an alias',()=>{
 const resolve=createWbOrderProductResolver([p],'WB2');
 assert.deepEqual(resolve(row),{productId:'heart',linkSource:'wb-identity'});
 assert.deepEqual(resolve({...row,sku:current}),{productId:'heart',linkSource:'wb-identity'});
 assert.equal(createWbOrderProductResolver([p],'WB')(row),null);
 assert.equal(p.wb2Aliases,undefined);
});
test('a reused seller article cannot steal a previous order; conflicting identity and duplicate size stay unresolved',()=>{
 const other={id:'other',wb2:old,wb2Identity:{nmId:'987',chrtId:654}};
 assert.equal(createWbOrderProductResolver([p,other],'WB2')({...row,product_id:'other'}).productId,'heart');
 assert.equal(createWbOrderProductResolver([other],'WB2')(row),null);
 assert.equal(createWbOrderProductResolver([p,{...p,id:'dup',wb2:'duplicate'}],'WB2')(row),null);
 assert.equal(createWbOrderProductResolver([{...p,wbVariant:{market:'WB2',nmId:'999',chrtId:444}}],'WB2')(row),null);
 assert.equal(createWbOrderProductResolver([{...p,wb2:'',wb2RelinkRequired:{oldSku:old}}],'WB2')(row),null);
 assert.equal(createWbOrderProductResolver([p],'WB2')({...row,raw_json:{identity:{nmId:'333',chrtId:999}}}),null);
 assert.equal(createWbOrderProductResolver([p],'WB2')({...row,raw_json:{identity:{nmId:'333'}}}),null);
});
test('archive may resolve exact confirmed barcode but never guess from a shared card alone',()=>{
 const sized={...p,wb2:'555',wbVariant:{market:'WB2',nmId:'333',chrtId:444,barcode:'555'}};
 const r=createWbOrderProductResolver([sized],'WB2');
 assert.equal(r({sku:old,nmId:'333',barcode:'555'}).productId,'heart');
 assert.equal(r({sku:old,nmId:'333',barcode:'666'}),null);
 assert.equal(createWbOrderProductResolver([{id:'simple',wb2:'exact'}],'WB2')({sku:'exact'}).productId,'simple');
});
test('live orders endpoint resolves old WB2 articles and strips private raw order payload',async()=>{
 const handler=ordersRouter.stack.find(x=>x.route?.path==='/orders'&&x.route.methods.get).route.stack[0].handle,previous=pool.query;
 const order={...row,linkRaw:row.raw_json,productId:null};delete order.raw_json;
 const reused={id:'other',wb2:old,wb2Identity:{nmId:'987',chrtId:654}};
 pool.query=async(sql)=>{
  if(sql.includes('FROM marketplace_order_lines o'))return {rows:[{...order,productId:'other'}]};
  if(sql.includes('FROM warehouse_products'))return {rows:[p,reused].map(payload=>({payload}))};
  if(sql.includes('FROM warehouse_state'))return {rows:[{payload:'{}'}]};
  return {rows:[]};
 };
 try{let out;await handler({query:{market:'WB2'}},{json:x=>out=x},e=>{throw e});
  assert.equal(out.orders[0].productId,'heart');assert.equal(out.orders[0].wbLinkResolved,true);assert.equal(out.orders[0].linkSource,'wb-identity');assert.equal(out.orders[0].sku,old);assert.equal(out.orders[0].linkRaw,undefined);
 }finally{pool.query=previous}
});
test('authoritative WB2 mismatch clears stale browser matches rather than re-linking by seller article',()=>{
 const lines=readFileSync(new URL('../../index.html',import.meta.url),'utf8').split('\n');
 const ctx={state:{products:[{id:'wrong',wb2:old},{id:'heart',wb2:current}]},marketplaceField:()=> 'wb2',prod:id=>ctx.state.products.find(x=>x.id===id),toTimestamp:x=>x,isPendingMarketplaceLine:()=>false,marketplaceOrderKey:o=>o.orderId};
 vm.runInNewContext(lines.find(x=>x.startsWith('function normalizeServerFeed('))+'\n'+lines.find(x=>x.startsWith('function mergeOrderFeeds(')),ctx);
 const local={...row,productId:'wrong'},valid={...row,productId:'heart',wbLinkResolved:true},blocked={...valid,productId:null};
 const normalized=ctx.normalizeServerFeed([blocked],'WB2');
 assert.equal(normalized[0].productId,null);
 assert.equal(ctx.mergeOrderFeeds([local],normalized,'WB2')[0].productId,null);
 assert.equal(ctx.mergeOrderFeeds([local],ctx.normalizeServerFeed([valid],'WB2'),'WB2')[0].productId,'heart');
});
