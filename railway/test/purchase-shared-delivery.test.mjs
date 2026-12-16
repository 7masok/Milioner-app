import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFileSync} from 'node:fs';

const html=readFileSync(new URL('../../index.html',import.meta.url),'utf8');
const implementation=html.slice(html.indexOf('function purchaseSharedDeliveryButton('),html.indexOf('function openEditPurchaseShipment('));

test('one parcel charge is split to the cent without changing quantities, sale history or procurement prices',()=>{
 const first={id:'a',productId:'p1',qty:1,buyTotal:90,delivery:25,remainingQty:0};
 const second={id:'b',productId:'p2',qty:2,buyTotal:200,delivery:75.01,remainingQty:1};
 const rows={a:[first],b:[second]};
 const refreshed=[];
 let saves=0;
 const context={
  purchaseShipmentRows:key=>rows[key],requireWarehouseEditReady:()=>true,
  document:{getElementById:id=>{assert.equal(id,'sharedDeliveryPurchase');return {value:'b'}}},
  isRealPurchase:()=>true,alert:assert.fail,fmt:String,confirm:assert.fail,prod:id=>id,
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

test('the picker links and splits the recorded amount, with no amount input or second confirmation',()=>{
 const first={id:'a',productId:'p1',qty:100,buyTotal:10945,delivery:0,remainingQty:71};
 const second={id:'b',productId:'p2',qty:30,buyTotal:3836,delivery:3080.86,remainingQty:19};
 const groups=[{key:'a',rows:[first]},{key:'b',rows:[second]}];
 const nodes={sharedDeliveryPurchase:{value:''},sharedDeliveryLink:{disabled:true},sharedDeliveryPreview:{}};
 let markup='',saves=0;
 const alerts=[];
 const context={
  purchaseShipmentRows:key=>groups.find(g=>g.key===decodeURIComponent(key))?.rows||[],
  purchaseShipmentGroups:()=>groups,purchaseShipmentTotals:g=>({qty:g.rows[0].qty}),purchaseShipmentHeading:key=>key,
  productNameById:String,normalizeName:String,esc:String,showSheet:html=>{markup=html},
  requireWarehouseEditReady:()=>true,document:{getElementById:id=>nodes[id]},
  isRealPurchase:()=>true,alert:message=>alerts.push(message),confirm:assert.fail,prod:id=>id,
  refreshProductAverageCost(){},save:()=>saves++,render(){},openPurchaseShipment(){}
 };
 vm.createContext(context);
 vm.runInContext(implementation,context);
 context.openPurchaseSharedDelivery('a');
 assert.match(markup,/onchange="updatePurchaseSharedDeliveryChoice\(/);
 assert.match(markup,/disabled>Связать закупки/);
 assert.doesNotMatch(markup,/type="number"|sharedDeliveryTotal/);
 context.updatePurchaseSharedDeliveryChoice('a','b');
 assert.equal(nodes.sharedDeliveryLink.disabled,false);
 assert.match(nodes.sharedDeliveryPreview.textContent,/3\s080,86/);
 assert.equal(saves,0);
 context.savePurchaseSharedDelivery('a');
 assert.deepEqual([first.delivery,second.delivery],[2369.89,710.97]);
 assert.deepEqual([first.remainingQty,second.remainingQty],[71,19]);
 assert.equal(saves,1);
 context.openPurchaseSharedDelivery('a');
 assert.match(markup,/Связана с b/);
 assert.match(markup,/2\s369,89/);
 assert.doesNotMatch(markup,/Связать закупки|type="number"/);
 context.savePurchaseSharedDelivery('a');
 assert.equal(saves,1);
 assert.match(alerts[0],/Связь закупок изменилась/);
});
test('pending delivery cost never locks out future carrier updates',()=>{
 const rows={a:[{id:'a',qty:3,delivery:0}],b:[{id:'b',qty:5,delivery:0}]};
 const nodes={sharedDeliveryPurchase:{},sharedDeliveryLink:{},sharedDeliveryPreview:{}};
 const alerts=[];
 const ctx={purchaseShipmentRows:key=>rows[key],requireWarehouseEditReady:()=>true,isRealPurchase:()=>true,
  document:{getElementById:id=>nodes[id]},alert:message=>alerts.push(message),save:assert.fail};
 vm.createContext(ctx);
 vm.runInContext(implementation,ctx);
 ctx.updatePurchaseSharedDeliveryChoice('a','b');
 assert.equal(nodes.sharedDeliveryLink.disabled,true);
 ctx.savePurchaseSharedDelivery('a');
 assert.match(alerts[0],/нет сохранённой суммы/);
 assert.equal(rows.a[0].sharedDeliveryWith,undefined);
 assert.equal(rows.b[0].sharedDeliveryWith,undefined);
});

test('track suggestion is read-only until tapped, rechecks the match, and counts a verified duplicate carrier charge once',()=>{
 const tracking={amantransTrack:'12345678',amantransAccountId:'7',amantransOrderId:'11',amantransDeliveryTotal:3080.86,delivery:3080.86};
 const first={id:'a',qty:100,buyTotal:10945,...tracking};
 const second={id:'b',qty:30,buyTotal:3836,...tracking};
 const foreign={id:'inferno:c',qty:5,buyTotal:100,delivery:0,amantransTrack:'12345678'};
 const rows=[first,second,foreign];
 let saves=0;
 const alerts=[];
 const ctx={
  purchaseShipmentRows:key=>rows.filter(row=>row.id===decodeURIComponent(key)),
  amanPurchaseTrack:items=>items[0]?.amantransTrack,
  amanDuplicateTracks:(items,track)=>rows.filter(row=>!items.includes(row)&&row.amantransTrack===track).map(row=>({group:row.id,row})),
  requireWarehouseEditReady:()=>true,isRealPurchase:()=>true,alert:message=>alerts.push(message),prod:id=>id,
  refreshProductAverageCost(){},save:()=>saves++,render(){},openPurchaseShipment(){}
 };
 vm.createContext(ctx);
 vm.runInContext(implementation,ctx);
 assert.equal(ctx.purchaseSharedDeliverySuggestion([first],first.amantransTrack).cents,308086);
 assert.equal(ctx.purchaseSharedDeliverySuggestion([first],'TMP-a'),null);
 assert.equal(saves,0);
 rows.push({...second,id:'ambiguous'});
 assert.equal(ctx.purchaseSharedDeliverySuggestion([first],first.amantransTrack),null);
 ctx.linkSuggestedPurchaseSharedDelivery('a','b');
 assert.match(alerts[0],/Совпадение треков изменилось/);
 assert.equal(saves,0);
 rows.pop();
 ctx.linkSuggestedPurchaseSharedDelivery('a','b');
 assert.deepEqual([first.delivery,second.delivery],[2369.89,710.97]);
 assert.equal(foreign.delivery,0);
 assert.equal(saves,1);
 assert.equal(ctx.purchaseSharedDeliverySuggestion([first],first.amantransTrack),null);
});
