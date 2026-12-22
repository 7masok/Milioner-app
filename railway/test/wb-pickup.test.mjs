import test from 'node:test';
import assert from 'node:assert/strict';
import {pickupRows} from '../src/wb-pickup.js';
const now=Date.parse('2026-12-22T10:00Z');
const row={orderId:5,shkId:6,nmId:12,returnStatus:'Готов к выдаче',dstOfficeAddress:'Алматы',repaymentMethod:'Заберу из ПВЗ',expiredDt:'2026-12-25 10:00:00',returnType:'Отмена'};
test('Готовность ПВЗ, повтор, срок, завершение',()=>{
 const rows=pickupRows([row,row],now);
 assert.equal(rows.length,1);assert.equal(rows[0].canCollect,true);
 for(const status of ['В пути на ПВЗ','Не готов к выдаче','Выдан продавцу','Отменён','В пути'])assert.equal(pickupRows([{...row,returnStatus:status}],now)[0].canCollect,false);
 assert.equal(pickupRows([{...row,completedDt:'2026-12-20'}],now).length,0);
 assert.equal(pickupRows([row],now+5*86400000)[0].canCollect,false);
 assert.equal(pickupRows([{...row,repaymentMethod:'Курьером'}],now)[0].canCollect,false);
});
import {pickupReport} from '../src/wb-pickup.js';
import vm from 'node:vm';
import {readFileSync} from 'node:fs';
test('204 means no active returns, corrupt responses are not an empty list',async()=>{
 assert.deepEqual(await pickupReport(new Response(null,{status:204})),{report:[],count:0});
 await assert.rejects(pickupReport(new Response('')));
});
test('ПВЗ объединяет три кабинета, отделяет полученные и сохраняет доступ при ошибке',async()=>{
 const html=readFileSync(new URL('../../index.html',import.meta.url),'utf8'),root={isConnected:true};
 const ctx={stopKaspiReturnScan(){},stopWbReturnScan(){},showSheet(){},window:{warehouseScope:{enabled:true}},document:{getElementById:()=>root},MILLIONER_API:'',esc:String,returnMarketLabel:m=>m,fetch:async url=>{
 if(url.endsWith('WB2'))throw Error();
 return {ok:true,json:async()=>({ok:true,rows:url.endsWith('WB3')?[{article:'inferno',canCollect:true},{article:'picked',picked:123}]:[{article:'main',canCollect:false}]})}
 }};
 vm.runInNewContext(html.slice(html.indexOf('function pickupDate('),html.indexOf('let returnOrderMarket=')),ctx);
 await ctx.openWbPickup();
 assert.match(root.innerHTML,/inferno/);assert.match(root.innerHTML,/Не удалось загрузить/);assert.doesNotMatch(root.innerHTML,/picked|main/);
 for(const [pv,pattern] of [['t1',/main/],['t2',/picked/]]){await root.onclick({target:{closest:()=>({dataset:{pv}})}});assert.match(root.innerHTML,pattern)}
});
