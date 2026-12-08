import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFileSync} from 'node:fs';
import {stockLedgerViolation} from '../src/warehouse-ledger.js';

const html=readFileSync(new URL('../../index.html',import.meta.url),'utf8');
const functionBlock=name=>new RegExp('^function '+name+'\\(.*?(?=\\n(?:function |const |let |class |</script>))','ms').exec(html)?.[0];

function fixture(){
 const lot={id:'lot',shipmentId:'fixture-a',productId:'p',qty:12,buyTotal:1200,unitCost:100,delivery:300,landedUnitCost:125,amantransTrack:'test',amantransOrderId:'carrier',status:'at_warehouse',workflowStageId:'border',workflowStageAt:120,orderedAt:40,forwarderReceivedAt:100,receiptRecordedAt:200,warehouseReceivedAt:190,receivedAt:0,remainingQty:0};
 const state={settings:{purchaseWorkflow:[{id:'cart',name:'Корзина'},{id:'paid',name:'Оплачено'},{id:'departed',name:'Выехало'},{id:'delivery_warehouse',name:'Склад доставки',amantransStatus:'CHINA'},{id:'border',name:'Граница',amantransStatus:'ON_BORDER'},{id:'branch',name:'Филиал',amantransStatus:'SUB_FILIAL'},{id:'arrived',name:'Поступило ко мне'}]},purchases:[lot,{...lot,id:'other',shipmentId:'fixture-b'}],products:[{id:'p',stock:4}],reservations:[],sales:[],movements:[]};
 const fields={receivePurchaseDelivery:{value:'300'},receivePurchaseDate:{value:'2026-12-08'}};
 const alerts=[],carrier={id:'carrier',label:'В филиале',status:'SUB_FILIAL',fetchedAt:300};
 const expected={stage:'branch',carrier:'SUB_FILIAL',order:'carrier'};
 let markup='',saves=0;
 const ctx={state,document:{getElementById:id=>fields[id]},showSheet:s=>markup=s,requireWarehouseEditReady:()=>true,alert:s=>alerts.push(s),render(){},closeModal(){},save(){saves++},esc:String,localDateStart:()=>123456,window:{amanPurchaseReceiptUndoStage:async()=>({...carrier})}};
 vm.createContext(ctx);
 const defs=['purchaseStatus','purchaseWorkflow','purchaseWorkflowStage','purchaseWorkflowPhase','isRealPurchase','purchaseWarehouseQty','purchaseShipmentRows','openPurchaseShipment','receivePurchaseShipment'].map(functionBlock);
 const local=html.slice(html.indexOf('function purchaseReceiptUndoBlock('),html.indexOf('function quickEditPurchaseBatch('));
 ctx.purchaseShipmentStage=rows=>rows[0].status;
 ctx.purchaseShipmentTotals=()=>({buy:1200,qty:12,delivery:300});
 ctx.productNameById=()=> 'Брелок';
 ctx.fmt=String;
 assert.ok(defs.every(Boolean));
 vm.runInContext([...defs,'function purchaseSharedDeliveryButton(){return ""}',local].join('\n'),ctx);
 return{ctx,lot,state,alerts,fields,carrier,expected,get markup(){return markup},get saves(){return saves}};
}
test('open an accepted shipment, restore the current carrier stage even when the old stage differs, then receive again',async()=>{
 const f=fixture(),before=structuredClone(f.state);
 f.ctx.openPurchaseShipment('fixture-a');
 assert.match(f.markup,/openPurchaseReceiptUndo\('fixture-a'\).*Отменить приёмку/);
 await f.ctx.openPurchaseReceiptUndo('fixture-a');
 assert.match(f.markup,/этап «<b>Филиал<\/b>»/);
 assert.match(f.markup,/Вернуть в доставку/);
 assert.doesNotMatch(f.markup,/<select/);
 assert.deepEqual(f.state,before,'opening or cancelling cannot change anything');
 await f.ctx.undoPurchaseReceipt('fixture-a',f.expected);
 assert.equal(f.saves,1);
 assert.deepEqual(f.lot,{...before.purchases[0],status:'to_me',workflowStageId:'branch',workflowStageAt:300,
  amantransReceiptUndoStatus:'SUB_FILIAL',receiptRecordedAt:0,warehouseReceivedAt:0});
 assert.deepEqual(f.state.purchases[1],before.purchases[1]);
 assert.deepEqual(f.state.products,before.products);
 assert.deepEqual(f.state.movements,before.movements);
 assert.equal(f.ctx.purchaseWarehouseQty(f.lot),0);
 assert.equal(stockLedgerViolation(before,f.state),null);
 await f.ctx.undoPurchaseReceipt('fixture-a',f.expected);
 assert.equal(f.saves,1,'double-click must not write again');
 f.ctx.receivePurchaseShipment('fixture-a');
 assert.equal(f.lot.status,'at_warehouse');
 assert.equal(f.ctx.purchaseWarehouseQty(f.lot),12);
 assert.equal(f.lot.warehouseReceivedAt,123456);
 assert.equal(f.lot.delivery,300);
 assert.equal(f.lot.remainingQty,0);
 assert.equal(f.lot.amantransReceiptUndoStatus,undefined);
 assert.deepEqual(f.state.products,before.products);
});
test('rechecks availability at confirmation; no partial undo if sale, writeoff or reservation exists',async()=>{
 for(const [kind,change,reason] of [
  ['mixed',f=>{f.state.purchases[1].shipmentId='fixture-a';f.state.purchases[1].status='received'},'receipt-undo-used-shipment'],
  ['written off',f=>{f.lot.warehouseWrittenOffQty=1},'receipt-undo-used-shipment'],
  ['sale FIFO',f=>{f.state.sales.push({fifoLots:[{purchaseId:'lot',qty:1}]})},'receipt-undo-used-shipment'],
  ['FBO reserve',f=>{f.state.reservations.push({active:true,warehouseLots:[{purchaseId:'lot',qty:1}]})},'receipt-undo-reserved'],
 ]){
  const f=fixture();
  await f.ctx.openPurchaseReceiptUndo('fixture-a');
  change(f);
  const before=structuredClone(f.state);
  await f.ctx.undoPurchaseReceipt('fixture-a',f.expected);
  assert.equal(f.saves,0,kind);
  assert.deepEqual(f.state,before,kind);
  assert.ok(f.alerts[0],kind);
  const desired=structuredClone(before);
  desired.purchases[0].status='to_me';
  assert.equal(stockLedgerViolation(before,desired)?.reason,reason,kind);
 }
});
test('carrier changes, stale data or a missing stage binding do not change the shipment',async()=>{
 const f=fixture();
 await f.ctx.openPurchaseReceiptUndo('fixture-a');
 const before=structuredClone(f.state);
 f.carrier.status='CHINA';
 await f.ctx.undoPurchaseReceipt('fixture-a',f.expected);
 assert.match(f.alerts.at(-1),/изменился/);
 f.carrier.status='UNMAPPED';
 await f.ctx.undoPurchaseReceipt('fixture-a',f.expected);
 assert.match(f.alerts.at(-1),/не настроен/);
 f.ctx.window.amanPurchaseReceiptUndoStage=async()=>{throw Error('Нет свежего статуса Aman Trans.')};
 await f.ctx.undoPurchaseReceipt('fixture-a',f.expected);
 assert.match(f.alerts.at(-1),/Нет свежего/);
 assert.equal(f.saves,0);
 assert.deepEqual(f.state,before);
});
