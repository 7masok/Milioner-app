import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import {combineOrders,wb3OrderProduct} from '../src/wb3-order-model.js';
import {scopeValue} from '../src/unified-warehouse-model.js';
import {findWbOrderLinkRow,checkWb3ExistingSku} from '../src/wb-variants.js';
const html=readFileSync(new URL('../../index.html',import.meta.url),'utf8');
const native={orderId:'70101',entryId:'70101',market:'WB',sku:'Браслет белый Н',creationDate:123,rawJson:JSON.stringify({order:{rid:'unit',nmId:123,chrtId:456,skus:['barcode']}})};
const chosen={id:'p',name:'Браслет Н белый',wb:'Браслет Н белый',stock:37,wbIdentity:{nmId:123,chrtId:456}};
test('native FBS order keeps confirmed characteristic after rename; reused old article cannot steal it',()=>{
 const reused={id:'other',wb:native.sku,wbIdentity:{nmId:999,chrtId:888}};
 assert.equal(combineOrders([native],[],[chosen,reused])[0].productId,'p');
 assert.equal(wb3OrderProduct({sku:native.sku,raw_json:native.rawJson},[chosen,reused]).id,'p');
 assert.equal(wb3OrderProduct({sku:native.sku,raw_json:native.rawJson},[reused]),null);
 assert.equal(wb3OrderProduct({...native},[chosen,{...chosen,id:'duplicate'}]),null);
 assert.equal(wb3OrderProduct({...native},[{...chosen,wb:'',wbRelinkRequired:{oldSku:native.sku}}]),null);
});
test('WB3 data native order route and historical SRID lookup use exact database keys only',async()=>{
 const args=[];const db={query:async(sql,params)=>{args.push(params);return sql.includes('wb3_order_history')?{rowCount:1,rows:[{payload:{nmId:123,chrtId:456}}]}:{rowCount:0,rows:[]}}};
 assert.equal(await findWbOrderLinkRow(db,'WB','srid:a:b:a:b','WB3').then(x=>x.chrtId),456);
 assert.deepEqual(args,[['WB','srid:a:b:a:b'],['a:b']]);
 args.length=0;assert.equal(await findWbOrderLinkRow(db,'WB2','srid:a:b:a:b','WB3'),null);
 assert.equal(args.length,1);
 args.length=0;assert.equal(await findWbOrderLinkRow(db,'WB','srid:a:b:bad','WB3'),null);
 assert.equal(args.length,1);
});
test('same order and entry ID in WB1 and WB3 uses selected market, not the first record',()=>{
 const calls=[],ctx={state:{wbOrderFeed:[{market:'WB',orderId:'1',entryId:'1',sku:'foreign'},{market:'WB3',orderId:'1',entryId:'1',sku:'white-old'}]},openMarketplaceLink:(...x)=>calls.push(x),isWbMarket:m=>['WB','WB2','WB3'].includes(m),alert:()=>{}};
 vm.runInNewContext(html.split('\n').find(x=>x.startsWith('function openWbLink(')),ctx);
 ctx.openWbLink('1%3A1','WB3');assert.equal(calls[0][0],'WB3');assert.equal(calls[0][1],'white-old');
 ctx.openWbLink('1%3A1');assert.equal(calls.length,1);
});
test('explicit WB3 old order repairs current same-card link without old alias or stock change',()=>{
 const p={id:'inferno:p',wb3:'white-new',stock:37,wb3Identity:{nmId:123,chrtId:456},wb3Aliases:[]};
 const previous={market:'WB3',orderId:'1',entryId:'1',sku:'white-old'},foreign={market:'WB',orderId:'1',entryId:'1',sku:'white-old'};
 let saves=0,alerted=0;
 const ctx={window:{pendingResolvedWbLink:{pid:p.id,market:'WB3',vendorCode:'white-new',nmId:123,chrtId:456,barcode:'barcode',link:{market:'WB3',sku:'white-old',feedKey:'1:1'}}},prod:()=>p,marketplaceField:()=> 'wb3',requireWarehouseEditReady:()=>true,state:{products:[p],wbOrderFeed:[previous,foreign]},alert:()=>alerted++,save:()=>saves++,closeModal:()=>{},render:()=>{}};
 vm.createContext(ctx);for(const name of ['marketplaceSkuOwner','applyEditedMarketplaceSku','confirmResolvedWbOrderLink'])vm.runInContext(html.split('\n').find(x=>x.startsWith('function '+name+'(')),ctx);
 ctx.confirmResolvedWbOrderLink();assert.equal(saves,1);assert.equal(p.stock,37);assert.equal(p.wb3,'white-new');assert.deepEqual(p.wb3Aliases,[]);assert.equal(p.wbVariant.market,'WB3');assert.equal(previous.productId,p.id);assert.equal(foreign.productId,undefined);
 ctx.window.pendingResolvedWbLink={pid:p.id,market:'WB3',vendorCode:'different',nmId:999,chrtId:888,link:{market:'WB3',feedKey:'1:1'}};ctx.confirmResolvedWbOrderLink();assert.equal(alerted,1);assert.equal(saves,1);assert.equal(p.wb3,'white-new');
 ctx.window.pendingResolvedWbLink={pid:p.id,market:'WB3',vendorCode:'older-name',nmId:123,chrtId:456,link:{market:'WB3',feedKey:'1:1'}};ctx.confirmResolvedWbOrderLink();assert.equal(saves,2);assert.equal(p.wb3,'white-new');assert.equal(p.wbVariant.vendorCode,'white-new');
});

test('WB3 manual rename: fresh catalog proves local name is not a different card',()=>{
 const card={nmId:123,vendorCode:'white-old',sizes:[{chrtId:456,barcodes:['barcode']}]};
 const other={nmId:999,vendorCode:'other',sizes:[{chrtId:888,barcodes:['other-bc']}]};
 assert.deepEqual(checkWb3ExistingSku('white-new',[card,other],card,card.sizes[0]),{sku:'white-new',status:'absent'});
 assert.equal(checkWb3ExistingSku('white-old',[card,other],card,card.sizes[0]).status,'same');
 assert.equal(checkWb3ExistingSku('other',[card,other],card,card.sizes[0]).status,'conflict');
 assert.equal(checkWb3ExistingSku('other-bc',[card,other],card,card.sizes[0]).status,'conflict');
 assert.equal(checkWb3ExistingSku('shared',[{nmId:123,vendorCode:'shared',sizes:[card.sizes[0],{chrtId:777}]}],card,card.sizes[0]).status,'conflict');
});
test('WB3 historical order explicit confirmation restores same physical product despite local renamed article without identity',()=>{
 const p={id:'inferno:p',wb3:'white-new',stock:37,wb3Aliases:[]};
 const previous={market:'WB3',orderId:'1',entryId:'1',sku:''};
 let saves=0,alerts=0;
 const result={pid:p.id,market:'WB3',vendorCode:'white-old',nmId:123,chrtId:456,barcode:'barcode',existingSkuCheck:{sku:'white-new',status:'absent'},link:{market:'WB3',sku:'',displayArticle:'white-old',feedKey:'1:1'}};
 const ctx={window:{pendingResolvedWbLink:result},prod:()=>p,marketplaceField:()=> 'wb3',requireWarehouseEditReady:()=>true,state:{products:[p],wbOrderFeed:[previous]},alert:()=>alerts++,save:()=>saves++,closeModal:()=>{},render:()=>{}};
 vm.createContext(ctx);for(const name of ['marketplaceSkuOwner','applyEditedMarketplaceSku','confirmResolvedWbOrderLink'])vm.runInContext(html.split('\n').find(x=>x.startsWith('function '+name+'(')),ctx);
 for(const check of [{sku:'white-new',status:'conflict'},{sku:'stale',status:'absent'}]){
   ctx.window.pendingResolvedWbLink={...result,existingSkuCheck:check};ctx.confirmResolvedWbOrderLink();assert.equal(saves,0);
 }
 const other={id:'inferno:other',wb3:'other',wb3Identity:{nmId:123,chrtId:456}};ctx.state.products.push(other);
 ctx.window.pendingResolvedWbLink=result;ctx.confirmResolvedWbOrderLink();assert.equal(saves,0);ctx.state.products.pop();
 ctx.window.pendingResolvedWbLink=result;ctx.confirmResolvedWbOrderLink();assert.equal(saves,1);assert.equal(alerts,3);
 assert.equal(p.wb3,'white-old');assert.equal(p.stock,37);assert.deepEqual(Array.from(p.wb3HistoricalArticles),['white-new']);assert.equal(p.wbVariant.market,'WB3');assert.equal(previous.productId,p.id);
 const child={...p,id:'p',wb:p.wb3,wbVariant:{...p.wbVariant,market:'WB'}};
 for(const sku of ['white-new','white-old',''])assert.equal(wb3OrderProduct({sku,nmId:123,chrtId:456},[child]).id,'p');
 assert.equal(wb3OrderProduct({sku:'white-new',nmId:999,chrtId:888},[child]),null);
});

test('WB3 historical articles and identity markers survive warehouse roundtrip without becoming stock links',()=>{
 const original={id:'p',wb:'white-new',wbHistoricalArticles:['white-old'],wbIdentity:{nmId:123,chrtId:456},wbLinkRename:{oldArticles:['white-old'],currentSku:'white-new'},wbRelinkRequired:{oldSku:'old'}};
 const unified=scopeValue(original,true);
 assert.deepEqual(unified.wb3HistoricalArticles,['white-old']);assert.deepEqual(unified.wb3RelinkRequired,original.wbRelinkRequired);assert.equal(unified.wb3Aliases,undefined);
 assert.deepEqual(scopeValue(unified,false),original);
});
