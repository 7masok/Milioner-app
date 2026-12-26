import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFileSync} from 'node:fs';
import {createDraft,resolver,cancelDraft,availability} from '../src/fbo-warehouse/core.js';
import {reservedDirections,applyReservedCoverage} from '../src/fbo-warehouse/reserved-planning.js';
const SKU='3596471680',account='ozon-1';
const s=()=>({products:[{id:'p',name:'Вольтметр 220',ozon:SKU,ozonAliases:['alternate'],stock:10,cost:685}],purchases:[{id:'wh',productId:'p',qty:150,status:'at_warehouse',unitCost:685}],reservations:[],settings:{}});
const plan=(c,qty,extra={})=>({item:{sku:SKU,clusterId:String(c),cluster:'Кластер '+c,stock:0,daily:1},qty,pack:1,missing:null,deadline:'2026-12-26',...extra});
function reserve(state,id,qty,cluster='10',{shop=account,sku=SKU,orderId}={}){
 const draft=createDraft(state,{id:'draft-'+id,lines:[{sku,clusterKey:'id:'+cluster,cluster:'Кластер '+cluster,qty}]},resolver(state),shop).draft;
 if(orderId)for(const row of draft.rows)row.orderId=orderId;
 return draft;
}
const remote=(qty,cluster='10',extra={})=>({id:'s-'+cluster,source:'Ozon API',orderId:'900',sku:SKU,qty,clusterId:String(cluster),cluster:'Кластер '+cluster,ozonState:'READY_TO_SUPPLY',status:'pending',...extra});
const get=(state,ships=[])=>reservedDirections(state,ships,account,resolver(state));
test('140 reserved of 150 warehouse plus 10 sale: free 20; only matching SKU/directions offset the 79-unit gross plan',()=>{
 const state=s();reserve(state,'one',40,'10');reserve(state,'two',100,'30');
 const original=JSON.stringify(state),directions=get(state),plans=applyReservedCoverage([plan(10,28),plan(20,8),plan(30,43)],directions);
 assert.equal(availability(state,'p').available,20);
 assert.deepEqual(plans.map(p=>p.qty),[0,8,0]);
 assert.deepEqual(plans.map(p=>p.reservedCoveredQty??0),[28,0,43]);
 assert.equal(directions.reduce((q,p)=>q+p.qty,0),140);
 assert.equal(JSON.stringify(state),original);
});
test('a linked reserve counts only verified preparation and is capped by the remote composition; extra reservation is displayed but not deducted',()=>{
 const state=s();reserve(state,'three',40,'10',{orderId:'900'});
 const dirs=get(state,[remote(18),remote(18)]);assert.equal(dirs[0].qty,40);assert.equal(dirs[0].creditQty,18);
 assert.equal(applyReservedCoverage([plan(10,28)],dirs)[0].qty,10);
 for(const ships of [[],[remote(40,'20')],[remote(40,'10',{unconfirmed:true})],[remote(40,'10',{ozonState:'IN_TRANSIT',status:'in_transit'})],[remote(40,'10',{ozonState:'ACCEPTANCE_AT_STORAGE_WAREHOUSE'})],[remote(40,'10',{ozonState:'CANCELLED',status:'cancelled'})]]){
  const d=get(state,ships);assert.equal(d[0].qty,40);assert.equal(d[0].creditQty,0);assert.equal(applyReservedCoverage([plan(10,28)],d)[0].qty,28);
 }
 state.settings.ozonFboTransfers={'ozon-1|900|s|b|sku':{account,orderId:'900'}};
 assert.equal(get(state,[remote(40)])[0].creditQty,0);
});
test('other account, another SKU alias, cancellation, incomplete bundle and missing analysis cannot falsely reduce demand',()=>{
 const state=s();const d=reserve(state,'cancel',10,'10');cancelDraft(state,d.id);
 reserve(state,'other',10,'10',{shop:'WB3'});reserve(state,'alias',10,'10',{sku:'alternate'});
 assert.equal(applyReservedCoverage([plan(10,28)],get(state))[0].qty,28);
 reserve(state,'same',10,'10');assert.equal(applyReservedCoverage([plan(10,28,{missing:'Нет спроса',qty:0})],get(state))[0].grossQty,null);
 const b=s();b.products.push({id:'q',stock:20},{id:'bundle',kind:'bundle',components:[{productId:'p',qty:2},{productId:'q',qty:1}],ozon:'bundle-sku'});
 const draft=reserve(b,'bundle',6,'10',{sku:'bundle-sku'});
 assert.equal(get(b)[0].qty,6);
 draft.rows[0].active=false;
 assert.equal(get(b).length,0);
});
test('pack rounding is applied only to the additional quantity, and the same credit cannot reduce two rows',()=>{
 const state=s();reserve(state,'pack',3,'10');
 const d=get(state),p=applyReservedCoverage([plan(10,10,{pack:5}),plan(10,5,{pack:5})],d);
 assert.equal(p[0].qty,10);assert.equal(p[0].reservedCoveredQty,3);assert.equal(p[1].qty,5);assert.equal(p[1].reservedCoveredQty,0);
});
test('frontend product totals preserve zero transit, display reserves by cluster, and keep unknown demand explicitly unknown',()=>{
 const read=p=>readFileSync(new URL('../../'+p,import.meta.url),'utf8'),ctx={};vm.runInNewContext(read('fbo-dashboard-model.js'),ctx);const M=ctx.FboDashboardModel;
 const state=s();reserve(state,'known',40,'10');reserve(state,'unknown',100,'30');
 const directions=get(state),data={plans:applyReservedCoverage([plan(10,28),plan(20,51)],directions),shipments:[],catalog:[{sku:SKU,name:'Вольтметр 220',warehouseAvailable:20}],warehouse:{reservedDirections:directions,catalog:[{id:'p',available:20}]}};
 const index=M.productIndex(data),group=index.groups[0],targets=M.productDirections(group,index),totals=M.productTotals(targets);
 assert.equal(totals.need,51);assert.equal(totals.needUnknown,1);assert.equal(totals.reserved,140);assert.equal(totals.covered,28);assert.equal(totals.transit,0);
 assert.equal(M.productTotals(M.productDirections(group,index,'id:10')).need,0);
 assert.equal(M.productTotals(M.productDirections(group,index,'id:30')).need,null);
 assert.equal(M.clusterCheck(data,'id:30').items[0].reservedQty,100);
});
test('unlinked draft matching a handed-over order is not double counted during accounting lag',()=>{
 const state=s();reserve(state,'lag',40,'10');
 const arrived=remote(40,'10',{ozonState:'IN_TRANSIT',status:'in_transit'});
 assert.equal(get(state,[arrived])[0].qty,40);
 assert.equal(get(state,[arrived])[0].creditQty,0);
 assert.equal(get(state,[{...arrived,qty:39}])[0].creditQty,40);
});
test('old cabinet automatic reservations remain held but cannot cover the current cabinet plan',()=>{
 const state=s(),d=reserve(state,'old-cabinet',40,'10',{orderId:'900'});
 for(const r of d.rows){r.autoOzonSupply=true;r.supplyClientHash='old-hash';}
 const rows=reservedDirections(state,[remote(40)],account,resolver(state),'new-client');
 assert.equal(rows[0].qty,40);assert.equal(rows[0].creditQty,0);
});
