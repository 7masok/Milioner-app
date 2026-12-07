import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
const source=readFileSync(new URL('../../product-sales-trend-v1.js',import.meta.url),'utf8'),DAY=86400000,NOW=Date.parse('2026-10-16T10:23:00+05:00');
function fixture(){let days=7,sheet='',open=false,root=null,renders=0;const products=[{id:'a',name:'Крылья',kaspi:'a'},{id:'b',name:'Нож',kaspi:'b'},{id:'new',name:'Новый',kaspi:'new'},{id:'u',name:'Без данных',wb:'u'}],history=[{market:'Kaspi',firstDate:1,lastDate:NOW}],rows=[{market:'Kaspi',productId:'a',day:'2026-10-08',qty:20},{market:'Kaspi',productId:'a',day:'2026-10-15',qty:12},{market:'Kaspi',productId:'b',day:'2026-10-08',qty:10},{market:'Kaspi',productId:'b',day:'2026-10-15',qty:20},{market:'Kaspi',productId:'new',day:'2026-10-15',qty:3}];let loads=0;
 class Clock extends Date{static now(){return NOW;}}
 const ctx={window:{loadOzonProductOrderSeries:async()=>({rows:[],history:[]})},Date:Clock,console,MILLIONER_API:'',apiJson:async()=>{loads++;return{ok:true,rows,history}},productRankSpec:()=>({days,key:String(days)}),prod:id=>products.find(p=>p.id===id),renderProducts:()=>{renders++},document:{getElementById(id){if(id==='products')return{classList:{contains:()=>true}};if(id==='modal')return{classList:{contains:()=>open}};if(id==='productSalesTrendSheet')return root;return null}},showSheet(html){sheet=html;open=true;const request=html.match(/data-request="([^"]+)"/);root=request?{dataset:{request:request[1]}}:null}};
 vm.runInNewContext(source,ctx);return{ctx,products,rows,history,api:ctx.window.ProductSalesTrend,get sheet(){return sheet},get loads(){return loads},get renders(){return renders},close(){open=false},set days(v){days=v}};
}
const snapshot=(rows,history=[{market:'Kaspi',firstDate:1,lastDate:NOW}])=>({rows,history});
test('Almaty full-day windows exclude today, cross years and support the selected 1–365 days',()=>{const {api}=fixture();const b=api.bounds(7,NOW);assert.equal(b.range.from,'2026-10-02');assert.equal(b.range.to,'2026-10-16');assert.equal(new Date(b.end).toISOString(),'2026-10-15T19:00:00.000Z');assert.equal(b.middle-b.start,7*DAY);assert.equal(b.end-b.middle,7*DAY);assert.equal(api.bounds(365,NOW).end-api.bounds(365,NOW).start,730*DAY);const jan=api.bounds(1,Date.parse('2027-01-01T00:01:00+05:00'));assert.equal(jan.range.from,'2026-12-30');});
test('12 versus 20 is -40%, and 100 orders today neither affect the comparison nor claim an idle spell',()=>{const {api,products,rows,history}=fixture(),b=api.bounds(7,NOW);rows.push({market:'Kaspi',productId:'a',day:'2026-10-16',qty:100});const m=api.metric(products[0],snapshot(rows,history),b);assert.equal(m.current,12);assert.equal(m.previous,20);assert.equal(m.pct,-40);assert.equal(m.idleDays,0);assert.equal(api.label(m),'↓ -40%');});
test('complete disappearance, zero baseline and zero/zero are distinct states without infinity',()=>{const {api,products}=fixture(),b=api.bounds(7,NOW),p=products[0];const lost=api.metric(p,snapshot([{market:'Kaspi',productId:'a',day:'2026-10-07',qty:8}]),b);assert.equal(lost.pct,-100);assert.equal(lost.idleDays,8);assert.equal(lost.idleAtLeast,false);const fresh=api.metric(p,snapshot([{market:'Kaspi',productId:'a',day:'2026-10-15',qty:3}]),b);assert.equal(fresh.pct,null);assert.equal(api.label(fresh),'Новые заказы');const empty=api.metric(p,snapshot([]),b);assert.equal(empty.pct,null);assert.equal(api.label(empty),'Без заказов');assert.equal(empty.idleDays,14);assert.equal(empty.idleAtLeast,true);});
test('missing history or ambiguous WB identity cannot look like a 100% fall, and unknown days remain gaps',()=>{const {api,products,rows,history}=fixture(),b=api.bounds(7,NOW),p={...products[0],wb:'same'};const partial=[...history,{market:'WB',firstDate:b.middle,lastDate:NOW}];let m=api.metric(p,snapshot(rows,partial),b);assert.equal(m.status,'unknown');assert.equal(m.current,null);assert.equal(m.pct,null);assert.equal(m.series[0].previous,null);assert.equal(m.series[0].current,0);m=api.metric(p,{...snapshot(rows,[...history,{market:'WB',firstDate:1,lastDate:NOW}]),uncertain:[{market:'WB',productId:'a'}]},b);assert.equal(m.status,'unknown');assert.equal(m.pct,null);assert.equal(m.idleDays,null);});
test('same-period searches reuse one request and decline sorting keeps unknown/new products after comparable ones',async()=>{const f=fixture();await Promise.all([f.ctx.window.ensureProductSalesTrends({days:7}),f.ctx.window.ensureProductSalesTrends({days:7})]);assert.equal(f.loads,1);assert.equal(f.renders,1);let products=[...f.products];products.sort((a,b)=>f.ctx.window.compareProductSalesTrends(a,b,'desc',{days:7}));assert.deepEqual(products.slice(0,2).map(p=>p.id),['a','b']);products.sort((a,b)=>f.ctx.window.compareProductSalesTrends(a,b,'asc',{days:7}));assert.deepEqual(products.slice(0,2).map(p=>p.id),['b','a']);await f.ctx.window.ensureProductSalesTrends({days:7});assert.equal(f.loads,1);});
test('trend button stops the product-card click and chart shows dates and exact daily values',async()=>{const f=fixture();await f.ctx.window.ensureProductSalesTrends({days:7});const html=f.ctx.window.productSalesTrendHtml(f.products[0],{days:7});assert.match(html,/event.stopPropagation/);assert.match(html,/↓ -40%/);await f.ctx.window.openProductSalesTrend('a');assert.match(f.sheet,/<svg/);assert.match(f.sheet,/12 шт. →|20 шт. → стало 12 шт./);assert.match(f.sheet,/09.10 — 15.10/);assert.match(f.sheet,/02.10 — 08.10/);assert.match(f.sheet,/<table>/);assert.match(f.sheet,/Сегодняшний день в процент не входит/);});
test('a response after closing the chart or selecting another period cannot reopen stale details',async()=>{for(const action of ['close','period']){const f=fixture();let finish;f.ctx.apiJson=()=>new Promise(resolve=>{finish=resolve});const promise=f.ctx.window.openProductSalesTrend('a'),loading=f.sheet;if(action==='close')f.close();else f.days=30;finish({rows:f.rows,history:f.history});await promise;assert.equal(f.sheet,loading);}});
test('variant group trends sum their child sizes without duplicating unrelated products',async()=>{const f=fixture();f.products.push({id:'group',name:'Размеры',kind:'variant-group'});f.products[0].variantGroupId='group';f.products[1].variantGroupId='group';f.ctx.state={products:f.products};await f.ctx.window.ensureProductSalesTrends({days:7});const html=f.ctx.window.productSalesTrendHtml(f.products.at(-1),{days:7});assert.match(html,/↑ \+6,7%/);});

test('Ozon placed orders use created_at and actual quantities, including cancellations, with account/posting deduplication',async()=>{
 const text=readFileSync(new URL('../../kaspi-status-compat-v1.js',import.meta.url),'utf8'),start=text.indexOf('  window.loadOzonProductOrderSeries='),end=text.indexOf('\n  };',start)+6,bridge=text.slice(start,end);
 const product={id:'a',ozon:'offer'},posting=(number,date,status,qty)=>({posting_number:number,created_at:date,status,delivered_date:'2026-10-16T12:00:00Z',products:[{sku:'sku',offer_id:'offer',quantity:qty}]}),cancelled=posting('p1','2026-10-08T19:01:00Z','cancelled',3);
 const payload={configured:true,accounts:[{account:'one',postings:{from:'2026-09-01T00:00:00Z',to:'2026-10-16T08:00:00Z',rows:[cancelled,cancelled,posting('p2','2026-10-08T12:00:00Z','delivered',2),posting('too-old','2026-08-01T00:00:00Z','delivered',8)]}},{account:'two',postings:{from:'2026-09-02T00:00:00Z',to:'2026-10-16T07:00:00Z',rows:[cancelled]}}]};
 const ctx={window:{},state:{products:[product]},ozonKeys:p=>[p.ozon],loadOzonProfitData:async()=>payload,ozonProfitModel(){throw Error('Orders do not read financial sales')}};vm.runInNewContext(bridge,ctx);const before=JSON.stringify(payload),out=await ctx.window.loadOzonProductOrderSeries({from:'2026-10-02',to:'2026-10-16'});
 assert.deepEqual(Array.from(out.rows,r=>[r.day,r.qty]),[['2026-10-09',3],['2026-10-08',2],['2026-10-09',3]]);assert.equal(JSON.stringify(payload),before);assert.equal(out.history[0].firstDate,Date.parse('2026-09-02T00:00:00Z'));assert.equal(out.history[0].lastDate,Date.parse('2026-10-16T07:00:00Z'));
 // A missing original date or an ambiguous product must not become zero demand.
 payload.accounts[0].postings.rows.push(posting('bad-date','','new',1));const uncertain=await ctx.window.loadOzonProductOrderSeries({from:'2026-10-02',to:'2026-10-16'});assert.equal(uncertain.uncertain[0].productId,'a');
});
test('the existing filter persists decline ordering and selected days without writing warehouse state',()=>{
 const html=readFileSync(new URL('../../index.html',import.meta.url),'utf8'),line=n=>html.split('\n').find(s=>s.startsWith('function '+n+'('));let sheet='',saved=null,requested=0;
 const fields={productRankMetric:{value:'decline'},productRankDaysInput:{value:'14'},productRankDirectionInput:{value:'desc'}};
 const ctx={productRankSort:'decline',productRankDays:7,productRankDirection:'desc',productRankStatsErrorKey:'',productCardProfitStats:null,productCardProfitStatsKey:'',productCardProfitStatsAt:0,productPage:3,document:{getElementById:id=>fields[id]},showSheet:s=>{sheet=s},rememberProductUi:patch=>{saved=patch},closeModal(){},syncProductRankButton(){},productRankHint:()=>'',productUiFrame:fn=>fn(),renderProducts(){},ensureProductRankStats(){requested++},alert:s=>{throw Error(s)},save(){throw Error('Filter must not write stock')}};
 vm.runInNewContext(line('openProductRankFilter')+'\n'+line('applyProductRankFilter'),ctx);ctx.openProductRankFilter();assert.match(sheet,/<option value="decline" selected>Падение заказов, %/);ctx.applyProductRankFilter();assert.equal(saved.rankSort,'decline');assert.equal(saved.rankDays,14);assert.equal(saved.rankDirection,'desc');assert.equal(saved.page,1);assert.equal(requested,1);assert.match(html,/savedRankSort=\['sales','buyouts','profit','decline','growth','idle','orderIdle','links'\]/);
});

test('a real source history gap remains unknown but adjoining intervals permit a percentage',()=>{
 const {api,products,rows}=fixture(),b=api.bounds(7,NOW),p={...products[0],wb:'same'};
 const history=[{market:'Kaspi',firstDate:1,lastDate:NOW},{market:'WB',firstDate:1,lastDate:NOW,ranges:[{from:1,to:b.middle},{from:b.middle+DAY,to:NOW}]}];
 assert.equal(api.metric(p,snapshot(rows,history),b).status,'unknown');
 history[1].ranges[1].from=b.middle;
 assert.equal(api.metric(p,snapshot(rows,history),b).pct,-40);
});
test('compact card and details explicitly say orders while the source uses placed-order cache',async()=>{
 const f=fixture();let request='';f.ctx.apiJson=async url=>{request=url;return{ok:true,rows:f.rows,history:f.history}};await f.ctx.window.ensureProductSalesTrends({days:7});assert.match(request,/product-order-series/);assert.doesNotMatch(request,/wb-product-sales-series/);
 assert.match(f.ctx.window.productSalesTrendHtml(f.products[0],{days:7}),/Заказы 12 шт\. · ↓ -40%/);await f.ctx.window.openProductSalesTrend('a');assert.match(f.sheet,/Количество заказанных штук по дате оформления/);assert.match(f.sheet,/Последующая отмена или возврат не убирает исходный заказ/);assert.doesNotMatch(f.sheet,/завершённым продажам/);
});

test('growth and decline sort the same known percentages in opposite directions without moving unknown data first',async()=>{
 const f=fixture();await f.ctx.window.ensureProductSalesTrends({days:7});
 for(const [mode,expected]of [['growth',['b','a']],['decline',['a','b']]]){
  const compare=mode==='growth'?f.ctx.window.compareProductOrderGrowth:f.ctx.window.compareProductSalesTrends;
  const rows=[...f.products].sort((a,b)=>compare(a,b,'desc',{days:7}));assert.deepEqual(rows.slice(0,2).map(p=>p.id),expected);
  const reversed=[...f.products].sort((a,b)=>compare(a,b,'asc',{days:7}));assert.deepEqual(reversed.slice(0,2).map(p=>p.id),[...expected].reverse());
 }
});
test('days without recorded sales use all available sale dates, separate from orders and selected comparison window',async()=>{
 const f=fixture();let reads=0;f.ctx.apiJson=async url=>{reads++;assert.match(url,/product-sale-recency/);return{ok:true,rows:[{productId:'a',lastSaleAt:Date.parse('2026-09-01T12:00:00+05:00')},{productId:'b',lastSaleAt:Date.parse('2026-10-16T00:01:00+05:00')},{productId:'new',lastSaleAt:Date.parse('2026-10-15T23:59:00+05:00')}]}};
 await Promise.all([f.ctx.window.ensureProductSaleIdleStats(),f.ctx.window.ensureProductSaleIdleStats()]);assert.equal(reads,1);
 const compare=f.ctx.window.compareProductSaleIdleDays,rows=[...f.products];rows.sort((a,b)=>compare(a,b,'desc',{days:7}));assert.deepEqual(rows.map(p=>p.id),['a','new','b','u']);
 assert.match(f.ctx.window.productSaleIdleHtml(f.products[0],{days:7}),/45 дн./);assert.match(f.ctx.window.productSaleIdleHtml(f.products[1],{days:365}),/0 дн./);assert.match(f.ctx.window.productSaleIdleHtml(f.products[3],{days:7}),/Нет учтённых продаж/);
 rows.sort((a,b)=>compare(a,b,'asc',{days:7}));assert.deepEqual(rows.map(p=>p.id),['b','new','a','u']);
 f.products.push({id:'group',kind:'variant-group',name:'Размеры'});f.products[0].variantGroupId='group';f.products[1].variantGroupId='group';f.ctx.state={products:f.products};assert.match(f.ctx.window.productSaleIdleHtml(f.products.at(-1),{days:7}),/0 дн./);
 await f.ctx.window.ensureProductSaleIdleStats();assert.equal(reads,1);
});
test('failure to read last sales stays unknown and never retries once per render',async()=>{
 const f=fixture();let reads=0;f.ctx.apiJson=async()=>{reads++;throw Error('offline')};
 await f.ctx.window.ensureProductSaleIdleStats();await f.ctx.window.ensureProductSaleIdleStats();assert.equal(reads,1);
 assert.match(f.ctx.window.productSaleIdleHtml(f.products[0],{days:7}),/Последняя продажа —/);assert.doesNotMatch(f.ctx.window.productSaleIdleHtml(f.products[0],{days:7}),/0 дн.|Нет учтённых/);
});
test('new sort modes persist alongside category and do not write warehouse state',()=>{
 const html=readFileSync(new URL('../../index.html',import.meta.url),'utf8'),line=n=>html.split('\n').find(s=>s.startsWith('function '+n+'('));
 for(const mode of ['buyouts','growth','idle']){
  let saved,sheet='';const ctx={productRankSort:mode,productRankDays:30,productRankDirection:'desc',productRankStatsErrorKey:'',productCardProfitStats:null,productCardProfitStatsKey:'',productCardProfitStatsAt:0,productPage:2,document:{getElementById:id=>({productRankMetric:{value:mode},productRankDaysInput:{value:'14'},productRankDirectionInput:{value:'asc'}}[id])},showSheet:x=>{sheet=x},rememberProductUi:x=>{saved=x},closeModal(){},syncProductRankButton(){},productUiFrame:fn=>fn(),renderProducts(){},ensureProductRankStats(){},alert:x=>{throw Error(x)},save(){throw Error('No warehouse writes')}};
  vm.runInNewContext(['productRankHint','openProductRankFilter','applyProductRankFilter'].map(line).join('\n'),ctx);ctx.openProductRankFilter();assert.match(sheet,new RegExp('value="'+mode+'" selected'));
  ctx.applyProductRankFilter();assert.equal(saved.rankSort,mode);assert.equal(saved.rankDays,14);assert.equal(saved.rankDirection,'asc');assert.equal(saved.page,1);assert.equal(Object.hasOwn(saved,'categoryFilter'),false);
 }
});

test('days without orders sort known gaps before unknown history and show lower bounds honestly',async()=>{
 const f=fixture();await f.ctx.window.ensureProductSalesTrends({days:7});
 const api=f.ctx.window,unknown={id:'unknown',name:'Unknown',wb:'missing'};
 const sorted=[unknown,...f.products].sort((a,b)=>api.compareProductOrderIdleDays(a,b,'desc',{days:7}));
 assert.notEqual(sorted[0].id,'unknown');assert.equal(sorted.at(-1).id,'unknown');
 assert.match(api.productOrderIdleHtml(unknown,{days:7}),/Без заказов <b>—/);
 assert.match(api.productOrderIdleHtml(f.products[0],{days:7}),/Без заказов <b>0 дн\./);
 const reverse=[...f.products].sort((a,b)=>api.compareProductOrderIdleDays(a,b,'asc',{days:7}));
 assert.equal(reverse[0].id,'a');
});

test('confirmed zero orders stays visible even when the buyout count is positive',async()=>{
 const f=fixture(),p=f.products[0];
 f.ctx.apiJson=async()=>({ok:true,rows:[],history:[{market:'Kaspi',firstDate:NOW-60*DAY,lastDate:NOW+DAY}],uncertain:[]});
 await f.ctx.window.ensureProductSalesTrends({days:7});
 assert.match(f.ctx.window.productSalesTrendHtml(p,{days:7}),/Заказы 0 шт\./);
 assert.doesNotMatch(f.ctx.window.productSalesTrendHtml(p,{days:7}),/Выкупы|Продано/);
 const html=readFileSync(new URL('../../index.html',import.meta.url),'utf8');
 const card=html.split('\n').find(x=>x.startsWith('function productCard('));
 Object.assign(f.ctx,{productSalesTrendHtml:f.ctx.window.productSalesTrendHtml,productCardUnitCost:()=>288,
   productStoreLinksHtml:()=>'',wbRelinkNotice:()=>'',productRankSort:'sales',isBundleProduct:()=>false,fmt:String,esc:String});
 vm.runInNewContext(card,f.ctx);
 const spec={days:7,dayCount:7,label:'7 дней'},finance={qty:10,profit:4525,unitProfit:452.5};
 const rendered=f.ctx.productCard(p,finance,spec,0,true,{physical:0,transit:0,warehouse:0},finance,true);
 assert.match(rendered,/Заказы 0 шт\..*Выкупы · 7 дней: 10 шт\./);
 assert.doesNotMatch(rendered,/Продано/);
});
