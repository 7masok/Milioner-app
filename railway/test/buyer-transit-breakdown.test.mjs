import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFileSync} from 'node:fs';
const html=readFileSync(new URL('../../index.html',import.meta.url),'utf8');
const slice=(a,b)=>html.slice(html.indexOf(a),html.indexOf(b));
function fixture(){
 const main={id:'main',warehouse:'main'},bay={id:'bay',warehouse:'bay'},bundle={id:'bundle',warehouse:'main',bundle:true};
 const mk=(market,id,qty,productId='main',extra={})=>({market,orderId:id,entryId:'line',qty,productId,status:market==='Ozon'?'DELIVERING':'NEW',state:market==='Kaspi'?'DELIVERY':'SORTED',...extra});
 const products=[main,bay,bundle];
 const state={kaspiOrderFeed:[mk('Kaspi','k',2),mk('Kaspi','k',2),mk('Kaspi','b',3,'bundle'),mk('Kaspi','done',50,'main',{status:'COMPLETED'}),mk('Kaspi','pending',20,'main',{entryId:'__pending__'}),mk('Kaspi','closed',20,'main',{buyerTransitClosed:true})],
  wbOrderFeed:[mk('WB','same',4),mk('WB2','same',5),mk('WB3','same',6,'bay'),mk('WB','sold',50,'main',{state:'SOLD'}),mk('WB2','cancelled',50,'main',{state:'CANCELED'})],
  ozonOrderFeed:[mk('Ozon','unlinked',7,''),mk('Ozon','new',50,'main',{status:'AWAITING_DELIVER',state:''})]};
 let sheet='';
 const ctx={state,unifiedWarehouseEnabled:true,homeOrdersSettled:true,productWarehouseFilter:'all',selectedStoreIds:()=>['Kaspi','WB','WB2','WB3','Ozon'],
  prod:id=>products.find(p=>p.id===id),isBundleProduct:p=>p.bundle===true,bundleComponents:()=>[{productId:'main',qty:2}],
  esc:String,productWarehouseName:key=>key==='main'?'Основной':'Байстор',specificProductWarehouseSelected:()=>ctx.productWarehouseFilter!=='all',
  productMatchesSummaryWarehouse:p=>ctx.productWarehouseFilter==='all'||p?.warehouse===ctx.productWarehouseFilter,
  showSheet:s=>sheet=s};
 vm.createContext(ctx);
 vm.runInContext(slice('function reserveSourceLabel(','function reserveOrderKey(')+slice('function isWbMarket(','function marketplaceToBuyerProfitRows(')+slice('function isPendingMarketplaceLine(','function marketplaceOrderTotals('),ctx);
 return {ctx,state,get sheet(){return sheet}};
}
test('clickable buyer-transit metric opens per-market quantities using the same scoped snapshot',()=>{
 const card=html.match(/<button id="productToBuyerCard"[^>]*>[\s\S]*?<\/button>/)?.[0];
 assert.ok(card);assert.match(card,/onclick="openToBuyerBreakdown\(\)"/);assert.match(card,/id="productToBuyerQty"/);
 const f=fixture(),{ctx,state}=f,original=JSON.stringify(state);
 const snapshot=ctx.marketplaceToBuyerSnapshot(true);
 assert.equal(snapshot.stockUnits,30);assert.equal(snapshot.orderUnits,27);
 assert.deepEqual(JSON.parse(JSON.stringify([...snapshot.marketStockUnits])),[['Kaspi',8],['WB',4],['WB2',5],['WB3',6],['Ozon',7]]);
 ctx.openToBuyerBreakdown();assert.match(f.sheet,/Kaspi<\/b><div class="reserve-total">8 шт\./);
 assert.match(f.sheet,/WB1<\/b><div class="reserve-total">4 шт\./);
 assert.match(f.sheet,/WB3<\/b><div class="reserve-total">6 шт\./);assert.match(f.sheet,/30 шт\./);
 ctx.productWarehouseFilter='main';ctx.openToBuyerBreakdown();
 assert.match(f.sheet,/Основной/);assert.match(f.sheet,/WB3<\/b><div class="reserve-total">0 шт\./);
 assert.match(f.sheet,/Ozon<\/b><div class="reserve-total">0 шт\./);assert.match(f.sheet,/17 шт\./);
 ctx.productWarehouseFilter='bay';ctx.openToBuyerBreakdown();assert.match(f.sheet,/Байстор/);assert.match(f.sheet,/WB3<\/b><div class="reserve-total">6 шт\./);
 assert.equal(JSON.stringify(state),original);
 ctx.homeOrdersSettled=false;ctx.openToBuyerBreakdown();assert.match(f.sheet,/ещё загружаются/);assert.doesNotMatch(f.sheet,/0 шт\./);
});
