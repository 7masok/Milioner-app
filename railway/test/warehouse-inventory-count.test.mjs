import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFileSync} from 'node:fs';
import {stockLedgerViolation} from '../src/warehouse-ledger.js';

const html=readFileSync(new URL('../../index.html',import.meta.url),'utf8');
const script=readFileSync(new URL('../../purchase-arrival-sort-v1.js',import.meta.url),'utf8');
const lines=['purchaseStatus','purchaseWarehouseQty','purchaseAtWarehouseQty','captureMovementBalance','inventoryReservationNote','inventoryForm','syncInventoryFields','doInventory','movementIsStockAdjustment'];
const cost=html.slice(html.indexOf('function purchaseDisplayUnitCost('),html.indexOf('function productCardUnitCost('));

function fixture(){
 const product={id:'coffee',name:'Кофейные зёрна',stock:0,cost:70};
 const purchases=[{id:'a',productId:product.id,status:'at_warehouse',qty:5,remainingQty:0,unitCost:100,warehouseReceivedAt:1},
  {id:'b',productId:product.id,status:'at_warehouse',qty:3,remainingQty:0,unitCost:180,warehouseReceivedAt:2}];
 const state={products:[product],purchases,movements:[],reservations:[
  {id:'r',active:true,source:'FBO',productId:product.id,warehouseQty:4,warehouseLots:[{purchaseId:'a',qty:4}]}]};
 const fields={inventoryCountScope:{value:'at_warehouse'},ip:{value:product.id},iq:{value:'8'},icost:{value:'130'}};
 const alerts=[];let seq=0,saves=0,sheet='';
 const ctx={state,window:{},document:{getElementById:key=>fields[key]},prod:key=>state.products.find(p=>p.id===key),stockProducts:()=>state.products,
  isBundleProduct:p=>p?.kind==='bundle',reserved:()=>0,esc:String,id:()=>String(++seq),alert:s=>alerts.push(s),save:()=>saves++,closeModal(){},render(){},requireWarehouseEditReady:()=>true,
  showSheet(html){sheet=html},log(type,productId,qty,extra){const movement={id:ctx.id(),date:Date.now(),type,productId,qty,extra};state.movements.unshift(movement);return movement;}};
 vm.createContext(ctx);
 vm.runInContext(['stockProductPickerName',...lines].map(name=>html.split('\n').find(line=>line.startsWith('function '+name+'('))).join('\n')+'\n'+cost+
  '\nfunction applyInventoryCount(){throw Error("sale count called")}\nfunction sizeInventoryForm(){}\nlet sizeInventorySession=null;',ctx);
 vm.runInContext(script.slice(script.indexOf("if(typeof inventoryForm==="),script.indexOf("if(document.readyState===")),ctx);
 return {ctx,state,product,fields,alerts,get saves(){return saves},get sheet(){return sheet}};
}
test('warehouse-only product opens at its actual warehouse balance and adds an audited warehouse lot',()=>{
 const f=fixture(),before=structuredClone(f.state);
 const form=f.ctx.inventoryForm(f.product.id);
 assert.match(form,/value="at_warehouse" selected/);
 assert.match(form,/id="iq"[^>]+value="8"/);
 assert.match(form,/id="icost"[^>]+value="130"/);
 f.fields.iq.value='11';f.ctx.doInventory();
 const [lot]=f.state.purchases,[move]=f.state.movements;
 assert.equal(f.saves,1);assert.equal(lot.qty,3);assert.equal(lot.remainingQty,0);assert.equal(lot.status,'at_warehouse');
 assert.equal(move.type,'инвентаризация');assert.equal(move.stockScope,'at_warehouse');
 assert.equal(f.ctx.movementIsStockAdjustment(move),false);
 assert.deepEqual(f.state.products,before.products);assert.deepEqual(structuredClone(f.state.purchases.slice(1)),before.purchases);
 assert.equal(stockLedgerViolation(before,f.state),null);
 const bad=structuredClone(f.state);bad.purchases[0].unitCost=1;
 assert.equal(stockLedgerViolation(before,bad).reason,'invalid-warehouse-inventory');
});
test('warehouse shortage uses unreserved units across lots and rejects a count below FBO reserve',()=>{
 const f=fixture(),before=structuredClone(f.state);
 f.ctx.inventoryForm(f.product.id,'at_warehouse');
 f.fields.iq.value='3';f.ctx.doInventory();
 assert.equal(f.saves,0);assert.match(f.alerts.at(-1),/FBO 4/);assert.deepEqual(structuredClone(f.state),before);
 f.fields.iq.value='5';f.ctx.doInventory();
 assert.equal(f.saves,1);assert.equal(f.state.purchases[0].warehouseWrittenOffQty,1);assert.equal(f.state.purchases[1].warehouseWrittenOffQty,2);
 assert.deepEqual(f.state.reservations,before.reservations);assert.deepEqual(f.state.products,before.products);
 assert.equal(f.state.movements[0].stockBalance.after,5);assert.equal(stockLedgerViolation(before,f.state),null);
});
test('stale warehouse count requires reopening the form before writing',()=>{
 const f=fixture();f.ctx.inventoryForm(f.product.id);
 f.state.purchases[0].qty=6;f.fields.iq.value='10';f.ctx.doInventory();
 assert.match(f.alerts.at(-1),/Склад изменился/);assert.equal(f.saves,0);
});

test('an exact warehouse count records history without a false movement, purchase or stock change',()=>{
 const f=fixture(),before=structuredClone(f.state);
 const recorded=[];f.ctx.window.recordWarehouseCountMatch=(p,qty)=>recorded.push([p.id,qty]);
 f.ctx.inventoryForm(f.product.id,'at_warehouse');
 f.ctx.doInventory(false);
 assert.deepEqual(recorded,[['coffee',8]]);
 assert.deepEqual(f.state,before);assert.equal(f.saves,1);
 assert.equal(stockLedgerViolation(before,f.state),null);
});

test('correcting a warehouse writeoff restores only actual warehouse stock while retaining original movement and lot allocations',()=>{
 const f=fixture();
 f.ctx.inventoryForm(f.product.id,'at_warehouse');
 f.fields.iq.value='5';f.ctx.doInventory();
 const original=structuredClone(f.state.movements[0]),before=structuredClone(f.state);
 // Existing history is immutable; separate authenticated correction is possible.
 assert.equal(f.ctx.movementIsStockAdjustment(original),false);
 assert.equal(f.ctx.window.canCorrectWarehouseMovement(original),true);
 f.ctx.window.openWarehouseMovementCorrection(original.id);
 assert.match(f.sheet,/Исправить списание/);
 assert.match(f.sheet,/Сейчас на складе: <b>5 шт/);
 assert.match(f.sheet,/id="warehouseCorrectionQty"[^>]+value="5"/);
 assert.match(f.sheet,/id="warehouseCorrectionCost"[^>]+value="153.33"/);
 f.fields.warehouseCorrectionQty={value:'8'};f.fields.warehouseCorrectionCost={value:'153.33'};
 f.ctx.window.saveWarehouseMovementCorrection();
 assert.equal(f.saves,2);assert.equal(f.state.products[0].stock,0);
 assert.deepEqual(structuredClone(f.state.movements[1]),original);
 assert.equal(f.state.movements[0].correctsMovementId,original.id);
 assert.equal(f.state.movements[0].stockScope,'at_warehouse');
 assert.equal(f.state.movements[0].qty,3);
 assert.equal(f.state.purchases[0].status,'at_warehouse');
 assert.equal(f.state.purchases[0].qty,3);
 assert.deepEqual(structuredClone(f.state.purchases.slice(1)),before.purchases);
 assert.equal(stockLedgerViolation(before,f.state),null);
});
test('warehouse movement correction rejects stale balances and cannot write below FBO reservations',()=>{
 const f=fixture();
 f.ctx.inventoryForm(f.product.id,'at_warehouse');f.fields.iq.value='5';f.ctx.doInventory();
 const original=f.state.movements[0];
 f.ctx.window.openWarehouseMovementCorrection(original.id);
 f.fields.warehouseCorrectionQty={value:'3'};f.fields.warehouseCorrectionCost={value:'100'};
 const before=structuredClone(f.state);f.ctx.window.saveWarehouseMovementCorrection();
 assert.match(f.alerts.at(-1),/FBO 4/);assert.deepEqual(structuredClone(f.state),before);
 f.state.purchases[0].qty+=1;f.fields.warehouseCorrectionQty.value='8';f.ctx.window.saveWarehouseMovementCorrection();
 assert.match(f.alerts.at(-1),/Склад изменился/);assert.equal(f.saves,1);
});

test('explicit sale recount stays in sale even if sellable stock is zero and warehouse has stock',()=>{
 const f=fixture();f.state.purchases[0].qty=147;
 const form=f.ctx.inventoryForm(f.product.id,'sale');
 assert.match(form,/value="sale" selected/);
 assert.match(form,/id="iq"[^>]+value="0"/);
 assert.doesNotMatch(form,/value="at_warehouse" selected/);
});
