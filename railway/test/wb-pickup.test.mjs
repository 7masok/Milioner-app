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
