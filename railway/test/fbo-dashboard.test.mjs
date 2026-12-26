import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFileSync} from 'node:fs';
import {withFboPage} from '../src/fbo-page.js';
import {withGrowthAnalyticsPage} from '../src/growth-analytics-page.js';
import {emptyConfiguration,today} from '../src/ozon-planner/model.js';
process.env.APP_ADMIN_TOKEN='fbo-dashboard-fixture-only';
const {buildDashboard,dashboardConfiguration,createFboDashboardRouter}=await import('../src/ozon-planner/dashboard.js');
const {createSessionToken}=await import('../src/auth.js');
const {pool}=await import('../src/db.js');
const read=p=>readFileSync(new URL('../../'+p,import.meta.url),'utf8'),ctx={};vm.runInNewContext(read('fbo-dashboard-model.js'),ctx);const M=ctx.FboDashboardModel;
const addDay=(n)=>new Date(Date.parse(today()+'T00:00:00Z')+n*86400000).toISOString().slice(0,10);
function source({arrival=addDay(1),state='IN_TRANSIT'}={}){return {updated_at:Date.now(),attempt_at:1,last_error:'',payload:{asOf:today(),updatedAt:new Date().toISOString(),rows:[{sku:'123',name:'Стул',cluster:'Уфа',clusterId:'42',stock:10,daily:1}],stockRequestedSkus:['123'],missingOrderIds:[],supplies:[{orderId:'500',orderNumber:'500',supplyId:'600',state,orderState:state,cluster:'Уфа',clusterId:'42',warehouseId:'7',warehouse:'Уфа склад',dropoffId:'8',dropoffName:'Алматы',timeslotDay:today(),arrivalDate:arrival,items:[{sku:'123',name:'Стул',qty:5}]}]}}}
function config(){const c=emptyConfiguration();c.settings={cover:14,safety:5,ozonFloor:false};c.routes=[{cluster:'Уфа',prepare:0,travel:3,accept:0}];return c}
test('shared APK plan uses incoming dates, cover and cluster-specific routes without changing input',()=>{
 const s=source(),c=config(),before=JSON.stringify({s,c}),out=buildDashboard(s,{configuration:c});assert.equal(out.plans[0].lead,3);assert.equal(out.plans[0].qty,7);assert.equal(out.plans[0].inTransitQty,5);assert.equal(out.shipments[0].eta,addDay(1));assert.equal(JSON.stringify({s,c}),before);
 const late=buildDashboard(source({arrival:addDay(-1)}),{configuration:c});assert.equal(late.plans[0].qty,12);assert.equal(late.plans[0].awaitingQty,5);assert.equal(M.products(late)[0].transit,5);assert.equal(M.products(late)[0].uncertain,1);
 const accepted=buildDashboard(source({state:'ACCEPTANCE_AT_STORAGE_WAREHOUSE'}),{configuration:c});assert.equal(accepted.plans[0].qty,12);assert.equal(M.products(accepted)[0].transit,0);assert.equal(M.supplies(accepted)[0].rows[0].category,'acceptance');
});
test('defaults, manual scenario validation and missing durations remain explicit',()=>{
 assert.equal(dashboardConfiguration(null).settings.cover,14);assert.equal(dashboardConfiguration(null).settings.safety,5);
 const s=source();s.payload.supplies=[];const out=buildDashboard(s,null);assert.equal(out.plans[0].missing,'Ozon не вернул срок кросс-докинга');assert.equal(M.products(out)[0].need,null);assert.equal(M.products(out)[0].cover,10);
 const c=config(),x=dashboardConfiguration(c,{cover:20,routes:[{cluster:'Уфа',prepare:2,travel:6,accept:1}],items:[{stock:999}],plans:[{qty:999}]});assert.equal(x.settings.cover,20);assert.equal(x.routes[0].travel,6);assert.equal(x.items,undefined);assert.equal(c.routes[0].travel,3);
 for(const bad of [{cover:0},{safety:91},{routes:'bad'},{routes:[{cluster:'Уфа',prepare:0,travel:-1,accept:0}]}])assert.throws(()=>dashboardConfiguration(c,bad));
});
test('unknown stock/rate is not zero; one cluster cannot subtract another cluster incoming',()=>{
 const data={plans:[{item:{sku:'1',cluster:'А',clusterId:'10',stock:null,daily:null},missing:'Укажи текущий остаток',qty:0},{item:{sku:'2',cluster:'Б',clusterId:'20',stock:8,daily:2},r:2,lead:3,qty:7,missing:null,route:{travel:3}}],shipments:[{id:'one',source:'Ozon API',sku:'2',cluster:'Б',clusterId:'20',status:'in_transit',qty:4,eta:today(),category:'upcoming'},{id:'two',source:'Вручную',linkedOzonId:'one',sku:'2',cluster:'Б',clusterId:'20',status:'in_transit',qty:4,eta:today()}]};
 const rows=M.products(data);assert.equal(rows[0].stock,null);assert.equal(rows[0].need,null);assert.equal(rows[1].cover,4);assert.equal(rows[1].transit,4);const clusters=M.clusters(data);assert.equal(clusters.find(c=>c.name==='А').stockUnknown,1);assert.equal(clusters.find(c=>c.name==='Б').transit,4);assert.equal(M.supplies(data).length,1);
});
test('served page has 10 aligned destinations, FBO restoration and static scripts before auth',()=>{
 const page=withFboPage(withGrowthAnalyticsPage(read('index.html')));assert.equal((page.slice(page.indexOf('<nav>'),page.indexOf('</nav>')).match(/data-view="/g)||[]).length,10);assert.equal((page.match(/data-view="fbo"/g)||[]).length,1);assert.match(page,/'purchases','fbo','reports'/);assert.match(page,/activeView==='fbo'/);
 for(const f of ['fbo-dashboard-model.js','fbo-dashboard-v1.js','fbo-warehouse-v1.js'])assert.ok(page.indexOf('./'+f)<page.lastIndexOf('initOwnerAuth();'));assert.match(read('fbo-dashboard.css'),/grid-template-columns:repeat\(5,minmax\(0,1fr\)\)/);assert.match(read('fbo-dashboard.css'),/grid-template-rows:repeat\(2,55px\)/);assert.match(read('fbo-dashboard.css'),/safe-area-inset-bottom/);
});
test('owner read endpoint selects only one shop, reads cache, cannot pair or mutate business data',async()=>{
 const express=(await import('express')).default;let queries=[];const db={query:async(sql)=>{queries.push(sql);return{rows:[{configuration:config()}]}}};
 const app=express();app.use(express.json());app.use('/api/fbo-dashboard',createFboDashboardRouter({db,accounts:async()=>[{id:'Ozon',clientId:'private-id',label:'Первый магазин',credentials:{apiKey:'private-key'}},{id:'second',clientId:'other',label:'Второй'}],readSource:async account=>{assert.equal(account.id,'Ozon');return source()}}));app.use((err,req,res,next)=>res.status(err.status||500).json({ok:false,error:err.message}));const server=app.listen(0,'127.0.0.1');await new Promise(r=>server.on('listening',r));const base='http://127.0.0.1:'+server.address().port+'/api/fbo-dashboard/read',token=createSessionToken().token;
 const send=(body={},auth=token,origin='https://7masok.github.io')=>fetch(base,{method:'POST',headers:{'Content-Type':'application/json',Origin:origin,...(auth?{Authorization:'Bearer '+auth}:{})},body:JSON.stringify(body)});
 try{assert.equal((await send({},'')).status,401);assert.equal((await send({},token,'https://evil.invalid')).status,403);const response=await send({cover:14,stocks:[{stock:999}]});assert.equal(response.status,200);const result=await response.json();assert.equal(result.account.label,'Первый магазин');assert.equal(result.account.id,'Ozon');assert.equal(result.plans[0].item.stock,10);assert.ok(!JSON.stringify(result).includes('private-'));assert.ok(queries.every(sql=>sql.startsWith('SELECT ')));assert.equal((await send({cover:-1})).status,400)}finally{await new Promise(r=>server.close(r))}
});
test('switching scenarios aborts an older request and its late response cannot overwrite new plan',async()=>{
 const els=new Map(),el=id=>{if(!els.has(id))els.set(id,{dataset:{},innerHTML:'',textContent:'',value:'',checked:false,addEventListener(){},querySelectorAll:()=>[],classList:{contains:()=>true}});return els.get(id)};const requests=[];
 const c={window:{FboDashboardModel:M},MILLIONER_API:'',document:{getElementById:el,activeElement:null},localStorage:{getItem:()=>null,setItem(){}},AbortController,AbortSignal,Date,console,setTimeout,clearTimeout,fetch:(url,opts)=>new Promise(resolve=>requests.push({resolve,opts})),alert:msg=>{throw Error(msg)}};
 vm.runInNewContext(read('fbo-dashboard-v1.js'),c);const old=c.window.renderFboDashboard();el('fboCover').value='20';el('fboSafety').value='5';c.window.fboApplySettings();assert.equal(requests.length,2);assert.equal(requests[0].opts.signal.aborted,true);
 requests[1].resolve({ok:true,json:async()=>({ok:true,configured:true,account:{label:'Новый'},plans:[],shipments:[],settings:{cover:20,safety:5}})});await new Promise(r=>setTimeout(r,0));requests[0].resolve({ok:true,json:async()=>({ok:true,account:{label:'Старый'},plans:[]})});await old;assert.match(el('fboStore').textContent,/Новый/);assert.equal(el('fboCover').value,20);
});
test.after(()=>pool.end());

test('purchases lead into FBO supplies and cached cards open exact scoped order without stock writes',async()=>{
 const page=withFboPage(read('index.html'));assert.doesNotMatch(page,/id="ozonFboSuppliesBtn"/);assert.match(page,/ozon-fbo-v1.js\?v=20261029-full-catalog/);
 const els=new Map(),el=id=>{if(!els.has(id))els.set(id,{dataset:{},innerHTML:'',textContent:'',value:'',checked:false,addEventListener(){},querySelectorAll:()=>[],classList:{contains:()=>true}});return els.get(id)},calls=[],stored=new Map();
 const c={window:{FboDashboardModel:M,openOzonFboSupplies:id=>calls.push(['list',id]),openOzonFboSupplyOrder:(...args)=>calls.push(['order',...args])},MILLIONER_API:'',document:{getElementById:el,activeElement:null},localStorage:{getItem:()=>JSON.stringify({ui:{mode:'products',query:'old',cluster:'old'}}),setItem:(k,v)=>stored.set(k,v)},AbortController,AbortSignal,Date,console,setTimeout,clearTimeout,openView:view=>calls.push(['view',view]),fetch:async()=>({ok:true,json:async()=>({ok:true,account:{id:'shop A',label:'Мой Ozon'},plans:[],shipments:[{source:'Ozon API',id:'1',orderId:'123456789012345678',supplyId:'s',orderNumber:'Заявка',qty:2,category:'upcoming',cluster:'Уфа',status:'in_transit'}]})}),alert:msg=>assert.fail(msg)};
 vm.runInNewContext(read('fbo-dashboard-v1.js'),c);await c.window.renderFboDashboard();c.window.openFboSuppliesTab();assert.equal(el('fboSupplyActions').hidden,true);assert.equal(el('fboSupplyActions').innerHTML,'');assert.doesNotMatch(el('fboList').innerHTML,/data-fbo-order=/);assert.match(el('fboList').innerHTML,/Состав/);assert.equal(el('fboSearch').value,'');
 const ui=JSON.parse(stored.get('warehouseFboUiV1')).ui;assert.equal(ui.cluster,'');assert.equal(ui.mode,'supplies');assert.equal(ui.query,'');
 c.window.fboOpenSupplyAccounting();c.window.fboOpenSupplyOrder('123456789012345678');assert.deepEqual(calls,[['view','fbo'],['list','shop A'],['order','shop%20A','123456789012345678',true]]);
 c.window.fboMode('clusters');assert.equal(el('fboSupplyActions').hidden,true);
});

test('cluster check includes every SKU and incoming-only SKU, separates acceptance and keeps unknown quantities explicit',()=>{
 const data={calculatedDay:'2026-10-29',plans:[{item:{sku:'1',cluster:'Казань',clusterId:'10',stock:3,daily:1},qty:8,lead:4,warehouseName:'Имя склада'}],shipments:[
 {id:'one',source:'Ozon API',sku:'1',cluster:'Казань',clusterId:'10',status:'in_transit',qty:5,eta:'2026-11-02',timeslotDay:'2026-10-27'},
 {id:'two',source:'Ozon API',sku:'2',name:'Только в поставке',cluster:'Казань',clusterId:'10',status:'in_transit',qty:null,eta:null},
 {id:'accept',source:'Ozon API',sku:'1',cluster:'Казань',clusterId:'10',status:'pending',category:'acceptance',qty:7},
 {id:'other',source:'Ozon API',sku:'1',cluster:'Москва',clusterId:'20',status:'in_transit',qty:90} ]};
 const c=M.clusterCheck(data,'id:10');assert.equal(c.items.length,2);assert.equal(c.items[0].name,'Имя склада');assert.equal(c.items[0].need,8);assert.equal(c.items[1].need,null);assert.equal(c.transit,5);assert.equal(c.transitUnknown,1);assert.equal(c.shipments.length,3);assert.equal(c.shipments[0].remainingDays,4);assert.equal(c.shipments[0].plannedTravelDays,6);assert.equal(c.shipments[1].remainingDays,null);assert.equal(c.items[0].transit,5);
});
test('missing catalog products remain visible as unknown without inventing cluster stock, demand or recommendation',()=>{
 const d={plans:[{item:{sku:'1',cluster:'Казань',clusterId:'10',stock:0,daily:1},qty:7,lead:4}],shipments:[],catalog:[{sku:'1',name:'С аналитикой'},{sku:'2',name:'Имя Ozon',warehouseName:'Котики склада',warehouseProductId:'p',warehouseAvailable:5},{sku:'2',name:'Дубль'}]};
 const check=M.clusterCheck(d,'id:10');assert.equal(check.need,7);assert.equal(check.items.length,1);assert.equal(check.unavailableItems.length,1);const p=check.unavailableItems[0];assert.equal(p.name,'Котики склада');assert.equal(p.warehouseAvailable,5);assert.equal(p.stock,null);assert.equal(p.need,null);assert.equal(p.daily,null);assert.equal(p.transit,null);
 const missing=M.missingCatalog({...d,catalog:[{sku:'1',name:'С аналитикой'}]},'id:20','Москва');assert.equal(missing.length,1);assert.equal(missing[0].item.cluster,'Москва');
});

test('cluster expands all products inline without changing mode or paginating its contents',async()=>{
 const els=new Map(),el=id=>{if(!els.has(id))els.set(id,{dataset:{},innerHTML:'',textContent:'',value:'',checked:false,listeners:new Map(),addEventListener(type,fn){this.listeners.set(type,fn)},querySelectorAll:()=>[],classList:{contains:()=>true}});return els.get(id)};
 const payload={ok:true,account:{id:'shop',label:'Ozon'},calculatedDay:'2026-10-29',catalog:[{sku:'missing',name:'Нет в аналитике'}],plans:Array.from({length:30},(_,i)=>({item:{sku:String(i+1),cluster:'Казань',clusterId:'10',stock:2,daily:1},qty:5,lead:4,warehouseName:'Складской товар '+i})),shipments:[{source:'Ozon API',id:'ship',sku:'1',cluster:'Казань',clusterId:'10',status:'in_transit',qty:5,eta:'2026-11-02'}]};
 const c={window:{FboDashboardModel:M},MILLIONER_API:'',document:{getElementById:el,activeElement:null},localStorage:{getItem:()=>null,setItem(){}},AbortController,AbortSignal,Date,Intl,console,setTimeout,clearTimeout,fetch:async()=>({ok:true,json:async()=>payload}),alert:msg=>assert.fail(msg)};
 vm.runInNewContext(read('fbo-dashboard-v1.js'),c);await c.window.renderFboDashboard();assert.match(el('fboList').innerHTML,/Рекомендуем отправить/);assert.doesNotMatch(el('fboList').innerHTML,/Складской товар 29/);assert.match(el('fboList').innerHTML,/Что уже едет в Казань/);assert.match(el('fboList').innerHTML,/До прибытия ≈ 4/);
 const button={dataset:{fboCluster:'id:10'},hasAttribute:k=>k==='data-fbo-cluster'};el('fboRoot').listeners.get('click')({target:{closest:()=>button}});
 assert.match(el('fboList').innerHTML,/Складской товар 29/);assert.match(el('fboList').innerHTML,/Что уже едет в/);assert.match(el('fboList').innerHTML,/До прибытия ≈ 4/);assert.ok(el('fboList').innerHTML.indexOf('Что уже едет в')<el('fboList').innerHTML.indexOf('Что и сколько поставить'));assert.match(el('fboList').innerHTML,/Почему 5 шт/);assert.match(el('fboList').innerHTML,/aria-expanded="true"/);assert.match(el('fboModes').innerHTML,/class="active" onclick="fboMode\('clusters'\)/);
 el('fboRoot').listeners.get('click')({target:{closest:()=>button}});assert.doesNotMatch(el('fboList').innerHTML,/Складской товар 29/);
 el('fboRoot').listeners.get('click')({target:{closest:()=>button}});assert.match(el('fboList').innerHTML,/Остальные товары каталога · 1/);assert.match(el('fboList').innerHTML,/Нет в аналитике/);
 c.window.fboMode('products');c.window.fboSelectCluster('id:10');c.window.fboSearch('Нет в аналитике');assert.match(el('fboList').innerHTML,/Нет в аналитике/);assert.match(el('fboList').innerHTML,/Отправить<\/span><b>— шт/);
});
test('Products lists each SKU once and opens directions, shipment deadlines and local shortage',async()=>{
 const els=new Map(),el=id=>{if(!els.has(id))els.set(id,{dataset:{},innerHTML:'',textContent:'',value:'',checked:false,listeners:new Map(),addEventListener(type,fn){this.listeners.set(type,fn)},classList:{contains:()=>true}});return els.get(id)};
 const data={ok:true,calculatedDay:today(),catalog:[{sku:'5',name:'Форма яблоко',warehouseAvailable:6},{sku:'6',name:'Форма малина'}],plans:[
  {item:{sku:'5',cluster:'Казань',clusterId:'10',stock:4,daily:1},qty:8,lead:4,deadline:today()},
  {item:{sku:'5',cluster:'Москва',clusterId:'20',stock:12,daily:1},qty:10,lead:2,deadline:addDay(1)}
 ],shipments:[{id:'road',source:'Ozon API',sku:'5',cluster:'Казань',clusterId:'10',status:'in_transit',qty:5,eta:addDay(3)},
 {id:'accept',source:'Ozon API',sku:'5',cluster:'Москва',clusterId:'20',status:'pending',category:'acceptance',qty:3}]};
 const c={window:{FboDashboardModel:M},MILLIONER_API:'',document:{getElementById:el,activeElement:null},localStorage:{getItem:()=>null,setItem(){}},AbortController,AbortSignal,Date,Intl,setTimeout,clearTimeout,fetch:async()=>({ok:true,json:async()=>data})};
 vm.runInNewContext(read('fbo-dashboard-v1.js'),c);await c.window.renderFboDashboard();c.window.fboMode('products');
 const list=el('fboList');assert.equal((list.innerHTML.match(/data-fbo-product="5"/g)||[]).length,1);assert.match(list.innerHTML,/Форма малина/);
 assert.match(list.innerHTML,/Отправить не позднее завтра · 18 шт. · У нас не хватает 12 шт./);assert.doesNotMatch(list.innerHTML,/Казань|Москва/);
 const button={dataset:{fboProduct:'5'},hasAttribute:key=>key==='data-fbo-product'};
 el('fboRoot').listeners.get('click')({target:{closest:()=>button}});
 assert.match(list.innerHTML,/Казань/);assert.match(list.innerHTML,/Москва/);assert.match(list.innerHTML,/Прибытие: 5 шт/);assert.match(list.innerHTML,/На приёмке: 3 шт/);
 c.window.fboSelectCluster('id:10');assert.match(list.innerHTML,/Отправить не позднее завтра · 8 шт. · У нас не хватает 2 шт./);
});

test('Advertising navigation shows selected AD billboard, retaining its label and all destinations',()=>{
 const page=withFboPage(withGrowthAnalyticsPage(read('index.html')));
 const nav=page.slice(page.indexOf('<nav>'),page.indexOf('</nav>'));
 const buttons=[...nav.matchAll(/<button[^>]*data-view="ads"[^>]*>(.*?)<\/button>/g)];
 assert.equal(buttons.length,1);
 assert.match(buttons[0][1],/<svg aria-hidden="true" focusable="false" width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor"/);
 assert.match(buttons[0][1],/<rect x="2.5" y="4" width="19" height="13" rx="2"\/>/);
 assert.match(buttons[0][1],/<\/svg><\/span>Реклама$/);
 assert.doesNotMatch(buttons[0][1],/◉/);
 assert.equal((nav.match(/data-view="/g)||[]).length,10);
});

test('product UI shows the local reserve separately, zero in transit, additional need and reserve dispatch date even if covered',async()=>{
 const els=new Map(),el=id=>{if(!els.has(id))els.set(id,{dataset:{},innerHTML:'',textContent:'',value:'',checked:false,listeners:new Map(),addEventListener(type,fn){this.listeners.set(type,fn)},querySelectorAll:()=>[],classList:{contains:()=>true}});return els.get(id)};
 const data={ok:true,calculatedDay:today(),catalog:[{sku:'3596471680',name:'Вольтметр 220',warehouseAvailable:20}],plans:[
  {item:{sku:'3596471680',cluster:'Ростов',clusterId:'10',stock:0,daily:1},qty:0,grossQty:73,reservedQty:140,reservedCoveredQty:73,lead:4,deadline:today()},
  {item:{sku:'3596471680',cluster:'Екатеринбург',clusterId:'20',stock:0,daily:1},qty:6,lead:2,deadline:addDay(2)}
 ],shipments:[{id:'s',source:'Ozon API',orderId:'900',sku:'3596471680',cluster:'Ростов',clusterId:'10',status:'pending',category:'preparing',qty:140}],warehouse:{reservedDirections:[{sku:'3596471680',clusterKey:'id:10',cluster:'Ростов',qty:140,creditQty:140}]}};
 const c={window:{FboDashboardModel:M},MILLIONER_API:'',document:{getElementById:el,activeElement:null},localStorage:{getItem:()=>null,setItem(){}},AbortController,AbortSignal,Date,Intl,setTimeout,clearTimeout,fetch:async()=>({ok:true,json:async()=>data})};
 vm.runInNewContext(read('fbo-dashboard-v1.js'),c);await c.window.renderFboDashboard();c.window.fboMode('products');
 const list=el('fboList');assert.match(list.innerHTML,/Доп\. отправить<\/span><b>6 шт/);assert.match(list.innerHTML,/Уже едет<\/span><b>0 шт/);assert.match(list.innerHTML,/В резерве: 140 шт\. · Учтено в плане: 73 шт\. · Отправить из резерва до завтра: 73 шт/);assert.doesNotMatch(list.innerHTML,/не хватает/);
 c.window.fboSelectCluster('id:10');c.window.fboNeed(true);assert.match(list.innerHTML,/Доп\. отправить<\/span><b>0 шт/);assert.match(list.innerHTML,/Отправить из резерва до завтра: 73 шт/);
 const button={dataset:{fboProduct:'3596471680'},hasAttribute:k=>k==='data-fbo-product'};el('fboRoot').listeners.get('click')({target:{closest:()=>button}});
 assert.match(list.innerHTML,/Резерв кластера: 140 шт\. · учтено: 73 шт/);assert.match(list.innerHTML,/Рез\. 140/);assert.doesNotMatch(list.innerHTML,/Екатеринбург/);
});
