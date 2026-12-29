import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { reconcileWbReportProducts } from '../src/wb-report-reconciliation.js';
import { buildWbOperationAudit } from '../src/wb-operation-audit.js';
import { reportsRouter,wbReportOperationSql } from '../src/reports.js';
import {PGlite} from '@electric-sql/pglite';
import { pool } from '../src/db.js';

const START=Date.parse('2026-10-11T00:00:00+05:00'),DAY=86400000;
const rid='eBA.r2f355638374a40bbb17e4409b6cbbbe8.0.0',cost=272.2958803994914;
const links=[{market:'WB',sku:'knife',productId:'knife'}],products=[{id:'knife',name:'Складной ножик Серый',payload:{cost:300}}];
function row(id,operation,shkId,raw={},day=START){return {market:'WB',rrd_id:String(id),rr_date:day,vendor_code:'складной нож с',nm_id:'955111652',qty:operation==='Продажа'?1:0,operation,doc_type:operation==='Продажа'?'Продажа':'',raw_json:{sellerOperName:operation,currency:'KZT',sku:'knife',shkId,srid:rid,...raw}}}
const financeRows=[row(1,'Продажа','58488258887',{quantity:1,retailPriceWithDisc:1687.05,forPay:1101.1,acquiringFee:62.66}),row(2,'Логистика','58488258887',{deliveryService:162.68}),
 row(3,'Логистика','58150723719',{srid:'old-a',deliveryService:163.94}),row(4,'Логистика','58150723719',{srid:'old-a',deliveryService:264}),
 row(5,'Логистика','58469770241',{srid:'old-b',deliveryService:162.68}),row(6,'Логистика','58469770241',{srid:'old-b',deliveryService:261.96})];
const reportRow={productId:'knife',vendorCode:'складной нож с',nmId:'955111652',qty:1,saleQty:1,returnQty:0,retailAmount:1687.05,forPay:1101.1,acquiring:62.66,delivery:1015.26,netBeforeCost:85.84,wbExpenses:1601.21,advertising:0};
const saleCosts=[{market:'WB',productId:'knife',srid:rid,qty:1,cost,stockShortage:0}];
const options={market:'WB',reportRows:[reportRow],financeRows,links,products,purchaseRows:[],saleCosts};

test('one sale does not erase 852.58 expenses on two other stickers; exact saved cost replaces current 300 estimate',()=>{
 const before=JSON.stringify(options),[result]=reconcileWbReportProducts(options);
 assert.equal(result.realizedCostKzt,cost);assert.equal(result.realizedCostEstimated,false);
 assert.ok(Math.abs(result.otherUnitExpenses-852.58)<1e-8);assert.deepEqual(result.otherUnits.map(x=>[x.shkId,x.expense.toFixed(2)]),[['58150723719','427.94'],['58469770241','424.64']]);
 assert.equal((result.netBeforeCost-result.realizedCostKzt).toFixed(2),'-186.46');assert.equal(result.wbExpenses,1601.21);assert.equal(result.netBeforeCost,85.84);assert.equal(JSON.stringify(options),before);
 const lifetime=buildWbOperationAudit({...options,rows:[...financeRows.slice(0,2),row(7,'Возмещение издержек по перевозке','58488258887',{rebillLogisticCost:11.16},START-DAY),row(8,'Возмещение издержек по перевозке','58488258887',{rebillLogisticCost:1.97},START+DAY)],allDates:true});
 const unitProfit=lifetime.operations.reduce((sum,r)=>sum+r.beforeAdsAndCost-(r.costKzt||0),0);
 assert.equal(unitProfit.toFixed(2),'652.99');assert.equal((unitProfit+13.13-result.otherUnitExpenses).toFixed(2),'-186.46');
});
test('missing and foreign cost remain unknown, exact zero is valid, returns restore cost and purchase fallback is marked',()=>{
 const reconcile=extra=>reconcileWbReportProducts({...options,...extra})[0];
 assert.equal(reconcile({saleCosts:[],products:[{id:'knife'}]}).realizedCostKzt,null);
 assert.equal(reconcile({saleCosts:[{...saleCosts[0],cost:0}]}).realizedCostKzt,0);
 const foreign=financeRows.map(r=>({...r,raw_json:{...r.raw_json,currency:'RUB'}}));assert.equal(reconcile({financeRows:foreign}).realizedCostKzt,null);assert.equal(reconcile({financeRows:foreign}).otherUnitExpenses,null);
 const fallback=reconcile({saleCosts:[],purchaseRows:[{productId:'knife',status:'received',qty:1,landedUnitCost:250}]});assert.equal(fallback.realizedCostKzt,250);assert.equal(fallback.realizedCostEstimated,true);
 const returned=row(10,'Возврат','58488258887',{quantity:1,forPay:1101.1});assert.equal(reconcile({financeRows:[returned]}).realizedCostKzt,-cost);
 const adOnly=reconcile({financeRows:[],reportRows:[{...reportRow,qty:0,saleQty:0,retailAmount:0,advertising:100}]});assert.equal(adOnly.realizedCostKzt,0);
 const wrong=reconcile({reportRows:[{...reportRow,productId:'another'}]});assert.equal(wrong.realizedCostKzt,null);
});

async function invoke(oversized=false){
 const handler=reportsRouter.stack.find(x=>x.route?.path==='/wb-finance-products').route.stack[0].handle,old=pool.query,calls=[];let status=200,result;
 pool.query=async(sql,args)=>{calls.push({sql,args});return {rows:sql.startsWith('SELECT f.vendor_code')?[reportRow]:sql.startsWith('SELECT f.*')?(oversized?Array(50001).fill(financeRows[0]):financeRows):sql.includes('FROM warehouse_sales')?saleCosts:sql.includes('FROM warehouse_products')?products:sql.includes('FROM product_links')?links:[]}};
 try{await handler({query:{market:'WB',days:'0',from:String(START),to:String(START+DAY)}},{status(value){status=value;return this},json(value){result=value}},e=>{throw e})}finally{pool.query=old}
 return {status,result,calls};
}
test('finance-products returns authoritative period cost via bounded parameterized cache reads, preserving all period charges',async()=>{
 const out=await invoke();assert.equal(out.status,200);const product=out.result.products[0];assert.equal(product.realizedCostKzt,cost);assert.equal(product.otherUnits.length,2);assert.equal(product.wbExpenses,1601.21);
 assert.ok(out.calls.every(c=>c.sql.startsWith('SELECT ')));assert.deepEqual(out.calls.find(c=>c.sql.startsWith('SELECT f.*')).args,['WB',START,START+DAY]);
 const saved=out.calls.find(c=>c.sql.includes('FROM warehouse_sales'));assert.deepEqual(saved.args,['WB',[rid,'old-a','old-b']]);assert.ok(saved.sql.indexOf("->>'rid'")<saved.sql.indexOf("->>'orderUid'"));
 assert.equal((await invoke(true)).status,422);
});

const source=readFileSync(new URL('../../kaspi-report-v2.js',import.meta.url),'utf8'),line=name=>source.split('\n').find(s=>s.startsWith('function '+name+'('));
function ui(){let sheet='';const c={fmt:n=>String(n)+' ₸',esc:s=>String(s??'').replaceAll('<','&lt;'),storeTitle:()=> 'WB 1',detailPeriodHtml:()=>'',wbFinanceAvailabilityNote:()=>'',wbLiveProductId:(_market,x)=>x.productId,productNameById:()=> 'Складной ножик Серый',showSheet:s=>{sheet=s},wbRealizedFifoCost:()=>{throw Error('current stock must not replace saved period cost')}};vm.runInNewContext(['wbReportProductCost','wbReportAmount','wbCostFromProducts','paintStoreSheet','paintWbSheet'].map(line).join('\n'),c);return {c,get sheet(){return sheet}}}
test('main card and store cost use 272.30, label period loss, and show other-unit charges instead of claiming the single unit lost money',()=>{
 const [product]=reconcileWbReportProducts(options),f=ui(),info=f.c.wbCostFromProducts('WB',0,[product]);assert.equal(info.cost,cost);assert.equal(info.complete,true);
 f.c.paintWbSheet({financeAvailable:true,complete:true,revenue:1687.05,cost,expenses:1601.21,ads:0,adjustment:0,profit:85.84-cost,products:[product]},'WB',0);
 const text=f.sheet.replaceAll('\u00a0',' ');assert.ok(text.includes('272,3 ₸'));assert.ok(text.includes('-186,46 ₸'));assert.ok(text.includes('Прибыль за период'));assert.ok(text.includes('Расходы за период'));assert.ok(text.includes('В т. ч. по другим ШК: 852,58 ₸ · 2 ШК'));assert.ok(!text.includes('300 ₸'));
 const unknown={...product,realizedCostKzt:null};f.c.paintWbSheet({financeAvailable:true,complete:false,products:[unknown]},'WB',0);assert.ok(f.sheet.includes('Себестоимость</span><b>—'));assert.ok(f.sheet.includes('Прибыль за период</div><b>—'));
});


test('expanded period calculation reconciles every charge without subtracting commission or acquiring twice',()=>{
 const [product]=reconcileWbReportProducts(options),f=ui();let view;
 f.c.paintStoreSheet=(_m,_d,v)=>{view=v};
 const cases=[
  product,
  {...product,rebill:13.13,storage:4,acceptance:5,penalty:6,deduction:7,additionalPayment:20,advertising:100,promotionDeduction:100,netBeforeCost:85.84-13.13-4-5-6-7+20-100},
  {...product,qty:-1,saleQty:0,returnQty:1,retailAmount:-1687.05,forPay:-1101.1,acquiring:-62.66,delivery:-162.68,realizedCostKzt:-cost,netBeforeCost:-1101.1+162.68},
 ];
 for(const p of cases){
  f.c.paintWbSheet({financeAvailable:true,complete:true,products:[p]},'WB2',0);
  const card=view.products[0],lines=card.breakdown;
  const parse=t=>Number(t.replace(/[^0-9,.−-]/g,'').replace('−','-').replace(',','.'));
  assert.ok(Math.abs(lines.reduce((s,r)=>s+parse(r.text),0)-parse(card.profit))<0.011);
  assert.equal(lines.filter(r=>r.label==='Реклама').length,1);
  assert.ok(!lines.some(r=>r.label.includes('Продвижение')));
  assert.equal(lines.find(r=>r.label==='Комиссия WB · с НДС').text,((p.retailAmount-p.forPay-p.acquiring)<0?'+ ':'')+f.c.wbReportAmount(-(p.retailAmount-p.forPay-p.acquiring)));
 }
 f.c.paintWbSheet({financeAvailable:true,products:[{...product,realizedCostKzt:null}]},'WB',1);
 assert.equal(view.products[0].breakdown.find(r=>r.label==='Себестоимость').text,'—');assert.equal(view.products[0].profit,'—');
 f.c.paintWbSheet({financeAvailable:true,products:[{...product,realizedCostEstimated:true}]},'WB',7);
 assert.match(view.products[0].breakdown.find(r=>r.label==='Себестоимость').text,/^≈ /);assert.match(view.products[0].profit,/^≈ /);
});

test('cards without supplied breakdown keep existing marketplace actions',()=>{
 const f=ui();f.c.paintStoreSheet('Kaspi',1,{products:[{name:'Kaspi',qty:1,sales:'100 ₸',profit:'50 ₸',cost:'20 ₸',fees:'30 ₸',ads:'0 ₸',action:'openLegacy()'}]});
 assert.ok(!f.sheet.includes('data-wb-period-breakdown'));assert.ok(f.sheet.includes('onclick="openLegacy()"'));assert.ok(f.sheet.includes('onkeydown='));
});

test('daily reconciliation assigns saved sale and restored return cost to financial dates only once',()=>{
 const sale=row(20,'Продажа','58488258887',{quantity:1,forPay:1101.1,saleDt:'2026-10-11T23:30:00'},START+DAY);sale.sale_date=START+DAY+1.5*3600000;
 const returned=row(21,'Возврат','58488258887',{quantity:1,forPay:1101.1},START+DAY),fee=row(22,'Логистика','old',{srid:'other',deliveryService:10},START+2*DAY);
 const rows=[{...reportRow,day:'2026-10-11'}, {...reportRow,day:'2026-10-12',saleQty:0,returnQty:1,qty:-1}, {...reportRow,day:'2026-10-13',saleQty:0,returnQty:0,qty:0}];
 const result=reconcileWbReportProducts({...options,daily:true,financeRows:[sale,returned,fee],reportRows:rows});
 assert.deepEqual(result.map(r=>r.realizedCostKzt),[cost,-cost,0]);assert.equal(result.reduce((n,r)=>n+r.realizedCostKzt,0),0);assert.equal(result[2].otherUnitExpenses,10);
});
test('daily finance endpoint reads the whole range once, groups by financial day and returns explicit empty dates',async()=>{
 const handler=reportsRouter.stack.find(x=>x.route?.path==='/wb-finance-products').route.stack[0].handle,old=pool.query,calls=[];let result;
 pool.query=async(sql,args)=>{calls.push({sql,args});return{rows:sql.startsWith('SELECT to_char')?[{...reportRow,day:'2026-10-11',financeRowCount:6}]:sql.startsWith('SELECT f.*')?financeRows:sql.includes('FROM warehouse_sales')?saleCosts:sql.includes('FROM warehouse_products')?products:sql.includes('FROM product_links')?links:[]}};
 try{await handler({query:{market:'WB',days:'0',from:String(START),to:String(START+3*DAY),daily:'1'}},{json(x){result=x}},e=>{throw e})}finally{pool.query=old}
 assert.equal(result.daily.length,3);assert.equal(result.daily[0].products[0].realizedCostKzt,cost);assert.equal(result.daily[0].summary.financeRowCount,6);assert.equal(result.daily[1].summary.financeAvailable,false);assert.equal(result.daily[1].summary.retailAmount,0);assert.equal(calls.filter(c=>c.sql.startsWith('SELECT f.*')).length,1);
 const grouped=calls.find(c=>c.sql.startsWith('SELECT to_char'));assert.match(grouped.sql,/GROUP BY to_char/);assert.match(grouped.sql,/sale_date-7200000/);assert.deepEqual(grouped.args,['WB',START,START+3*DAY]);assert.ok(calls.every(c=>c.sql.startsWith('SELECT ')));
});

test('Kaspi inline order changes do not attach handlers or replace WB barcode actions',()=>{
 const [product]=reconcileWbReportProducts(options),f=ui();f.c.wbReportProductAuditAction=()=>"openBarcodeAudit('WB')";
 f.c.paintWbSheet({financeAvailable:true,complete:true,products:[product]},'WB',7);
 assert.ok(f.sheet.includes('data-wb-period-breakdown'));assert.ok(f.sheet.includes('По ШК'));assert.ok(f.sheet.includes("openBarcodeAudit('WB')"));
 assert.ok(!f.sheet.includes('loadKaspiProductBuyouts'));assert.ok(!f.sheet.includes('data-kaspi-order-list'));assert.ok(!f.sheet.includes('data-product-key'));
 assert.match(f.sheet,/<summary[^>]*><div class="row">/);
});

test('WB document type Продажа does not make logistics fourteen extra buyouts',async()=>{
 const db=new PGlite();try{
  await db.exec('CREATE TABLE f(operation text,doc_type text,qty int,raw_json jsonb)');
  const sales=[row(100,'Продажа','100',{quantity:1}),row(101,'Продажа','101',{quantity:1})];
  const fees=Array.from({length:14},(_,i)=>({...row(102+i,'Логистика','100',{quantity:1,deliveryService:10}),doc_type:'Продажа',qty:1}));
  for(const r of [...sales,...fees])await db.query('INSERT INTO f VALUES($1,$2,$3,$4)',[r.operation,r.doc_type,r.qty,r.raw_json]);
  const {rows}=await db.query("SELECT sum(CASE WHEN doc_type='Продажа' THEN abs(qty) ELSE 0 END) AS old, sum(CASE WHEN "+wbReportOperationSql+"='продажа' THEN abs(qty) ELSE 0 END) AS corrected FROM f");
  assert.equal(Number(rows[0].old),16);assert.equal(Number(rows[0].corrected),2);
  const audit=buildWbOperationAudit({...options,rows:[...sales,...fees],allDates:true});
  assert.equal(audit.operations.reduce((n,r)=>n+r.saleQty,0),2);assert.equal(audit.operations.reduce((n,r)=>n+r.delivery,0),140);
  const out=await invoke();const query=out.calls.find(c=>c.sql.startsWith('SELECT f.vendor_code')).sql;
  assert.ok(query.includes(wbReportOperationSql+"='продажа' THEN ABS(f.qty)"));
  assert.ok(!query.includes("trim(f.doc_type)='Продажа'"));
 }finally{await db.close()}
});

test('old seller article with unique card identity keeps the same cost and sale count in summary and audit',()=>{
 const products=[{id:'a',payload:{cost:300,wbIdentity:{nmId:'100',vendorCode:'new'}}},{id:'b',payload:{cost:900,wbIdentity:{nmId:'200'}}}];
 const links=[{market:'WB',sku:'old',productId:'b'}];
 const financeRows=Array.from({length:14},(_,i)=>({...row(1000+i,'Продажа',String(i+1),{nmId:'100',vendorCode:'old',sku:'unknown',forPay:700,quantity:1,srid:'r'+i}),nm_id:'100',vendor_code:'old'}));
 const reportRows=[{productId:'',vendorCode:'old',nmId:'100',qty:14,saleQty:14,returnQty:0,netBeforeCost:9800}];
 const result=reconcileWbReportProducts({market:'WB',reportRows,financeRows,links,products,purchaseRows:[],saleCosts:[]});
 assert.equal(result[0].productId,'a');assert.equal(result[0].realizedCostKzt,4200);assert.equal(result[0].saleQty,14);
 const audit=buildWbOperationAudit({market:'WB',rows:financeRows,links,products,allDates:true});
 assert.equal(audit.products.find(r=>r.productId==='a').totals[0].saleQty,14);
 assert.equal(audit.units.length,14);
});
