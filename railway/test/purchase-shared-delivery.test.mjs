import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFileSync} from 'node:fs';

const html=readFileSync(new URL('../../index.html',import.meta.url),'utf8');
const implementation=html.slice(html.indexOf('function savePurchaseSharedDelivery('),html.indexOf('function openEditPurchaseShipment('));

test('one parcel charge is split to the cent without changing quantities, sale history or procurement prices',()=>{
 const first={id:'a',productId:'p1',qty:1,buyTotal:90,delivery:25,remainingQty:0};
 const second={id:'b',productId:'p2',qty:2,buyTotal:200,delivery:100,remainingQty:1};
 const rows={a:[first],b:[second]};
 const refreshed=[];
 let saves=0;
 const context={
  purchaseShipmentRows:key=>rows[key],requireWarehouseEditReady:()=>true,
  document:{getElementById:id=>({value:id==='sharedDeliveryPurchase'?'b':'100.01'})},
  isRealPurchase:()=>true,alert:assert.fail,fmt:String,confirm:()=>true,prod:id=>id,
  refreshProductAverageCost:id=>refreshed.push(id),save:()=>saves++,render(){},
  openPurchaseShipment:key=>assert.equal(key,'a')
 };
 vm.createContext(context);
 vm.runInContext(implementation,context);
 context.savePurchaseSharedDelivery('a');
 assert.equal(saves,1);
 assert.deepEqual(refreshed,['p1','p2']);
 assert.deepEqual([first.delivery,second.delivery],[33.34,66.67]);
 assert.deepEqual([first.shipmentDeliveryTotal,second.shipmentDeliveryTotal],[33.34,66.67]);
 assert.deepEqual([first.sharedDeliveryWith,second.sharedDeliveryWith],['b','a']);
 assert.deepEqual([first.qty,second.qty,first.remainingQty,second.remainingQty],[1,2,0,1]);
 assert.deepEqual([first.buyTotal,second.buyTotal],[90,200]);
});

test('shared delivery search matches number tokens, product names and tracking without clearing the chosen purchase',()=>{
 const start=html.indexOf('function filterSharedDeliveryPurchases(');
 const source=html.slice(start,html.indexOf('function openPurchaseSharedDelivery(',start));
 const entries=['№ 459 · 03.12.2026 латунный брелок 79049046703890','№ 399 · 18.11.2026 кожаная ключница'].map(purchaseSearch=>({dataset:{purchaseSearch}}));
 const nodes={
  sharedDeliveryChoices:{querySelectorAll:()=>entries,scrollTop:10},
  sharedDeliveryNoResults:{hidden:true},
  sharedDeliveryPurchase:{value:'shipment-a'}
 };
 const ctx={document:{getElementById:id=>nodes[id]},normalizeName:value=>value.trim().toLowerCase().replace(/\s+/g,' ')};
 vm.createContext(ctx);
 vm.runInContext(source,ctx);
 for(const query of ['№ 459','БРЕЛОК латунный','79049046703890']){
  ctx.filterSharedDeliveryPurchases(query);
  assert.deepEqual(entries.map(row=>row.hidden),[false,true]);
 }
 ctx.filterSharedDeliveryPurchases('404');
 assert.equal(nodes.sharedDeliveryNoResults.hidden,false);
 assert.equal(nodes.sharedDeliveryPurchase.value,'shipment-a');
 ctx.filterSharedDeliveryPurchases('');
 assert.deepEqual(entries.map(row=>row.hidden),[false,false]);
 assert.equal(nodes.sharedDeliveryChoices.scrollTop,0);
});
