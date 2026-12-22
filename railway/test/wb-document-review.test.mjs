import test from 'node:test';
import assert from 'node:assert/strict';
import {classify,review,applyReviewed} from '../src/wb-document-review.js';
const card={nmID:1,vendorCode:'cat',title:'Кот',brand:'',description:'test',dimensions:{length:10,width:5,height:1,weightBrutto:0.1},kizMarked:false,characteristics:[],sizes:[{chrtID:123,skus:['10']}],documents:{items:[],excludeDocuments:false}};
test('Skip existing documents and missing status',()=>{
 for(const documents of [null,{}, {items:[{}],excludeDocuments:false},{items:[],excludeDocuments:true}])assert.notEqual(classify({...card,documents}),'candidate');
});
test('Stop on concurrent edits and verify WB result',async()=>{
 const c=structuredClone(card);let writes=0;
 const call=async(path,body)=>{
 if(path==='cards/update'){writes++;assert.deepEqual(body[0].sizes[0].skus,['10']);c.documents=body[0].documents;return {}}
 return {cards:[c],cursor:{total:1}};
 };
 const rows=await review(call);
 c.documents.items.push({id:5});
 await assert.rejects(applyReviewed(call,rows));assert.equal(writes,0);
 c.documents.items=[];
 assert.deepEqual(await applyReviewed(call,rows),[{nmID:1,verified:true}]);
 assert.equal(writes,1);
});

import {runBatch} from '../src/wb-doc-once.js';
test('Разовая отметка после подтверждения продавца, сначала одна, пропустить вложения и иные ошибки',async()=>{
 const cards=[1,2,3,4,5].map(nmID=>({...structuredClone(card),nmID,documents:{excludeDocuments:false,issues:[{code:'document_missing'}]}}));
 cards[2].documents.items=[{id:1}];cards[3].documents.issues=[{code:'unknown'}];cards[4].documents.excludeDocuments=true;
 const batches=[];
 const call=async(path,body)=>{
 if(path!=='cards/update')return {cards:structuredClone(cards),cursor:{total:5}};
 batches.push(body.length);
 for(const c of body)cards[c.nmID-1].documents=c.documents;
 };
 assert.equal(await runBatch(call,5,()=>{},async()=>{}),2);
 assert.deepEqual(batches,[1,1]);
 assert.equal(cards[2].documents.items.length,1);
});
test('Остановка при изменении полей после первой отправки',async()=>{
 let writes=0;
 const cards=[structuredClone(card),{...structuredClone(card),nmID:2}];
 await assert.rejects(runBatch(async path=>{
 if(path==='cards/update'){writes++;cards[0].title='changed';return}
 return {cards:structuredClone(cards),cursor:{total:2}};
 },2,()=>{},async()=>{}),/Card changed/);
 assert.equal(writes,1);
});
test('WB может менять порядок, но значения должны сохраниться',async()=>{
 for(const edit of [false,true]){
  const c={...structuredClone(card),characteristics:[{id:2,value:['red']},{id:1,value:3}]};
  const promise=runBatch(async path=>{
   if(path==='cards/update'){c.characteristics.reverse();if(edit)c.characteristics[0].value=5;c.documents.excludeDocuments=true;return}
   return {cards:[structuredClone(c)],cursor:{total:1}};
  },1,()=>{},async()=>{});
  if(edit)await assert.rejects(promise,/Card changed/);else assert.equal(await promise,1);
 }
});
import {oneCard} from '../src/wb-doc-once.js';
test('Котики WB1 — одна запись, пропуск похожего артикула, дублей и вложений',async()=>{
 const c={...structuredClone(card),vendorCode:'Котики',documents:{excludeDocuments:false}};
 const cards=[{...c,nmID:2,vendorCode:'Котики серебро'},c];
 let writes=0;
 const go=()=>oneCard(async(path,body)=>{
  if(path!=='cards/update')return {cards:structuredClone(cards)};
  assert.deepEqual(body.map(x=>x.nmID),[1]);writes++;c.documents=body[0].documents;
 },()=>{},async()=>{});
 cards.push({...c,nmID:3});await assert.rejects(go(),/unique/);cards.pop();
 c.documents.items=[{id:5}];await assert.rejects(go(),/eligible/);delete c.documents.items;
 assert.equal(await go(),1);assert.equal(await go(),0);assert.equal(writes,1);
});

import {documentIds,processSelection,registerDocuments} from '../src/wb-documents-bulk.js';
import {scopeValue} from '../src/unified-warehouse-model.js';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
test('Выборка, готовая отметка, вложение, пропуск, контроль партии',async()=>{
 const cards=Array.from({length:7},(_,i)=>({...structuredClone(card),nmID:i+1}));
 cards[1].documents.excludeDocuments=true;cards[2].documents.items=[{id:1}];
 const job={already:[],sent:[],verified:[],skipped:[]},updates=[];
 const call=async(path,body)=>{
  if(path==='cards/update'){
   updates.push(body.map(c=>c.nmID));
   for(const c of body)cards[c.nmID-1].documents=c.documents;
   return {};
  }
  return {cards:structuredClone(cards),cursor:{total:cards.length}};
 };
 await processSelection(call,documentIds(['1','1','2','3','5','7','8']),job,async()=>{});
 assert.deepEqual(updates,[[1],[5,7]]);assert.deepEqual(job.verified,[1,5,7]);assert.deepEqual(job.already,[2]);
 assert.deepEqual(job.skipped.map(s=>s.nm),[3,8]);assert.equal(documentIds(['0']),null);
 cards[0].documents.excludeDocuments=false;cards[4].documents.excludeDocuments=false;
 const failed={already:[],sent:[],verified:[],skipped:[]};
 await assert.rejects(processSelection(call,[1,5],failed,async()=>{cards[0].title='changed'}),/changed/);
 assert.deepEqual(failed.sent,[1]);
});
test('Кабинет WB3 сохраняет метку при маршрутизации. Запуск требует явного подтверждения',()=>{
 const data=scopeValue({market:'WB3',accountLabel:'WB3',remoteIds:['12']},false);
 assert.equal(data.market,'WB');assert.equal(data.accountLabel,'WB3');
 let handler;registerDocuments({post(...args){handler=args.at(-1)}});
 const res={status(code){assert.equal(code,400);return this},json(data){assert.equal(data.ok,false)}};
 handler({body:{market:'WB',accountLabel:'WB1',action:'start',remoteIds:['1']}},res);
 handler({body:{market:'WB2',accountLabel:'WB1',action:'status'}},res);
});
test('Видимый выбор учитывает поиск, скрытие, ошибки и кабинет',()=>{
 const source=readFileSync(new URL('../../prices-v1.js',import.meta.url),'utf8');
 const ctx={window:{},KEY:'fixture',localStorage:{getItem:()=>null},document:{getElementById:()=>null,querySelectorAll:()=>[]}};
 vm.runInNewContext(source.replace(/\}\)\(\);\s*$/,`window.select=(market,rows)=>{
 priceUi.market=market;priceUi.q='кот';priceCache.set(market,{rows});
 priceSelected[market]=new Set(['1','2','3','4','5']);
 priceUi.hidden[market]=[priceRowKey(rows[1])];
 return documentSelection().map(x=>x.id).join(',')};})();`),ctx);
 for(const market of ['WB','WB2','WB3']){
 const rows=Array.from({length:6},(_,i)=>({remoteId:String(i+1),market,name:'Кот'}));
 rows[2].error='missing';rows[3].name='Дом';rows[4].market='Kaspi';
 assert.equal(ctx.window.select(market,rows),'1');
 }
});
