import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { linkFingerprint, validateWbLink, applyLinkObservation, staleWbLinkRestored, preserveWbValidation } from '../src/wb-link-validation.js';

const cards=[{vendorCode:'Сто признаний платина',nmId:10,sizes:[{chrtId:20,barcodes:['2049533372954']}]}];
test('old article cannot be rescued by a retained barcode alias',()=>{
  const p={wb:'Я тебя люблю п',wbAliases:['2049533372954'],stock:100};
  const result=validateWbLink(p,'wb',cards);
  assert.equal(result.valid,false);
  applyLinkObservation(p,'wb',result,123);
  assert.equal(p.wb,'');assert.deepEqual(p.wbAliases,[]);assert.equal(p.stock,100);
  assert.equal(p.wbRelinkRequired.oldSku,'Я тебя люблю п');
});
test('same characteristic with changed seller article must be relinked',()=>{
  const p={wb:'2049533372954',wbVariant:{market:'WB',vendorCode:'Я тебя люблю п',chrtId:20}};
  const result=validateWbLink(p,'wb',cards);
  assert.equal(result.valid,false);assert.equal(result.currentSku,'Сто признаний платина');
});
test('unchanged article establishes stable identity, same-card rename follows it',()=>{
  const p={wb:cards[0].vendorCode};
  applyLinkObservation(p,'wb',validateWbLink(p,'wb',cards),1);
  assert.equal(p.wbIdentity.chrtId,20);
  const result=validateWbLink(p,'wb',[{...cards[0],vendorCode:'Новый артикул'}]);
  assert.equal(result.valid,true);assert.equal(result.rename.nextSku,'Новый артикул');
  applyLinkObservation(p,'wb',result,2);
  assert.equal(p.wb,'Новый артикул');assert.equal(p.wbIdentity.chrtId,20);
});
test('invalidation leaves the other shop and historical inventory untouched',()=>{
  const p={wb:'old',wb2:'other',stock:100,wbVariant:{market:'WB2',chrtId:77}};
  applyLinkObservation(p,'wb',{valid:false,oldSku:'old',reason:'seller-article-not-found'},1);
  assert.equal(p.wb2,'other');assert.equal(p.wbVariant.chrtId,77);assert.equal(p.stock,100);
});
test('old browser cannot restore the invalid article; explicit new article is allowed',()=>{
  const previous={products:[{id:'p',wb:'',wbRelinkRequired:{oldSku:'old'}}]};
  assert.ok(staleWbLinkRestored(previous,{products:[{id:'p',wb:'old'}]}));
  assert.equal(staleWbLinkRestored(previous,{products:[{id:'p',wb:'new'}]}),null);
});
test('conflict merge keeps unlinking even if another field was edited locally',()=>{
  const html=readFileSync(new URL('../../index.html',import.meta.url),'utf8');
  const context={};vm.runInNewContext(html.split('\n').find(l=>l.startsWith('function mergeWbLinkInvalidations(')),context);
  const products=[{id:'p',wb:'old',wbAliases:['barcode'],name:'Edited locally',stock:100}];
  context.mergeWbLinkInvalidations([{id:'p',wb:'',wbRelinkRequired:{oldSku:'old'}}],products);
  assert.equal(products[0].wb,'');assert.equal(products[0].name,'Edited locally');assert.equal(products[0].stock,100);
});
test('an old client cannot erase validation metadata or restore barcode aliases',()=>{
  const previous={products:[{id:'p',wb:'',wbRelinkRequired:{oldSku:'old'},wb2:'other',wb2Identity:{vendorCode:'other',chrtId:9}}]};
  const next={products:[{id:'p',wb:'',wbAliases:['old-barcode'],wb2:'other',stock:100}]};
  preserveWbValidation(previous,next);
  assert.deepEqual(next.products[0].wbAliases,[]);
  assert.equal(next.products[0].wbRelinkRequired.oldSku,'old');
  assert.equal(next.products[0].wb2Identity.chrtId,9);
});
test('catalog failure never reaches the unlink transaction',async()=>{
  const source=readFileSync(new URL('../src/wb-stock-sync.js',import.meta.url),'utf8');
  let mutations=0;
  const ctx={config:{},pool:{query:async()=>({rows:[{payload:JSON.stringify({products:[{id:'p',wb:'old'}]})}]})},credentialFor:async()=> 'test',transaction:async()=>{mutations++;},setTimeout,clearTimeout,AbortController,fetch:async()=>({ok:false,status:429,text:async()=>'{"message":"rate limited"}'})};
  vm.createContext(ctx);vm.runInContext(source.replace(/^import .*;\r?\n/gm,'').replace(/export /g,'')+'\nthis.validate=validateWbStockLinks;',ctx);
  await assert.rejects(()=>ctx.validate('WB'),/429/);assert.equal(mutations,0);
});
test('manual order relinking saves current article and retains historical order alias',()=>{
  const html=readFileSync(new URL('../../index.html',import.meta.url),'utf8');
  const p={id:'p',wb:'',stock:100,wbRelinkRequired:{oldSku:'old'}};
  let saves=0;
  const ctx={window:{pendingResolvedWbLink:{pid:'p',market:'WB',vendorCode:'Сто признаний платина',nmId:10,chrtId:20,barcode:'2049533372954',multipleSizes:false,link:{sku:'old',feedKey:'1:1'}}},prod:()=>p,marketplaceField:()=> 'wb',isWbMarket:()=>true,requireWarehouseEditReady:()=>true,state:{products:[p],wbOrderFeed:[{market:'WB',sku:'old'}]},alert:()=>{},applyMarketplaceTransitions:()=>{},save:()=>saves++,closeModal:()=>{},render:()=>{}};
  vm.createContext(ctx);
  for(const name of ['marketplaceSkuOwner','applyEditedMarketplaceSku','attachMarketplaceSku','confirmResolvedWbOrderLink'])vm.runInContext(html.split('\n').find(l=>l.startsWith('function '+name+'(')),ctx);
  ctx.confirmResolvedWbOrderLink();
  assert.equal(p.wb,'Сто признаний платина');assert.equal(p.stock,100);assert.equal(saves,1);
  assert.ok(p.wbAliases.includes('old'));assert.equal(p.wbRelinkRequired,undefined);
  assert.equal(ctx.state.wbOrderFeed[0].productId,'p');
  assert.equal(validateWbLink(p,'wb',cards).valid,true);
  assert.equal(staleWbLinkRestored({products:[{id:'p',wbRelinkRequired:{oldSku:'old'}}]},{products:[p]}),null);
});

test('verified same-card rename safely changes article and preserves stable identity',()=>{
 const p={id:'p',wb:'old',wbAliases:['old','2049533372954'],stock:100,wb2:'other',wbIdentity:{vendorCode:'old',nmId:10,chrtId:20}};
 const observation=validateWbLink(p,'wb',cards);
 assert.equal(observation.valid,true);assert.equal(observation.rename.nextSku,cards[0].vendorCode);
 applyLinkObservation(p,'wb',observation,123);
 assert.equal(p.wb,cards[0].vendorCode);assert.equal(p.wbIdentity.nmId,10);assert.equal(p.wbRelinkRequired,undefined);
 assert.deepEqual(p.wbAliases,['2049533372954']);assert.equal(p.stock,100);assert.equal(p.wb2,'other');
 assert.deepEqual(p.wbLinkRename.oldSkus,['old']);
 const moved={wb:'old',wbIdentity:{vendorCode:'old',nmId:999,chrtId:20}};
 assert.equal(validateWbLink(moved,'wb',cards).valid,false);
 assert.equal(validateWbLink(moved,'wb',cards).previousIdentity,undefined);
});
test('barcode-linked variant retains barcode, characteristic and observation when article alone changes',()=>{
 const p={wb2:'2049533372954',wb2Identity:{vendorCode:'old',nmId:10,chrtId:20},
 wbVariant:{market:'WB2',vendorCode:'old',nmId:10,chrtId:20,barcode:'2049533372954',stockObservation:{amount:2}}};
 let result=validateWbLink(p,'wb2',cards);
 assert.equal(result.valid,true);assert.equal(result.rename.nextSku,p.wb2);
 applyLinkObservation(p,'wb2',result,123);
 assert.equal(p.wb2,'2049533372954');assert.equal(p.wbVariant.vendorCode,cards[0].vendorCode);
 assert.equal(p.wbVariant.stockObservation.amount,2);assert.equal(p.wbVariant.chrtId,20);
 assert.equal(validateWbLink(p,'wb2',cards).rename,undefined);
});
test('duplicate current article or characteristic cannot be auto-renamed',()=>{
 const p={wb:'old',wbIdentity:{vendorCode:'old',nmId:10,chrtId:20}};
 assert.equal(validateWbLink(p,'wb',[...cards,{...cards[0],nmId:11,sizes:[{chrtId:21,barcodes:['other']}]}]).valid,false);
 assert.equal(validateWbLink(p,'wb',[...cards,{...cards[0],nmId:11,vendorCode:'different'}]).valid,false);
});
test('old client cannot revert verified rename; browser merge retains unrelated edits',()=>{
 const original={id:'p',wb:'old',wbAliases:['2049533372954'],wbIdentity:{vendorCode:'old',nmId:10,chrtId:20}};
 const remote=structuredClone(original);applyLinkObservation(remote,'wb',validateWbLink(remote,'wb',cards),123);
 const previous={products:[remote]},local={products:[{...original,name:'Edited'}]};
 assert.ok(staleWbLinkRestored(previous,local));
 const html=readFileSync(new URL('../../index.html',import.meta.url),'utf8');
 const ctx={};vm.runInNewContext(html.split('\n').find(l=>l.startsWith('function mergeWbLinkInvalidations(')),ctx);
 ctx.mergeWbLinkInvalidations(previous.products,local.products);
 assert.equal(local.products[0].wb,cards[0].vendorCode);assert.equal(local.products[0].name,'Edited');
 assert.equal(staleWbLinkRestored(previous,local),null);
 preserveWbValidation(previous,local);
 assert.equal(local.products[0].wbIdentity.nmId,10);assert.equal(local.products[0].wbLinkRename.currentSku,cards[0].vendorCode);
});

test('catalog rename commits current SKU without stealing a conflicting database link',async()=>{
 const source=readFileSync(new URL('../src/wb-stock-sync.js',import.meta.url),'utf8');
 async function fixture(conflict){
  const product={id:'a',wb:'old',wbAliases:['2049533372954'],stock:19,wbIdentity:{vendorCode:'old',nmId:10,chrtId:20}};
  const state={products:[product]},queryLog=[];
  const client={query:async(sql,args)=>{
   queryLog.push({sql,args});
   if(sql.includes('FOR UPDATE'))return {rowCount:1,rows:[{payload:JSON.stringify(state),revision:1}]};
   if(sql.includes('INSERT INTO product_links'))return {rowCount:conflict?0:1};
   return {rowCount:1,rows:[]};
  }};
  let persisted;
  const ctx={config:{},pool:{query:async()=>({rows:[{payload:JSON.stringify(state)}]})},
   credentialFor:async()=> 'test',transaction:fn=>fn(client),
   documentStatus:()=> 'unknown',normalizeWbCard:()=>cards[0],wbCardGroupCard:()=>cards[0],
   saveWbCardGroupSnapshot:async()=>{},hydrateWarehouseProducts:async(_,data)=>data,
   persistWarehouseProducts:async(_,products)=>{persisted=structuredClone(products)},
   legacyCompatibleWarehousePayload:async(_,payload)=>payload,pruneWarehouseBackups:async()=>{},warehousePayloadForStorage:x=>x,
   linkFingerprint,validateWbLink,applyLinkObservation,
   setTimeout,clearTimeout,AbortController,console:{info(){},warn(){}},
   fetch:async()=>({ok:true,text:async()=>JSON.stringify({cards:[{nmID:10}]})})};
  vm.createContext(ctx);vm.runInContext(source.replace(/^import .*;\r?\n/gm,'').replace(/export /g,'')+'\nthis.validate=validateWbStockLinks;',ctx);
  const result=await ctx.validate('WB');return {result,queryLog,product:persisted[0]};
 }
 const success=await fixture(false);
 assert.equal(success.result.detached,0);assert.equal(success.product.wb,cards[0].vendorCode);assert.equal(success.product.stock,19);
 assert.ok(success.queryLog.some(row=>row.sql.includes('DELETE FROM product_links')&&row.args[2]==='old'));
 assert.ok(!success.queryLog.some(row=>row.sql.includes('DELETE FROM product_links')&&row.args.length===2));
 const blocked=await fixture(true);
 assert.equal(blocked.result.detached,1);assert.equal(blocked.product.wb,'');assert.equal(blocked.product.stock,19);
 assert.equal(blocked.product.wbRelinkRequired.previousIdentity.nmId,10);
});
