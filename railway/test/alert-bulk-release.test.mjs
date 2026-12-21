import {readFileSync} from 'node:fs';
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
const read=name=>readFileSync(new URL('../../'+name,import.meta.url),'utf8');
const js=read('stock-alerts-rescue-v1.js'),html=read('index.html');
test('Отметить все, проверить весь список и перенести по старшинству партий одним сохранением',()=>{
 const purchases=[{productId:'a',qty:3,date:2},{productId:'a',qty:2,date:1,warehouseWrittenOffQty:1},{productId:'b',qty:2,date:1}];
 const rows=['a','b'].map((id,i)=>({p:{id,stock:0,name:id},warehouse:i?2:4}));
 const boxes=rows.map(({p})=>({dataset:{releaseId:p.id},parentElement:{nextElementSibling:{style:{},querySelector:()=>({value:2})}}}));
 let saves=0,logs=0,errors=[],ok=true;
 const controls={releaseAll:{},releaseSelected:{}};
 const ctx={state:{purchases},window:{},document:{querySelectorAll:()=>boxes,getElementById:id=>controls[id]},
 activeAlerts:()=>rows,serverReady:()=>true,requireWarehouseEditReady:()=>true,purchaseStatus:x=>x.status||'at_warehouse',
 id:()=>123,refreshProductAverageCost(){},log(){logs++},save(){saves++},render(){},closeModal(){},alert:m=>errors.push(m),confirm:()=>ok};
 vm.runInNewContext(html.split('\n').filter(l=>/^function (purchaseWarehouseQty|releaseWarehousePurchaseUnits)\(/.test(l)).join('\n')+'\n'+js.slice(js.indexOf('function releaseToolbar'),js.indexOf('function alertCard')),ctx);
 ctx.window.syncReleaseSelection(true);
 assert.equal(controls.releaseSelected.textContent,'Выставить (2)');
 rows[1].warehouse=1;
 ctx.window.submitAlertRelease();
 assert.match(errors[0],/от 1 до 1/);
 assert.equal(rows[0].p.stock,0);
 rows[1].warehouse=2;
 ok=false;
 ctx.window.submitAlertRelease();
 assert.equal(saves,0);
 ok=true;
 ctx.window.submitAlertRelease();
 assert.deepEqual(rows.map(r=>r.p.stock),[2,2]);
 assert.equal(saves,1);
 assert.equal(logs,2);
 assert.equal(purchases.find(r=>r.date===2&&!r.status).qty,2);
 assert.equal(purchases.filter(r=>r.status==='received').length,3);
});
