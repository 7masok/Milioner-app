import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
const html=readFileSync(new URL('../../index.html',import.meta.url),'utf8');
const fn=name=>{const a=html.indexOf('function '+name+'('),b=html.indexOf('\nfunction ',a+1);assert.ok(a>=0);return html.slice(a,b<0?undefined:b)};
function fixture(edit=false){
 const products=[{id:'a',name:'Товар А',stock:5},{id:'b',name:'Товар Б',stock:6}],state={products,purchases:[],movements:[]},fields=new Map(),alerts=[],lines=[];let saves=0,n=0;
 const field=id=>{if(!fields.has(id))fields.set(id,{id,value:'',innerHTML:'',dataset:{}});return fields.get(id)};
 field('purchaseDestination').value='main';
 for(const prefix of ['por','editPor']){field(prefix+'Date').value='2026-10-29';field(prefix+'Batch').value='Один продавец';field(prefix+'Delivery').value='100';field(prefix+'BuyTotal').value='99999'}
 function line(productId,qty,price,mode='unit'){
  const cls=edit?'edit-purchase':'purchase',nodes=new Map();
  const row={dataset:{priceMode:mode},classList:{contains:s=>edit&&s==='edit-purchase-item'},querySelector(selector){for(const s of selector.split(','))if(nodes.has(s))return nodes.get(s);return null},closest(){return row}};
  const input={value:String(price)},select={value:mode,closest:()=>row};nodes.set('.purchase-price',input);nodes.set('.purchase-price-mode',select);nodes.set('.'+cls+'-qty',{value:String(qty)});nodes.set('.'+cls+'-q',{value:''});nodes.set('.'+cls+'-product',{value:productId,selectedOptions:[{textContent:products.find(p=>p.id===productId)?.name||''}]});nodes.set('.'+cls+'-row-total',{textContent:''});nodes.set('.'+cls+'-unit-hint',{textContent:''});lines.push(row);return {row,nodes,input,select,qty:nodes.get('.'+cls+'-qty')};
 }
 const ctx={state,esc:s=>String(s).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;'),window:{},isBundleProduct:p=>p.kind==='bundle',document:{getElementById:id=>id==='purchaseDestination'?fields.get(id):field(id),querySelectorAll:s=>s===(edit?'.edit-purchase-item':'.purchase-item')?lines:[]},alert:s=>alerts.push(String(s)),fmt:x=>String(x),normalizeName:s=>String(s).toLowerCase(),prod:id=>products.find(p=>p.id===id),id:()=>String(++n),localDateStart:()=>1793203200000,updatePurchaseAverageEstimates(){},schedulePurchaseCalculator(){ctx.updatePurchaseOrderCalculator()},purchaseWorkflow:()=>[{id:'paid'}],purchaseWorkflowStage:()=> 'paid',purchaseInboundQty:id=>state.purchases.filter(p=>p.productId===id).reduce((s,p)=>s+p.qty,0),productNameById:id=>products.find(p=>p.id===id)?.name,save(){saves++},closeModal(){},render(){},purchaseCartImportSaveContext:()=>null,purchaseShipmentRows:key=>state.purchases.filter(p=>p.shipmentId===key),purchaseStatus:p=>p.status,purchaseEditStagePlan:()=>null,applyPurchaseEditStage(){},rememberPurchaseDeletes(){},Date};
 vm.createContext(ctx);for(const name of ['productWarehouseKey','extraProductWarehouses','productWarehouses','productWarehouseName','stockProductPickerName','purchaseCatalogScope','purchaseScopeAvailable','selectedPurchaseScope','warehousePlacementActive','purchaseScopeProduct','purchaseSearchHay','purchaseCopyAmount','purchaseTotalPrefix','purchaseYuanAllocation','syncPurchaseYuan','updatePurchaseYuan','purchaseYuanBeforeSave','purchaseYuanMetadata','markPurchaseTotalDraft','cancelPurchaseGrandTotal','applyPurchaseGrandTotal','togglePurchaseExpense','applyPurchaseExpense','readPurchaseRowPrice','purchaseDraftRows','editPurchaseDraftRows','purchaseDraftCosts','changePurchasePriceMode','updatePurchaseOrderCalculator','updateEditPurchaseCalculator','createPurchaseOrder','savePurchaseShipmentEdit','spreadCorrectPurchaseBuyTotal'])vm.runInContext(fn(name),ctx);
 return {ctx,state,field,alerts,line,lines,get saves(){return saves}};
}
test('one purchase keeps different unit/line prices, a stale total cannot override them, and it changes no stock',()=>{
 const f=fixture();f.line('a',3,100);f.line('b',2,900,'total');const before=structuredClone(f.state.products);
 f.ctx.updatePurchaseOrderCalculator();assert.equal(f.field('porBuyTotal').value,'1200');f.field('porBuyTotal').value='99999';f.ctx.createPurchaseOrder();
 assert.equal(f.saves,1);assert.equal(f.alerts.length,1);const rows=f.state.purchases.sort((a,b)=>a.productId.localeCompare(b.productId));
 assert.deepEqual(rows.map(r=>r.buyTotal),[300,900]);assert.deepEqual(rows.map(r=>r.unitCost),[100,450]);assert.deepEqual(rows.map(r=>r.delivery),[60,40]);assert.ok(rows.every(r=>r.shipmentPurchaseTotal===1200));assert.equal(new Set(rows.map(r=>r.shipmentId)).size,1);assert.deepEqual(f.state.products,before);assert.deepEqual(f.state.movements,[]);
});
test('changing quantity respects unit versus total authority and switching modes preserves line money',()=>{
 const f=fixture(),a=f.line('a',3,100),b=f.line('b',2,900,'total');a.qty.value='5';b.qty.value='3';f.ctx.updatePurchaseOrderCalculator();assert.equal(f.field('porBuyTotal').value,'1400');
 a.select.value='total';f.ctx.changePurchasePriceMode(a.select);assert.equal(a.input.value,'500');a.qty.value='10';f.ctx.updatePurchaseOrderCalculator();assert.equal(f.field('porBuyTotal').value,'1400');a.select.value='unit';f.ctx.changePurchasePriceMode(a.select);assert.equal(a.input.value,'50');assert.equal(b.input.value,'900');
});
test('editing saves each line separately and preserves purchase identity and existing stock',()=>{
 const f=fixture(true);f.state.purchases=[{id:'old-a',productId:'a',qty:3,shipmentId:'s',buyTotal:300,unitCost:100,status:'to_forwarder'},{id:'old-b',productId:'b',qty:2,shipmentId:'s',buyTotal:900,unitCost:450,status:'to_forwarder'}];f.line('a',3,330,'total');f.line('b',2,500);f.ctx.updateEditPurchaseCalculator();assert.equal(f.field('editPorBuyTotal').value,'1330');f.ctx.savePurchaseShipmentEdit('s');
 const rows=f.state.purchases.sort((a,b)=>a.productId.localeCompare(b.productId));assert.deepEqual(rows.map(r=>r.id),['old-a','old-b']);assert.deepEqual(rows.map(r=>r.buyTotal),[330,1000]);assert.deepEqual(rows.map(r=>r.unitCost),[110,500]);assert.ok(rows.every(r=>r.shipmentPurchaseTotal===1330));assert.deepEqual(f.state.products.map(p=>p.stock),[5,6]);assert.equal(f.saves,1);
});
test('invalid negative, overflow prices and fractional quantities cannot partially save',()=>{
 for(const [qty,price] of [[1,-2],[1,'Infinity'],[2,Number.MAX_VALUE],[1.5,100]]){const f=fixture();f.line('a',1,100);f.line('b',qty,price);f.ctx.createPurchaseOrder();assert.equal(f.saves,0);assert.equal(f.state.purchases.length,0);assert.ok(f.alerts.length)}
});
test('received correction updates the sum without overwriting individual prices',()=>{
 const f=fixture(),unitA={value:'100'},unitB={value:'450'},qA={value:'3'},qB={value:'2'};
 f.ctx.document.querySelectorAll=s=>s==='.correct-purchase-row'?[{querySelector:s=>s==='.correct-purchase-qty'?qA:unitA},{querySelector:s=>s==='.correct-purchase-qty'?qB:unitB}]:[];
 f.ctx.spreadCorrectPurchaseBuyTotal();assert.equal(f.field('correctPorBuyTotal').value,'1200');qA.value='5';f.ctx.spreadCorrectPurchaseBuyTotal();assert.equal(f.field('correctPorBuyTotal').value,'1400');assert.equal(unitA.value,'100');assert.equal(unitB.value,'450');
});
test('draft PDF uses the same line totals as saving instead of redistributing a grand total',()=>{
 const f=fixture();f.line('a',3,100);f.line('b',2,900,'total');const script=readFileSync(new URL('../../purchase-pdf-v1.js',import.meta.url),'utf8').replace('window.exportPurchasePdf=','window.purchasePdfInput=purchasePdfInput;window.exportPurchasePdf=');vm.runInContext(script,f.ctx);
 const out=f.ctx.window.purchasePdfInput('new');assert.deepEqual(Array.from(out.items,r=>r.buyTotal),[300,900]);assert.equal(out.delivery,100);
});
test('opening an existing shipment preloads each actual line sum without making its prices equal',()=>{
 const f=fixture(true),opened=[];f.state.purchases=[{id:'old-a',productId:'a',qty:3,shipmentId:'s',buyTotal:300,unitCost:100,status:'to_forwarder'},{id:'old-b',productId:'b',qty:2,shipmentId:'s',buyTotal:900,unitCost:450,status:'to_forwarder'}];
 Object.assign(f.ctx,{localDateInputValue:()=> '2026-10-29',purchaseShipmentTotals:()=>({buy:1200,delivery:100}),esc:String,purchaseEditStageField:()=>'',showSheet(){},addEditPurchaseItem:(...args)=>opened.push(args),updateEditPurchaseCalculator(){}});vm.runInContext(fn('openEditPurchaseShipment'),f.ctx);f.ctx.openEditPurchaseShipment('s');assert.deepEqual(opened,[['a',3,300],['b',2,900]]);
});

test('manual grand total stays pending through recalculation, blocks saving, and applies to color quantities',()=>{
 const f=fixture(),a=f.line('a',100,70),b=f.line('b',150,80),total=f.field('porBuyTotal');total.value='25000';f.ctx.markPurchaseTotalDraft(total);a.qty.value='100';f.ctx.updatePurchaseOrderCalculator();assert.equal(total.value,'25000');f.ctx.createPurchaseOrder();assert.equal(f.saves,0);assert.equal(f.state.purchases.length,0);assert.match(f.alerts.at(-1),/Общая сумма ещё не применена/);
 f.ctx.applyPurchaseGrandTotal('new');assert.equal(a.input.value,'10000.00');assert.equal(b.input.value,'15000.00');assert.equal(a.select.value,'total');assert.equal(total.dataset.pendingTotal,undefined);assert.equal(total.value,'25000');f.ctx.createPurchaseOrder();assert.equal(f.saves,1);assert.deepEqual(f.state.purchases.map(r=>r.unitCost),[100,100]);
});
test('cancelling a manual total restores the sum without touching independent product prices',()=>{
 const f=fixture(),a=f.line('a',3,100),b=f.line('b',2,900,'total'),total=f.field('porBuyTotal');total.value='7000';f.ctx.markPurchaseTotalDraft(total);f.ctx.cancelPurchaseGrandTotal('new');assert.equal(total.value,'1200');assert.equal(a.input.value,'100');assert.equal(b.input.value,'900');assert.equal(f.field('porBuyTotalActions').hidden,true);
});
test('grand total allocation conserves the last cent, and subsequent row edits flow back to the total',()=>{
 const f=fixture(),a=f.line('a',1,100),b=f.line('b',2,900,'total'),total=f.field('porBuyTotal');total.value='0.01';f.ctx.markPurchaseTotalDraft(total);f.ctx.applyPurchaseGrandTotal('new');assert.equal(Number(a.input.value)+Number(b.input.value),0.01);assert.equal(total.value,'0.01');b.input.value='25';f.ctx.updatePurchaseOrderCalculator();assert.equal(total.value,'25');
});
test('editing a saved shipment can apply a common amount while retaining IDs and stock',()=>{
 const f=fixture(true);f.state.purchases=[{id:'old-a',productId:'a',qty:3,shipmentId:'s',status:'to_forwarder'},{id:'old-b',productId:'b',qty:2,shipmentId:'s',status:'to_forwarder'}];f.line('a',3,100);f.line('b',2,900,'total');const total=f.field('editPorBuyTotal');total.value='900';f.ctx.markPurchaseTotalDraft(total);f.ctx.applyPurchaseGrandTotal('edit');f.ctx.savePurchaseShipmentEdit('s');const rows=f.state.purchases.sort((a,b)=>a.productId.localeCompare(b.productId));assert.deepEqual(rows.map(r=>r.buyTotal),[540,360]);assert.deepEqual(rows.map(r=>r.id),['old-a','old-b']);assert.deepEqual(f.state.products.map(p=>p.stock),[5,6]);
});
test('received correction supports explicit common allocation instead of changing prices implicitly',()=>{
 const f=fixture(),a={value:'100'},b={value:'450'},qA={value:'3'},qB={value:'2'};
 f.ctx.document.querySelectorAll=s=>s==='.correct-purchase-row'?[{querySelector:s=>s.includes('qty')?qA:a},{querySelector:s=>s.includes('qty')?qB:b}]:[];
 const total=f.field('correctPorBuyTotal');total.value='1500';f.ctx.markPurchaseTotalDraft(total);f.ctx.spreadCorrectPurchaseBuyTotal();assert.equal(total.value,'1500');assert.equal(a.value,'100');f.ctx.applyPurchaseGrandTotal('correct');assert.equal(a.value,'300');assert.equal(b.value,'300');assert.equal(total.value,'1500');
});
test('PDF refuses an unapplied total and invalid allocation leaves entered row prices untouched',()=>{
 const f=fixture(),a=f.line('a',3,100),b=f.line('b',2,900,'total'),total=f.field('porBuyTotal');total.value='2000';f.ctx.markPurchaseTotalDraft(total);const script=readFileSync(new URL('../../purchase-pdf-v1.js',import.meta.url),'utf8').replace('window.exportPurchasePdf=','window.purchasePdfInput=purchasePdfInput;window.exportPurchasePdf=');vm.runInContext(script,f.ctx);assert.throws(()=>f.ctx.window.purchasePdfInput('new'),/распределите общую сумму/);
 total.value='-1';f.ctx.applyPurchaseGrandTotal('new');assert.equal(a.input.value,'100');assert.equal(b.input.value,'900');assert.equal(total.dataset.pendingTotal,'1');assert.equal(f.saves,0);
});

test('new purchase requires an explicit destination in the combined warehouse',()=>{
 const f=fixture();f.ctx.window.unifiedWarehouseEnabled=true;f.field('purchaseDestination').value='';f.line('a',3,100);
 f.ctx.createPurchaseOrder();assert.equal(f.saves,0);assert.match(f.alerts.at(-1),/Выбери склад/);
});
test('a mixed draft is rejected before writes, and Inferno receives only its own shipment',()=>{
 const f=fixture();f.ctx.window.unifiedWarehouseEnabled=true;f.state.products[1].id='inferno:b';f.field('purchaseDestination').value='inferno';f.line('a',3,100);f.line('inferno:b',2,450);f.ctx.createPurchaseOrder();
 assert.equal(f.saves,0);assert.equal(f.state.purchases.length,0);assert.match(f.alerts.at(-1),/только товары выбранного склада/);
 f.lines.shift();f.ctx.createPurchaseOrder();
 assert.equal(f.saves,1);
 const [child]=f.state.purchases;assert.ok(child.shipmentId.startsWith('inferno:'));assert.ok(child.id.startsWith('inferno:'));assert.equal(child.productId,'inferno:b');assert.equal(child.shipmentPurchaseTotal,900);assert.equal(child.shipmentDeliveryTotal,100);
});
test('Inferno is unavailable when its snapshot fails; standalone Inferno keeps native IDs',()=>{
 const f=fixture();f.ctx.window.unifiedWarehouseEnabled=true;f.ctx.window.infernoAvailable=false;f.field('purchaseDestination').value='inferno';f.state.products[0].id='inferno:a';f.line('inferno:a',3,100);f.ctx.createPurchaseOrder();assert.equal(f.saves,0);assert.match(f.alerts.at(-1),/недоступен/);
 const local=fixture();local.ctx.window.WB3_ONLY=true;local.field('purchaseDestination').value='inferno';local.line('a',1,100);local.ctx.createPurchaseOrder();assert.equal(local.saves,1);assert.doesNotMatch(local.state.purchases[0].shipmentId,/^inferno:/);
});

test('one purchase adds selections across searches, blocks repeats, and respects the chosen warehouse',()=>{
 const f=fixture(),c=f.ctx,box=f.field('purchaseItems'),picker=f.field('purchaseProductPicker'),search=f.field('purchasePickerSearch'),results=f.field('purchasePickerResults');
 c.window.unifiedWarehouseEnabled=true;
 f.state.products[0].name='Сумочка белая';f.state.products[1].name='Сумочка красная';f.state.products.push({id:'inferno:c',name:'Сумочка жёлтая',wb3:'inferno-sku'});
 c.stockProducts=()=>f.state.products;c.esc=String;
 f.field('purchaseAddLine').setAttribute=()=>{};
 box.querySelectorAll=selector=>f.lines.map(row=>row.querySelector(selector));
 c.document.createElement=()=>({style:{}});
 box.appendChild=el=>{const pid=el.innerHTML.match(/class="purchase-product" value="([^"]+)"/)[1];f.line(pid,0,0)};
 for(const n of ['purchaseSelectedIds','getPurchaseSearchIndex','togglePurchaseProductPicker','renderPurchaseProductPicker','updatePurchasePickerCount','togglePurchaseProduct','confirmPurchaseProducts','addPurchaseItem','removePurchaseItem'])vm.runInContext(fn(n),c);
 picker.hidden=true;c.togglePurchaseProductPicker();assert.match(results.innerHTML,/Сумочка белая.*Сумочка красная/);assert.doesNotMatch(results.innerHTML,/Сумочка жёлтая/);
 search.value='белая';c.renderPurchaseProductPicker();c.togglePurchaseProduct({value:'a',checked:true});
 search.value='красная';c.renderPurchaseProductPicker();c.togglePurchaseProduct({value:'b',checked:true});assert.equal(f.field('purchasePickerAdd').textContent,'Добавить выбранные (2)');
 c.createPurchaseOrder();assert.equal(f.saves,0);assert.match(f.alerts.at(-1),/Добавить выбранные/);
 c.confirmPurchaseProducts();assert.equal(f.lines.length,2);assert.equal(picker.hidden,true);
 c.createPurchaseOrder();assert.equal(f.saves,0);assert.match(f.alerts.at(-1),/целое количество/);
 c.togglePurchaseProductPicker();assert.match(results.innerHTML,/value="a" checked disabled/);assert.match(results.innerHTML,/value="b" checked disabled/);assert.match(results.innerHTML,/Уже добавлен/);
 c.togglePurchaseProduct({value:'a',checked:true});c.confirmPurchaseProducts();c.addPurchaseItem('a');assert.equal(f.lines.length,2);assert.match(f.alerts.at(-1),/уже добавлен/);
 c.removePurchaseItem({closest:()=>({remove:()=>f.lines.shift()})});assert.doesNotMatch(results.innerHTML,/value="a" checked disabled/);
 c.togglePurchaseProduct({value:'a',checked:true});c.confirmPurchaseProducts();assert.equal(f.lines.length,2);
 f.field('purchaseDestination').value='inferno';c.togglePurchaseProductPicker();search.value='inferno-sku';c.renderPurchaseProductPicker();assert.match(results.innerHTML,/Сумочка жёлтая/);assert.doesNotMatch(results.innerHTML,/белая|красная/);c.addPurchaseItem('b');assert.equal(f.lines.length,2);
});
test('save rejects duplicate product IDs even if the picker was bypassed',()=>{
 const f=fixture();f.line('a',2,50);f.line('b',1,60);f.line('a',3,70);f.ctx.createPurchaseOrder();
 assert.equal(f.saves,0);assert.equal(f.state.purchases.length,0);assert.match(f.alerts.at(-1),/добавлен несколько раз/);
});

test('the real new-purchase entry requires a button press before it renders any form or lines',()=>{
 const f=fixture();f.ctx.window.unifiedWarehouseEnabled=true;f.ctx.esc=String;f.ctx.localDateInputValue=()=> '2026-12-10';f.ctx.requireWarehouseEditReady=()=>true;
 let sheet='',added=[];
 f.ctx.document.querySelector=()=>null;
 f.ctx.document.getElementById=id=>id==='purchaseDestinationPicker'?(sheet.includes('id="purchaseDestinationPicker"')?{}:null):f.field(id);
 f.ctx.showSheet=value=>{sheet=value;f.field('purchaseDestination').value=sheet.match(/id="purchaseDestination" type="hidden" value="([^"]+)"/)?.[1]||''};
 f.ctx.addPurchaseItem=(...args)=>added.push(args);
 for(const n of ['purchaseDestinationMarkup','purchaseForm','openPurchaseDestinationPicker','choosePurchaseDestination','openModal'])vm.runInContext(fn(n),f.ctx);
 f.ctx.openModal('purchase');assert.match(sheet,/Куда закупаем.*Основной склад.*Инферно/);assert.doesNotMatch(sheet,/porDate|purchaseItems|Сохранить закупку/);assert.equal(added.length,0);
 f.ctx.createPurchaseOrder();assert.equal(f.saves,0);
 f.ctx.choosePurchaseDestination('inferno');assert.match(sheet,/type="hidden" value="inferno"/);assert.match(sheet,/Сохранить закупку/);assert.match(sheet,/Выбрать товары/);assert.deepEqual(added,[]);
 f.ctx.window.pendingPurchaseRecommendations=[{productId:'a',qty:3},{productId:'inferno:b',qty:4}];
 f.ctx.openModal('purchase');assert.match(f.alerts.at(-1),/товары двух складов/);
 f.ctx.window.pendingPurchaseRecommendations=[{productId:'inferno:b',qty:4,unitCost:100}];f.ctx.document.querySelector=()=>added.length>1;
 f.ctx.openModal('purchase');assert.match(sheet,/choosePurchaseDestination\('main'\)" disabled/);assert.doesNotMatch(sheet,/Сохранить закупку/);
 f.ctx.choosePurchaseDestination('main');assert.match(f.alerts.at(-1),/другому складу/);assert.equal(added.length,0);
 f.ctx.choosePurchaseDestination('inferno');assert.deepEqual(added,[['inferno:b',4,100]]);
});
test('even standalone warehouses require a manual choice',()=>{
 const f=fixture();f.ctx.window.WB3_ONLY=true;let sheet='';
 f.ctx.showSheet=value=>{sheet=value};
 vm.runInContext(fn('openPurchaseDestinationPicker'),f.ctx);f.ctx.openPurchaseDestinationPicker();
 assert.match(sheet,/Инферно/);assert.doesNotMatch(sheet,/Основной склад|Сохранить закупку/);
});

test('the edit picker searches without changing a line, then replaces its model explicitly without repricing it',()=>{
 const f=fixture(true);const a=f.line('a',10,909.74,'total'),b=f.line('b',5,20,'unit');
 const next={id:'c',name:'Новая модель',wb3:'MOD-123',stock:0};
 f.state.products.push(next,{id:'bundle',name:'Комплект',wb3:'MOD-123',kind:'bundle'});
 f.state.purchases=[{id:'old-a',productId:'a',qty:10,shipmentId:'s',status:'to_forwarder'},{id:'old-b',productId:'b',qty:5,shipmentId:'s',status:'to_forwarder'}];
 const results={replaceChildren(items){this.items=items?.children||[]}};
 const summary={focus(){}},picker={open:true,querySelector:()=>summary};
 const input=a.nodes.get('.edit-purchase-q');
 input.closest=()=>a.row;
 for(const [key,node] of Object.entries({'.edit-purchase-picker':picker,'.edit-purchase-current':{},'.edit-purchase-results':results}))a.nodes.set(key,node);
 Object.assign(f.ctx.document,{createDocumentFragment:()=>({children:[],appendChild(x){this.children.push(x)}}),createElement:()=>({style:{},setAttribute(){},addEventListener(_,select){this.click=select}})});
 f.ctx.stockProducts=()=>f.state.products.filter(p=>p.kind!=='bundle');
 for(const name of ['filterEditPurchaseProducts','chooseEditPurchaseProduct'])vm.runInContext(fn(name),f.ctx);
 input.value='нет совпадений';f.ctx.filterEditPurchaseProducts(input);
 assert.deepEqual(results.items.map(x=>x.textContent),['Ничего не найдено']);
 assert.equal(f.ctx.editPurchaseDraftRows()[0].productId,'a');assert.equal(f.saves,0);
 input.value='mod-123';f.ctx.filterEditPurchaseProducts(input);
 assert.deepEqual(results.items.map(x=>x.textContent),['Новая модель']);
 assert.equal(f.ctx.editPurchaseDraftRows()[0].productId,'a');
 results.items[0].click();
 assert.equal(picker.open,false);assert.equal(input.value,'');assert.equal(f.saves,0);
 assert.deepEqual(Array.from(f.ctx.editPurchaseDraftRows(),x=>[x.productId,x.qty,x.buy]),[['c',10,909.74],['b',5,100]]);
 f.ctx.savePurchaseShipmentEdit('s');
 assert.equal(f.saves,1);
 assert.deepEqual(f.state.purchases.map(x=>[x.productId,x.qty,x.buyTotal]).sort(),[['b',5,100],['c',10,909.74]]);
});

test('edit purchase: keep checks across searches, skip duplicates and append separate rows',()=>{
 const products=['A','B','C'].map(id=>({id,name:id})),added=[];
 const results={before(b){nodes['.multi-buy']=b},replaceChildren(f){this.list=f?.children||[]}};
 const nodes={'.edit-purchase-results':results,'.edit-purchase-product':{value:''}};
 const row={closest:()=>({querySelectorAll:()=>[{value:'A'}]}),querySelector:k=>nodes[k]};
 const input={value:'',closest:()=>row};
 const el=()=>({style:{},children:[],append(...xs){this.children.push(...xs)},firstElementChild:{},lastElementChild:{},remove(){}});
 const ctx=vm.createContext({document:{createElement:el,createDocumentFragment:el},stockProducts:()=>products,stockProductPickerName:p=>p.name,purchaseSearchHay:p=>p.name,normalizeName:String,chooseEditPurchaseProduct:(r,p)=>added.unshift(p.id),addEditPurchaseItem:id=>added.push(id)});
 for(const name of ['filterEditPurchaseProducts','editPurchaseChecks'])vm.runInContext(fn(name),ctx);
 const filter=q=>{input.value=q;ctx.filterEditPurchaseProducts(input);return results.list[0].children[0]};
 assert.equal(filter('A').disabled,true);
 for(const id of ['B','C']){const box=filter(id);box.checked=true;box.onchange()}
 assert.equal(filter('B').checked,true);
 assert.deepEqual(added,[]);
 assert.equal(nodes['.multi-buy'].lastElementChild.textContent,'Добавить (2)');
 nodes['.multi-buy'].lastElementChild.onclick();
 assert.deepEqual(added,['B','C']);
});

function expenseControls(f,mode){
 const prefix=mode==='edit'?'editPor':'por',box=f.field(prefix+'ExpenseBox'),input=f.field(prefix+'ExpenseAmount'),toggle=f.field(prefix+'ExpenseToggle');
 box.hidden=true;input.focus=()=>{};toggle.setAttribute=(k,v)=>toggle[k]=v;
 return {box,input,toggle,total:f.field(prefix+'BuyTotal')};
}
test('extra expense adds once to #521-style purchase draft and keeps purchase ID, quantity, delivery and stock',()=>{
 const f=fixture(true);f.state.purchases=[{id:'old-a',productId:'a',qty:250,shipmentId:'s',buyTotal:150420,unitCost:601.68,status:'to_forwarder'}];
 const a=f.line('a',250,150420,'total'),u=expenseControls(f,'edit');f.ctx.updateEditPurchaseCalculator();
 f.ctx.togglePurchaseExpense('edit');assert.equal(u.box.hidden,false);u.input.value='3000';
 f.ctx.savePurchaseShipmentEdit('s');assert.equal(f.saves,0);
 f.ctx.applyPurchaseExpense('edit');assert.equal(u.total.value,'153420');assert.equal(a.input.value,'153420.00');assert.equal(u.box.hidden,true);assert.equal(u.toggle.textContent,'+');
 f.ctx.applyPurchaseExpense('edit');assert.equal(a.input.value,'153420.00');assert.equal(f.saves,0);assert.equal(f.state.purchases[0].buyTotal,150420);
 f.ctx.savePurchaseShipmentEdit('s');assert.equal(f.saves,1);
 const [r]=f.state.purchases;assert.equal(r.id,'old-a');assert.equal(r.qty,250);assert.equal(r.buyTotal,153420);assert.equal(r.unitCost,613.68);assert.equal(r.delivery,100);assert.deepEqual(f.state.products.map(p=>p.stock),[5,6]);
});
test('extra expense apportions only the added amount by quantity and preserves differently priced goods exactly',()=>{
 const f=fixture(),a=f.line('a',3,100),b=f.line('b',2,900,'total'),u=expenseControls(f,'new');f.ctx.updatePurchaseOrderCalculator();
 f.ctx.togglePurchaseExpense('new');u.input.value='123.47';f.ctx.applyPurchaseExpense('new');
 assert.equal(a.input.value,'374.08');assert.equal(b.input.value,'949.39');assert.equal(u.total.value,'1323.47');
 f.ctx.togglePurchaseExpense('new');u.input.value='0.01';f.ctx.applyPurchaseExpense('new');assert.equal(u.total.value,'1323.48');
 f.ctx.createPurchaseOrder();assert.equal(f.saves,1);assert.ok(f.state.purchases.every(r=>Math.round(r.shipmentPurchaseTotal*100)===132348));assert.deepEqual(f.state.products.map(p=>p.stock),[5,6]);
});
test('unapplied different total, invalid added amount and cancellation do not change prices',()=>{
 const f=fixture(),a=f.line('a',3,100),u=expenseControls(f,'new');f.ctx.updatePurchaseOrderCalculator();f.ctx.togglePurchaseExpense('new');
 for(const invalid of ['-5','0','Infinity','']){u.input.value=invalid;f.ctx.applyPurchaseExpense('new');assert.equal(a.input.value,'100');assert.equal(u.box.hidden,false)}
 u.total.value='1000';f.ctx.markPurchaseTotalDraft(u.total);u.input.value='20';f.ctx.applyPurchaseExpense('new');assert.equal(a.input.value,'100');assert.equal(u.total.value,'1000');assert.match(f.alerts.at(-1),/Сначала распределите/);
 f.ctx.togglePurchaseExpense('new');assert.equal(u.input.value,'');assert.equal(u.box.hidden,true);assert.equal(a.input.value,'100');
});
test('purchase forms expose a compact plus and confirm action next to the goods total',()=>{
 for(const [name,prefix,mode] of [['purchaseForm','por','new'],['openEditPurchaseShipment','editPor','edit']]){
  const markup=fn(name);assert.ok(markup.includes('id="'+prefix+'ExpenseToggle"'));assert.ok(markup.includes("togglePurchaseExpense('"+mode+"')"));assert.ok(markup.includes("applyPurchaseExpense('"+mode+"')"));assert.ok(markup.includes('id="'+prefix+'ExpenseBox" hidden'));
 }
});

test('yuan mode allocates the actual payment using each supplier unit price, persists both yuan fields and uses the same PDF totals',()=>{
 const f=fixture(),a=f.line('a',25,0),b=f.line('b',10,0);
 a.nodes.set('.purchase-yuan-unit',{value:'1.20'});b.nodes.set('.purchase-yuan-unit',{value:'7'});
 f.field('porBuyTotal').value='7000';f.field('porYuanTotal').value='100';f.ctx.updatePurchaseOrderCalculator();
 assert.equal(a.input.value,'2100.00');assert.equal(b.input.value,'4900.00');assert.equal(a.input.readOnly,true);assert.equal(b.select.disabled,true);
 const script=readFileSync(new URL('../../purchase-pdf-v1.js',import.meta.url),'utf8').replace('window.exportPurchasePdf=','window.purchasePdfInput=purchasePdfInput;window.exportPurchasePdf=');vm.runInContext(script,f.ctx);
 assert.deepEqual(Array.from(f.ctx.window.purchasePdfInput('new').items,r=>r.buyTotal),[2100,4900]);
 f.ctx.createPurchaseOrder();assert.equal(f.saves,1);const rows=f.state.purchases.sort((a,b)=>a.productId.localeCompare(b.productId));
 assert.deepEqual(rows.map(r=>[r.buyTotal,r.unitCost,r.purchaseYuanUnit,r.shipmentYuanTotal]),[[2100,84,1.2,100],[4900,490,7,100]]);
 assert.equal(rows.reduce((n,r)=>n+r.buyTotal,0),7000);assert.deepEqual(f.state.products.map(p=>p.stock),[5,6]);assert.ok(Math.abs(rows[0].delivery-100*25/35)<1e-8&&Math.abs(rows[1].delivery-100*10/35)<1e-8);
});
test('yuan editing keeps exact cents with discounts, different price weights and extra cost; incomplete inputs block saves',()=>{
 const f=fixture(true),a=f.line('a',2,30,'total'),b=f.line('b',3,100,'total');
 f.state.purchases=[{id:'old-a',productId:'a',qty:2,shipmentId:'s',status:'to_forwarder'},{id:'old-b',productId:'b',qty:3,shipmentId:'s',status:'to_forwarder'}];
 a.nodes.set('.purchase-yuan-unit',{value:'1'});b.nodes.set('.purchase-yuan-unit',{value:''});
 f.field('editPorBuyTotal').value='100.01';f.field('editPorYuanTotal').value='7';f.ctx.updateEditPurchaseCalculator();f.ctx.savePurchaseShipmentEdit('s');assert.equal(f.saves,0);assert.match(f.alerts.at(-1),/цену ¥/);
 b.nodes.get('.purchase-yuan-unit').value='2';f.ctx.updateEditPurchaseCalculator();
 assert.equal(a.input.value,'25.00');assert.equal(b.input.value,'75.01');assert.equal(f.field('editPorBuyTotal').value,'100.01');assert.match(f.field('editPorYuanStatus').textContent,/разница распределена/);
 const expense=f.field('editPorExpenseAmount'),box=f.field('editPorExpenseBox'),toggle=f.field('editPorExpenseToggle');box.hidden=false;expense.value='4';toggle.setAttribute=()=>{};f.ctx.applyPurchaseExpense('edit');assert.equal(a.input.value,'26.00');assert.equal(b.input.value,'78.01');assert.equal(f.field('editPorBuyTotal').value,'104.01');f.ctx.applyPurchaseExpense('edit');assert.equal(f.field('editPorBuyTotal').value,'104.01');
 f.ctx.savePurchaseShipmentEdit('s');assert.equal(f.saves,1);assert.deepEqual(f.state.purchases.sort((a,b)=>a.productId.localeCompare(b.productId)).map(r=>[r.id,r.buyTotal,r.purchaseYuanUnit,r.shipmentYuanTotal]),[['old-a',26,1,7],['old-b',78.01,2,7]]);
});
test('yuan metadata preloads on reopening a draft with separate prices and the actual invoice total',()=>{
 const f=fixture(true),opened=[];let sheet=''; f.state.purchases=[{id:'a1',productId:'a',qty:25,shipmentId:'s',buyTotal:2100,purchaseYuanUnit:1.2,shipmentYuanTotal:100,status:'to_forwarder'},{id:'b1',productId:'b',qty:10,shipmentId:'s',buyTotal:4900,purchaseYuanUnit:7,shipmentYuanTotal:100,status:'to_forwarder'}];
 Object.assign(f.ctx,{localDateInputValue:()=> '2027-01-02',purchaseShipmentTotals:()=>({buy:7000,delivery:100}),esc:String,purchaseEditStageField:()=>'',showSheet(x){sheet=x},addEditPurchaseItem:(...args)=>opened.push(args),updateEditPurchaseCalculator(){}});vm.runInContext(fn('openEditPurchaseShipment'),f.ctx);f.ctx.openEditPurchaseShipment('s');
 assert.match(sheet,/id="editPorYuanTotal"[^>]*value="100"/);assert.deepEqual(opened,[['a',25,2100,true,1.2],['b',10,4900,true,7]]);
 assert.doesNotMatch(sheet,/Можно распределить общую сумму по количеству/);assert.match(fn('addEditPurchaseItem'),/edit-purchase-qty[\s\S]*purchase-yuan-unit/);
});
test('yuan weighted cents are exact, invalid values and zero total rejected, free lines supported',()=>{
 const f=fixture(),rows=[{productId:'a',qty:1,yuanUnit:'0.31'},{productId:'b',qty:1,yuanUnit:'0.31'},{productId:'c',qty:1,yuanUnit:'0.31'}];
 assert.deepEqual(Array.from(f.ctx.purchaseYuanAllocation('10','0.93',rows).amounts),[3.33,3.34,3.33]);
 assert.deepEqual(Array.from(f.ctx.purchaseYuanAllocation('10','0.62',[...rows.slice(0,2),{...rows[2],yuanUnit:'0'}]).amounts),[5,5,0]);
 for(const val of ['', '0','-1','NaN','1.001'])assert.throws(()=>f.ctx.purchaseYuanAllocation('10',val,rows));
 for(const val of ['', '-1','Infinity','0.12345'])assert.throws(()=>f.ctx.purchaseYuanAllocation('10','0.93',[{...rows[0],yuanUnit:val}]));
});

test('clearing yuan fields restores manual price editing and reveals a pending manual total',()=>{
 const f=fixture(),a=f.line('a',1,20),b=f.line('b',2,30);
 const ua={value:'1'},ub={value:'2'};a.nodes.set('.purchase-yuan-unit',ua);b.nodes.set('.purchase-yuan-unit',ub);
 f.field('porYuanTotal').value='5';f.field('porBuyTotal').value='500';f.ctx.updatePurchaseOrderCalculator();
 assert.equal(a.input.readOnly,true);f.field('porBuyTotal').value='';f.ctx.markPurchaseTotalDraft(f.field('porBuyTotal'));assert.equal(f.field('porBuyTotalActions').hidden,true);
 ua.value='';ub.value='';f.field('porYuanTotal').value='';f.ctx.updatePurchaseOrderCalculator();
 assert.equal(a.input.readOnly,false);assert.equal(b.select.disabled,false);assert.equal(f.field('porBuyTotalActions').hidden,false);
 f.ctx.cancelPurchaseGrandTotal('new');assert.equal(f.field('porBuyTotal').value,'500');assert.equal(f.field('porBuyTotalActions').hidden,true);
});
