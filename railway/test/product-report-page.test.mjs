import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFileSync} from 'node:fs';
const report=readFileSync(new URL('../../kaspi-report-v2.js',import.meta.url),'utf8');
const source=report.slice(report.indexOf('const productReportStores='),report.indexOf('const selectedReportViews='));
function fixture(prepared=false){
 const results={innerHTML:''},form={hidden:true,elements:{from:{focus(){}},to:{}}},listeners=new Map();
 const root={hidden:false,innerHTML:'',querySelector:s=>s==='[data-product-report-results]'?results:form,querySelectorAll:()=>[],addEventListener:(key,fn)=>listeners.set(key,fn)};
 const reports={dataset:{reportMode:'products'},classList:{contains:()=>true}};
 const products=Array.from({length:75},(_,i)=>({id:String(i),name:'Товар '+i,wb:'sku'+i}));
 const metrics=new Map(products.map((p,i)=>[p.id,{sources:{WB:{qty:5,profit:i+1,detail:{profitKnown:true}}}}]));
 metrics.coverage={WB:'ready'};let requests=0,closes=0,audit,orderRequests=0;const urls=[];
 const window={PRODUCT_REPORT_PREPARED:prepared,WB3_ONLY:true,refreshProductPeriodStats:async()=>{requests++;return metrics},openWbOperationAudit:(...args)=>audit=args};
 products.push({id:'new',name:'Новый заказ',wb:'new'});
 const ctx={window,MILLIONER_API:'',apiJson:async url=>{urls.push(url);orderRequests++;if(prepared){assert.match(url,/product-report-prepared/);const q=new URL(url,'http://localhost').searchParams,from=q.get('allTime')==='1'?Date.parse('2024-01-01T00:00:00+05:00'):Number(q.get('from')),totalDays=(Number(q.get('to'))-from)/86400000;return {ok:true,market:'WB',coverage:q.get('allTime')==='1'?'partial':'ready',orderCoverage:'ready',from,totalDays,days:q.get('allTime')==='1'?30:totalDays,orderDays:12,rows:[...products.filter(p=>p.id!=='new').map((p,i)=>({productId:p.id,orderedQty:i===74?11:5,buyouts:metrics.get(p.id).sources.WB})),{productId:'new',orderedQty:8}]}}return{ok:true,rows:[{market:'WB',productId:'74',qty:11},{market:'WB',productId:'new',qty:8}],history:[{market:'WB',ranges:[]}]}},state:{products},reportPeriod:30,periodBounds:()=>({start:Date.parse('2026-12-01T00:00:00+05:00'),end:Date.parse('2026-12-28T00:00:00+05:00')}),periodCacheKey:String,storeTitle:String,esc:String,wbReportAmount:n=>n+' ₸',normalizeName:s=>s,productSearchHaystack:p=>p.name,console,closeModal:()=>closes++,showSheet(){throw Error('Product report must not open a modal')},document:{getElementById:id=>id==='productReportPage'?root:id==='reports'?reports:null}};
 vm.createContext(ctx);vm.runInContext(source,ctx);
 return {root,reports,results,listeners,window,requests:()=>requests,orderRequests:()=>orderRequests,closes:()=>closes,audit:()=>audit,metrics,urls};
}
test('product report mounts in the full page, shows all 75 profit rows, retains search and returns from audit',async()=>{
 const f=fixture();f.window.ensureProductSalesReport();await new Promise(resolve=>setImmediate(resolve));
 assert.equal(f.requests(),1);
 assert.equal((f.results.innerHTML.match(/data-product-report-item=/g)||[]).length,75);
 assert.ok(f.results.innerHTML.indexOf('75 ₸')<f.results.innerHTML.indexOf('1 ₸'));
 assert.doesNotMatch(f.root.innerHTML,/data-report-sheet/);
 assert.equal(f.window.activeProductSalesReport(30,null),true);
 f.reports.dataset.reportMode='reports';f.root.hidden=true;
 assert.equal(f.window.activeProductSalesReport(30,null),false);
 f.reports.dataset.reportMode='products';f.root.hidden=false;f.window.ensureProductSalesReport();
 assert.equal(f.requests(),1);
 const button={dataset:{productReportAudit:'WB',productId:'74'},hasAttribute:()=>false};
 f.listeners.get('click')({target:{closest:()=>button}});
 f.audit()[3].backToReport();assert.equal(f.closes(),1);
 assert.equal((f.results.innerHTML.match(/data-product-report-item=/g)||[]).length,75);
 f.listeners.get('input')({target:{matches:()=>true,value:'Товар 74'}});
 assert.equal((f.results.innerHTML.match(/data-product-report-item=/g)||[]).length,1);
});


test('legacy report displays only realized sales and does not load ordered-only products',async()=>{
 const f=fixture();f.window.ensureProductSalesReport();await new Promise(r=>setImmediate(r));
 assert.equal(f.orderRequests(),0);
 assert.doesNotMatch(f.root.innerHTML,/data-product-report-quantity|Переключить количество|Выкупы|Заказы/);
 assert.match(f.root.innerHTML,/<option value="qty">Продано<\/option>/);
 assert.match(f.results.innerHTML,/75 ₸.*?5 шт\./);
 assert.doesNotMatch(f.results.innerHTML,/Новый заказ|Заказы:|Выкупы:/);
 f.listeners.get('change')({target:{matches:()=>true,value:'qty'}});
 assert.equal(f.orderRequests(),0);
 assert.equal(f.requests(),1);
});

test('prepared report ignores ordered quantities and counts saved buyout days only',async()=>{
 const f=fixture(true);f.window.ensureProductSalesReport();await new Promise(r=>setImmediate(r));
 assert.equal(f.requests(),0);assert.equal(f.orderRequests(),1);
 assert.match(f.results.innerHTML,/Дневные отчёты: 30 \/ 30/);
 assert.match(f.results.innerHTML,/75 ₸.*?5 шт\./);
 assert.doesNotMatch(f.results.innerHTML,/Новый заказ|11 шт\.|Заказы:|Выкупы:/);
 assert.doesNotMatch(f.root.innerHTML,/data-product-report-quantity|Выкупы|Заказы/);
 f.listeners.get('change')({target:{matches:()=>true,value:'qty'}});
 assert.doesNotMatch(f.results.innerHTML,/Новый заказ|11 шт\./);
 assert.equal(f.orderRequests(),1);assert.equal(f.requests(),0);
});

test('compact sign and sort controls keep both directions and all sign filters without reloading',async()=>{
 const f=fixture();
 f.metrics.get('0').sources.WB.profit=-1;
 f.metrics.get('1').sources.WB.qty=22;
 f.metrics.get('2').sources.WB.qty=1;
 f.window.ensureProductSalesReport();await new Promise(r=>setImmediate(r));
 assert.equal((f.root.innerHTML.match(/data-product-report-sign/g)||[]).length,1);
 assert.equal((f.root.innerHTML.match(/<option value="profit">Прибыль<\/option>/g)||[]).length,1);
 assert.doesNotMatch(f.root.innerHTML,/Прибыль [↑↓]|Продано [↑↓]/);
 const click=(attr)=>{const b={dataset:{},hasAttribute:key=>key===attr,setAttribute(){}};f.listeners.get('click')({target:{closest:()=>b}});return b.textContent;};
 const ids=()=>[...f.results.innerHTML.matchAll(/data-product-report-item="([^"]+)"/g)].map(m=>m[1]);
 assert.equal(ids()[0],'74');
 assert.equal(click('data-product-report-direction'),'↑');
 assert.equal(ids()[0],'0');
 f.listeners.get('change')({target:{matches:()=>true,value:'qty'}});
 assert.equal(ids()[0],'2');
 assert.equal(click('data-product-report-direction'),'↓');
 assert.equal(ids()[0],'1');
 assert.equal(click('data-product-report-sign'),'В плюс');
 assert.equal(ids().length,74);assert.ok(!ids().includes('0'));
 assert.equal(click('data-product-report-sign'),'В минус');assert.deepEqual(ids(),['0']);
 assert.equal(click('data-product-report-sign'),'Все');assert.equal(ids().length,75);
 assert.equal(f.requests(),1);assert.equal(f.orderRequests(),0);
});

test('long prepared periods use real ranges, and ranking updates after sort and search',async()=>{
 const f=fixture(true);f.window.ensureProductSalesReport();await new Promise(r=>setImmediate(r));
 for(const [days,label] of [[180,'Полгода'],[365,'Год'],[-2,'Всё время']])assert.ok(f.root.innerHTML.includes('data-product-report-days="'+days+'">'+label));
 const ranks=()=>[...f.results.innerHTML.matchAll(/aria-label="Позиция (\d+)"/g)].map(m=>Number(m[1]));
 assert.deepEqual(ranks(),Array.from({length:75},(_,i)=>i+1));
 for(const days of [180,365,-2]){
  const b={dataset:{productReportDays:String(days)},hasAttribute:()=>false};
  f.listeners.get('click')({target:{closest:()=>b}});await new Promise(r=>setImmediate(r));
  const q=new URL(f.urls.at(-1),'http://localhost').searchParams;
  if(days===-2){assert.equal(q.get('allTime'),'1');assert.equal(q.has('from'),false);assert.match(f.results.innerHTML,/история с 01.01.2024/);}
  else assert.equal(Number(q.get('to'))-Number(q.get('from')),days*86400000);
 }
 const audit={dataset:{productReportAudit:'WB',productId:'74'},hasAttribute:()=>false};
 f.listeners.get('click')({target:{closest:()=>audit}});assert.equal(f.audit()[1],'all');
 const arrow={dataset:{},hasAttribute:k=>k==='data-product-report-direction',setAttribute(){}};
 f.listeners.get('click')({target:{closest:()=>arrow}});
 assert.match(f.results.innerHTML,/data-product-report-item="0"[^>]*>.*?aria-label="Позиция 1"/);
 f.listeners.get('input')({target:{matches:()=>true,value:'Товар 74'}});
 assert.deepEqual(ranks(),[1]);assert.equal(f.requests(),0);assert.equal(f.orderRequests(),4);
});

test('Kaspi audit is offered only for linked Kaspi products and uses the selected saved period',()=>{
 const ctx={window:{},state:{},productReportAllTime:-2,productReportBounds:()=>({start:Date.parse('2025-01-01T00:00:00+05:00'),end:Date.parse('2026-12-29T00:00:00+05:00')}),productReportStoreName:String,esc:String,productReportMoney:String,productReportQtyText:String};
 vm.createContext(ctx);
 vm.runInContext(report.slice(report.indexOf('function productReportCard('),report.indexOf('async function collectKaspiProductAudit(')),ctx);
 const row={item:{id:'pink',name:'Розовый'},parts:[{market:'Kaspi',linked:true,coverage:'ready'},{market:'Ozon',linked:true,coverage:'ready'},{market:'WB',linked:false,coverage:'missing'}]};
 const html=ctx.productReportCard(row,new Set(),1);
 assert.match(html,/data-product-report-audit="Kaspi" data-product-id="pink"/);
 assert.doesNotMatch(html,/data-product-report-audit="Ozon"|data-product-report-audit="WB"/);
 const range=ctx.kaspiProductAuditRange({days:-2,preparedStores:[{market:'Kaspi',from:Date.parse('2024-10-01T00:00:00+05:00')}]});
 assert.equal(range.from,'2024-10-01');assert.equal(range.to,'2026-12-28');
});

test('Kaspi button opens a real audit sheet, lists only selected-product sales and returns to the report',async()=>{
 const body={innerHTML:''},listeners=new Map(),root={isConnected:true,querySelector:()=>body,addEventListener:(k,f)=>listeners.set(k,f)};
 let sheet='',loaded=[],returned=0;
 const ctx={document:{getElementById:id=>id==='kaspiProductAudit'?root:{classList:{contains:()=>true}}},showSheet:html=>{sheet=html},esc:String,money:v=>String(v)+' ₸',loadKaspiOrders:async(days,{range})=>{loaded.push({days,range});return{orders:[]}},kaspiProductAuditRange:()=>({from:'2026-12-01',to:'2026-12-28'}),collectKaspiProductAudit:async(_snap,_range,id)=>{assert.equal(id,'pink');return {totals:{qty:2,revenue:2000,cost:200,fees:300,ads:30,profit:1470,commission:200,delivery:80,kaspiPay:19,otherFees:1},orders:[{code:'123',qty:2}],historyIncomplete:false}},kaspiBuyoutCard:order=>'<div>Продажа '+order.code+'</div>'};
 vm.createContext(ctx);vm.runInContext(report.slice(report.indexOf('let kaspiProductAuditSession='),report.indexOf('function paintProductReport()')),ctx);
 await ctx.openKaspiProductAudit({id:'pink',name:'Розовый'},{metrics:new Map()},()=>returned++);
 assert.match(sheet,/Розовый/);assert.match(sheet,/01\.12\.2026 — 28\.12\.2026/);
 assert.deepEqual(loaded,[{days:0,range:{from:'2026-12-01',to:'2026-12-28'}}]);
 assert.match(body.innerHTML,/Продано.*2 шт\./);assert.match(body.innerHTML,/Прибыль.*1470 ₸/);assert.match(body.innerHTML,/Продажа 123/);
 listeners.get('click')({target:{closest:()=>({hasAttribute:k=>k==='data-kaspi-audit-back'})}});
 assert.equal(returned,1);
});
