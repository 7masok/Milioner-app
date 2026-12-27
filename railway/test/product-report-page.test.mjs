import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFileSync} from 'node:fs';
const report=readFileSync(new URL('../../kaspi-report-v2.js',import.meta.url),'utf8');
const source=report.slice(report.indexOf('const productReportStores='),report.indexOf('const selectedReportViews='));
function fixture(){
 const results={innerHTML:''},form={hidden:true,elements:{from:{focus(){}},to:{}}},listeners=new Map();
 const root={hidden:false,innerHTML:'',querySelector:s=>s==='[data-product-report-results]'?results:form,querySelectorAll:()=>[],addEventListener:(key,fn)=>listeners.set(key,fn)};
 const reports={dataset:{reportMode:'products'},classList:{contains:()=>true}};
 const products=Array.from({length:75},(_,i)=>({id:String(i),name:'Товар '+i,wb:'sku'+i}));
 const metrics=new Map(products.map((p,i)=>[p.id,{sources:{WB:{qty:5,profit:i+1,detail:{profitKnown:true}}}}]));
 metrics.coverage={WB:'ready'};let requests=0,closes=0,audit;
 const window={WB3_ONLY:true,refreshProductPeriodStats:async()=>{requests++;return metrics},openWbOperationAudit:(...args)=>audit=args};
 const ctx={window,state:{products},reportPeriod:30,periodBounds:()=>({start:Date.parse('2026-12-01T00:00:00+05:00'),end:Date.parse('2026-12-28T00:00:00+05:00')}),periodCacheKey:String,storeTitle:String,esc:String,wbReportAmount:n=>n+' ₸',normalizeName:s=>s,productSearchHaystack:p=>p.name,console,closeModal:()=>closes++,showSheet(){throw Error('Product report must not open a modal')},document:{getElementById:id=>id==='productReportPage'?root:id==='reports'?reports:null}};
 vm.createContext(ctx);vm.runInContext(source,ctx);
 return {root,reports,results,listeners,window,requests:()=>requests,closes:()=>closes,audit:()=>audit};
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
