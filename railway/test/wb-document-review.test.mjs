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
