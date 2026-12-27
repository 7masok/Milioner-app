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
 metrics.coverage={WB:'ready'};let requests=0,closes=0,audit,orderRequests=0;
 const window={PRODUCT_REPORT_PREPARED:prepared,WB3_ONLY:true,refreshProductPeriodStats:async()=>{requests++;return metrics},openWbOperationAudit:(...args)=>audit=args};
 products.push({id:'new',name:'Новый заказ',wb:'new'});
 const ctx={window,MILLIONER_API:'',apiJson:async url=>{orderRequests++;if(prepared){assert.match(url,/product-report-prepared/);return {ok:true,market:'WB',coverage:'ready',orderCoverage:'ready',totalDays:30,days:30,orderDays:30,rows:[...products.filter(p=>p.id!=='new').map((p,i)=>({productId:p.id,orderedQty:i===74?11:5,buyouts:metrics.get(p.id).sources.WB})),{productId:'new',orderedQty:8}]}}return{ok:true,rows:[{market:'WB',productId:'74',qty:11},{market:'WB',productId:'new',qty:8}],history:[{market:'WB',ranges:[]}]}},state:{products},reportPeriod:30,periodBounds:()=>({start:Date.parse('2026-12-01T00:00:00+05:00'),end:Date.parse('2026-12-28T00:00:00+05:00')}),periodCacheKey:String,storeTitle:String,esc:String,wbReportAmount:n=>n+' ₸',normalizeName:s=>s,productSearchHaystack:p=>p.name,console,closeModal:()=>closes++,showSheet(){throw Error('Product report must not open a modal')},document:{getElementById:id=>id==='productReportPage'?root:id==='reports'?reports:null}};
 vm.createContext(ctx);vm.runInContext(source,ctx);
 return {root,reports,results,listeners,window,requests:()=>requests,orderRequests:()=>orderRequests,closes:()=>closes,audit:()=>audit};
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


test('one quantity switch lazy-loads placed units including ordered-only rows and preserves realized profits',async()=>{
 const f=fixture();f.window.ensureProductSalesReport();await new Promise(r=>setImmediate(r));
 assert.equal(f.orderRequests(),0);assert.match(f.results.innerHTML,/75 ₸.*?5 шт\./);assert.doesNotMatch(f.results.innerHTML,/Новый заказ/);
 const button={dataset:{},hasAttribute:key=>key==='data-product-report-quantity',textContent:'Выкупы'};
 const click=()=>f.listeners.get('click')({target:{closest:()=>button}});
 click();await new Promise(r=>setImmediate(r));assert.equal(button.textContent,'Заказы');assert.equal(f.orderRequests(),1);
 assert.match(f.results.innerHTML,/75 ₸.*?≈ 11 шт\./);assert.match(f.results.innerHTML,/Новый заказ.*?≈ 8 шт\./);
 click();assert.equal(button.textContent,'Выкупы');assert.match(f.results.innerHTML,/75 ₸.*?5 шт\./);assert.doesNotMatch(f.results.innerHTML,/Новый заказ/);
 click();assert.equal(f.orderRequests(),1);
});

test('prepared full-page report loads one stored aggregate and switching quantities causes no raw request',async()=>{
 const f=fixture(true);f.window.ensureProductSalesReport();await new Promise(r=>setImmediate(r));
 assert.equal(f.requests(),0);assert.equal(f.orderRequests(),1);
 assert.match(f.results.innerHTML,/Дневные отчёты: 30 \/ 30/);assert.match(f.results.innerHTML,/75 ₸.*?5 шт\./);
 const button={dataset:{},hasAttribute:key=>key==='data-product-report-quantity',textContent:'Выкупы'},click=()=>f.listeners.get('click')({target:{closest:()=>button}});
 click();await new Promise(r=>setImmediate(r));assert.match(f.results.innerHTML,/75 ₸.*?11 шт\./);assert.match(f.results.innerHTML,/Новый заказ.*?8 шт\./);
 click();assert.match(f.results.innerHTML,/75 ₸.*?5 шт\./);assert.equal(f.orderRequests(),1);assert.equal(f.requests(),0);
});
