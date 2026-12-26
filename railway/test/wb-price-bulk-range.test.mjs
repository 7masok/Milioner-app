import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import {PGlite} from '@electric-sql/pglite';
import {priceAds,priceReason} from '../src/wb-price-ads.js';
test('bulk range: one cabinet, only enabled bound rules, validates entire input and never calls WB',async()=>{
 const db=new PGlite();
 try{
  await db.exec('CREATE TABLE wb_price_snapshots(market text,payload jsonb,fetched_at bigint)');
  const prices=[42,43,44,45,46,47].map(id=>({remoteId:id,currency:id===47?'KZT':'RUB',price:350,priceMax:400,discount:20,finalPrice:280}));
  await db.query('INSERT INTO wb_price_snapshots VALUES($1,$2,$3)',['WB2',JSON.stringify({rows:prices}),Date.now()]);
  const svc=priceAds({db,api:async()=>assert.fail('extra WB call'),choices:async()=>assert.fail('campaign lookup'),states:async()=>assert.fail('status lookup')});
  await svc.records('WB2');
  for(const [m,n,cid,enabled,creating] of [['WB2',42,100,true,false],['WB2',43,101,true,false],['WB2',44,102,false,false],['WB2',45,null,true,true],['WB2',47,103,true,false],['WB',42,200,true,false],['WB2',99,104,true,false]])
    await db.query('INSERT INTO wb_price_ads(market,nm,cid,enabled,creating,lo,hi,discount_lo,discount_hi,running,bid,note,funding,retry) VALUES($1,$2,$3,$4,$5,30000,35000,0,1000,true,\'keep\',\'keep\',\'keep\',123)',[m,n,cid,enabled,creating]);
  let result;const save=(body,market='WB2')=>svc.handleBulk({params:{market},body},{json:x=>result=x});
  const body={remoteIds:['42','42',43,44,45,46,47,99],discountMin:0,discountMax:15.25,confirm:true};
  const before=await svc.records('WB2');
  for(const patch of [{discountMin:16},{discountMax:100},{discountMax:15.123},{discountMin:''},{confirm:false},{remoteIds:[42,null]},{remoteIds:[]}])await assert.rejects(save({...body,...patch}),{status:400});
  await assert.rejects(save(body,'Kaspi'),{status:400});
  assert.deepEqual(await svc.records('WB2'),before);
  await save(body);
  assert.deepEqual(result.applied.sort(),['42','43']);
  assert.deepEqual(result.skipped.map(r=>r.remoteId).sort(),['44','45','46','47','99']);
  const after=await svc.records('WB2');
  const byId=(rows,id)=>rows.find(r=>Number(r.nm)===id);
  for(const id of [42,43]){
   assert.deepEqual(byId(after,id),{...byId(before,id),lo:29663,hi:40000,discount_lo:0,discount_hi:1525,retry:0});
   assert.equal(priceReason(byId(after,id),prices.find(p=>p.remoteId===id),Date.now()),'Цена вне диапазона');
  }
  for(const id of [44,45,47,99])assert.deepEqual(byId(after,id),byId(before,id));
  assert.equal((await svc.records('WB'))[0].discount_hi,1000);
 }finally{await db.close();}
});
test('mass menu opens percentage sheet, sends exact selected IDs once, keeps failed selections and reports skipped',async()=>{
 const source=readFileSync(new URL('../../prices-v1.js',import.meta.url),'utf8');
 const html=readFileSync(new URL('../../index.html',import.meta.url),'utf8');
 assert.match(html,/id="priceBulkRange"[^>]*onclick="openPriceBulkRange\(\)"/);
 const els={priceBulkRangeFrom:{value:''},priceBulkRangeTo:{value:''},priceBulkRangeSave:{disabled:true},priceBulkRangeStatus:{isConnected:true}};
 const selection=new Set(['42','43','44']),calls=[];
 let sheet='',closed=0,release;
 const ctx={window:{},priceUi:{market:'WB2'},priceIsWbMarket:()=>true,marketLabel:x=>x,pEsc:x=>String(x),documentSelection:()=>[{id:'42',name:'A'},{id:'43',name:'B'}],showSheet:x=>sheet=x,
   document:{getElementById:id=>els[id]},MILLIONER_API:'',fetch:async(url,opt)=>{calls.push([url,JSON.parse(opt.body)]);await new Promise(r=>release=r);return {ok:true,json:async()=>({ok:true,applied:['42'],skipped:[{remoteId:'43',reason:'Нет диапазона'}]})}},
   priceSelection:()=>selection,bumpPriceEpoch(){},priceExpanded:null,paintPrices(){},closeModal(){closed++},setPriceStatus(){},priceErrorText:e=>e.message};
 vm.runInNewContext(source.slice(source.indexOf('let priceBulkRangeContext='),source.indexOf('window.openPriceBulkProtection=')),ctx);
 const w=ctx.window;w.openPriceBulkRange();assert.match(sheet,/Диапазон · WB2 · 2/);
 els.priceBulkRangeFrom.value='20';els.priceBulkRangeTo.value='10';await w.savePriceBulkRange();assert.equal(calls.length,0);
 els.priceBulkRangeFrom.value='0';els.priceBulkRangeTo.value='15.25';w.validatePriceBulkRange();assert.equal(els.priceBulkRangeSave.disabled,false);
 const pending=w.savePriceBulkRange();await w.savePriceBulkRange();assert.equal(calls.length,1);
 assert.deepEqual(calls[0],['/api/promotion/price-rule/WB2/bulk',{remoteIds:['42','43'],discountMin:0,discountMax:15.25,confirm:true}]);
 release();await pending;assert.deepEqual([...selection],['43','44']);assert.equal(closed,0);assert.match(els.priceBulkRangeStatus.innerHTML,/Сохранено: 1 из 2/);assert.match(els.priceBulkRangeStatus.innerHTML,/B · Нет диапазона/);
});
