import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
const context={};vm.runInNewContext(readFileSync(new URL('../../packaging-model.js',import.meta.url),'utf8'),context);
const M=context.PackagingModel;
function fixture(){return {settings:{packagingV1:{items:[{id:'box',name:'Коробочка',stock:10,unitCost:100},{id:'bag',name:'Пакет',stock:20,unitCost:20}]}},products:[{id:'group',kind:'variant-group',name:'Кольцо',packagingRecipe:[{packagingId:'box',qty:1,scope:'item'},{packagingId:'bag',qty:1,scope:'order'}]},{id:'size',name:'Кольцо 17',variantGroupId:'group',variantLabel:'Размер 17',stock:5,wb:'barcode-17',wbVariant:{size:'17',chrtId:123},cost:1500}]}}
test('sizes inherit several packages; explicit empty recipe disables inheritance; removing override restores it',()=>{
 const s=fixture(),p=s.products[1];assert.equal(M.recipe(s,p).length,2);p.packagingRecipe=[];assert.equal(M.recipe(s,p).length,0);p.packagingRecipe=[{packagingId:'bag',qty:2,scope:'item'}];assert.equal(M.recipe(s,p)[0].qty,2);delete p.packagingRecipe;assert.equal(M.recipe(s,p)[0].packagingId,'box');
});
test('item and order cost are separate and configuring packaging cannot change inventory or financial results',()=>{
 const s=fixture(),before=structuredClone(s),cost=M.costs(s,s.products[1]);assert.equal(cost.item,100);assert.equal(cost.order,20);assert.deepEqual(s,before);
});
test('recipe validation rejects missing packaging, duplicate scope, fractional/negative quantities and unknown scope',()=>{
 const s=fixture();for(const r of [[{packagingId:'missing',qty:1,scope:'item'}],[{packagingId:'box',qty:0,scope:'item'}],[{packagingId:'box',qty:1.5,scope:'item'}],[{packagingId:'box',qty:1,scope:'invalid'}],[{packagingId:'box',qty:1,scope:'item'},{packagingId:'box',qty:1,scope:'item'}]])assert.throws(()=>M.validateRecipe(s,r));
 assert.equal(M.validateRecipe(s,[{packagingId:'box',qty:1,scope:'item'},{packagingId:'box',qty:1,scope:'order'}]).length,2);
});
test('receipt computes weighted average and permanent movement without mutating the input',()=>{
 const s=fixture(),p=s.settings.packagingV1.items[0],before=structuredClone(p),result=M.adjust(p,{type:'receipt',qty:10,unitCost:200,note:'Поставщик'},1000,'m');assert.equal(result.item.stock,20);assert.equal(result.item.unitCost,150);assert.equal(result.movement.qty,10);assert.equal(result.movement.before,10);assert.equal(result.movement.after,20);assert.equal(result.movement.unitCost,200);assert.deepEqual(p,before);
});
test('packaging receipt includes separate delivery in exact unit cost and preserves both amounts in history',()=>{
 const p={id:'box',name:'Коробочки',stock:0,unitCost:0},before=structuredClone(p),r=M.adjust(p,{type:'receipt',qty:50,buyTotal:2383,delivery:500},1000,'delivery');
 assert.equal(r.item.stock,50);assert.equal(r.item.unitCost,57.66);assert.equal(r.movement.buyTotal,2383);assert.equal(r.movement.delivery,500);assert.equal(r.movement.totalCost,2883);assert.equal(r.movement.unitCost,57.66);assert.deepEqual(p,before);
});
test('delivery-aware receipts preserve weighted stock valuation, zero delivery, and fractional precision',()=>{
 const p={id:'box',stock:10,unitCost:100},r=M.adjust(p,{type:'receipt',qty:50,buyTotal:2383,delivery:500},1000,'weighted');assert.equal(r.item.unitCost,(1000+2883)/60);
 assert.equal(M.receiptCosts(50,2383,0).unitCost,47.66);assert.equal(M.receiptCosts(3,10,1).unitCost,11/3);assert.equal(M.receiptCosts(1,0,0).totalCost,0);
});
test('invalid receipt totals, missing buy amount, negative delivery and invalid quantities never change packaging',()=>{
 const p={id:'box',stock:10,unitCost:100},before=structuredClone(p);
 for(const values of [{buyTotal:''},{buyTotal:null},{buyTotal:-1},{buyTotal:NaN},{delivery:-1},{delivery:Infinity},{qty:0},{qty:1.5}])assert.throws(()=>M.adjust(p,{type:'receipt',qty:50,buyTotal:2383,delivery:500,...values},1000,'invalid'));
 assert.deepEqual(p,before);
});
test('writeoff cannot overdraw; physical recount records a delta and keeps valuation',()=>{
 const p=fixture().settings.packagingV1.items[0];assert.throws(()=>M.adjust(p,{type:'writeoff',qty:11},1000,'m'));assert.throws(()=>M.adjust(p,{type:'receipt',qty:1,unitCost:NaN},1000,'m'));assert.throws(()=>M.adjust(p,{type:'inventory',qty:1.5},1000,'m'));const r=M.adjust(p,{type:'inventory',qty:0},1000,'m');assert.equal(r.item.stock,0);assert.equal(r.item.unitCost,100);assert.equal(r.movement.qty,-10);assert.equal(M.adjust(p,{type:'writeoff',qty:2},1000,'m').item.stock,8);
});
test('common card updates preserve stock, cost, size identities and marketplace links',()=>{
 const s=fixture(),before=structuredClone(s),updates=M.updateGroup(s,'group',{name:'Кольцо новое',category:'Украшения',photo:'https://example.com/a.jpg',renameChildren:true,shareDetails:true}),child=updates.find(p=>p.id==='size');assert.equal(child.name,'Кольцо новое · Размер 17');assert.equal(child.photo,'https://example.com/a.jpg');assert.equal(child.stock,5);assert.equal(child.cost,1500);assert.equal(child.wb,'barcode-17');assert.deepEqual(child.wbVariant,before.products[1].wbVariant);assert.deepEqual(s,before);
});
test('common editor can leave child titles and details unchanged and never targets unrelated products',()=>{
 const s=fixture();s.products.push({id:'other',name:'Другой'});const updates=M.updateGroup(s,'group',{name:'Группа',photo:'',category:'',renameChildren:false,shareDetails:false});assert.equal(updates.length,2);assert.equal(updates[1].name,'Кольцо 17');assert.throws(()=>M.updateGroup(s,'size',{name:'x'}));
});
test('packaging entry points and assets load statically before authentication on both website hosts',()=>{
 const html=readFileSync(new URL('../../index.html',import.meta.url),'utf8'),server=readFileSync(new URL('../src/server.js',import.meta.url),'utf8');for(const file of ['packaging.css','packaging-model.js','packaging-v1.js']){assert.ok(html.includes('./'+file));assert.ok(server.includes("'"+file+"'"));assert.ok(html.indexOf('./'+file)<html.lastIndexOf('initOwnerAuth();'))}assert.match(html,/onclick="openPackagingCatalog\(\)"/);assert.match(html,/packagingProductBlock\(p\)/);
});

test('common editor selects an existing category or creates one without renaming sizes by default',()=>{
 const s=fixture(),fields={
  packGroupName:{value:'Кольцо'},packGroupCategory:{value:'Кольца'},packGroupNewCategory:{value:''},
  packPhoto:{value:''},packRenameChildren:{checked:false},packShareDetails:{checked:true},
 };
 s.settings.categories=['Брелоки','Кольца'];
 let sheet='',saves=0,alerts=[];
 const ctx={window:{},state:s,PackagingModel:M,document:{getElementById:id=>fields[id]},
  esc:v=>String(v??''),showSheet:html=>{sheet=html},prod:id=>s.products.find(x=>x.id===id),
  requireWarehouseEditReady:()=>true,save:()=>{saves++},render:()=>{},openProduct:()=>{},alert:m=>alerts.push(m),
 };
 const html=readFileSync(new URL('../../index.html',import.meta.url),'utf8');
 vm.runInNewContext(html.slice(html.indexOf('function knownCategories('),html.indexOf('function isBundleProduct(')),ctx);
 vm.runInNewContext(readFileSync(new URL('../../packaging-v1.js',import.meta.url),'utf8'),ctx);
 ctx.window.openVariantGroupEditor('group');
 assert.match(sheet,/<select id="packGroupCategory"/);
 assert.match(sheet,/<option value="Кольца"[^>]*>Кольца/);
 assert.doesNotMatch(sheet,/id="packRenameChildren"[^>]*checked/);
 ctx.window.saveVariantGroupEditor();
 assert.equal(saves,1);
 assert.equal(s.products[0].category,'Кольца');assert.equal(s.products[1].category,'Кольца');
 assert.equal(s.products[1].name,'Кольцо 17');assert.equal(s.products[1].wb,'barcode-17');
 ctx.window.openVariantGroupEditor('group');
 assert.match(sheet,/<option value="Кольца" selected>/);
 fields.packGroupCategory.value='__new__';ctx.window.saveVariantGroupEditor();
 assert.deepEqual(alerts,['Введите название новой категории.']);assert.equal(saves,1);
 fields.packGroupNewCategory.value='Кольца с камнями';ctx.window.saveVariantGroupEditor();
 assert.equal(saves,2);assert.equal(s.products[0].category,'Кольца с камнями');
 assert.ok(s.settings.categories.includes('Кольца с камнями'));
});

test('quick action opens the existing new packaging form without writing stock',()=>{
 const html=readFileSync(new URL('../../index.html',import.meta.url),'utf8');
 const start=html.indexOf('function quickActionIcon('),end=html.indexOf('\nfunction bundleEligibleProducts(',start);
 assert.ok(start>=0&&end>start);
 const s=fixture();let sheet='',saves=0,ready=true;
 const ctx={window:{unifiedWarehouseEnabled:true},productWarehouseFilter:'inferno',state:s,PackagingModel:M,
  document:{getElementById:()=>null},esc:v=>String(v??''),showSheet:v=>{sheet=v},closeModal:()=>{sheet=''},
  selectedStoreIds:()=>['WB3'],requireWarehouseEditReady:()=>ready,save:()=>{saves++}};
 vm.runInNewContext(html.slice(start,end),ctx);
 vm.runInNewContext(readFileSync(new URL('../../packaging-v1.js',import.meta.url),'utf8'),ctx);
 const before=JSON.stringify(s);
 ctx.openModal('menu');
 assert.match(sheet,/onclick="closeModal\(\);openModal\('packaging'\)"[^>]*><span[^>]*><svg[^]*?<\/svg><\/span><span>Добавить упаковку<\/span>/);
 assert.ok(sheet.indexOf('Добавить товар')<sheet.indexOf('Добавить упаковку'));
 assert.ok(sheet.indexOf('Добавить упаковку')<sheet.indexOf('Новая закупка'));
 ctx.closeModal();ctx.openModal('packaging');
 assert.match(sheet,/Новая упаковка/);
 for(const field of ['packWarehouse','packName','packPhoto','packInitialStock','packInitialCost'])assert.ok(sheet.includes('id="'+field+'"'),field);
 assert.match(sheet,/<option value="WB3" selected>/);
 assert.equal(saves,0);assert.equal(JSON.stringify(s),before);
 ready=false;ctx.closeModal();ctx.openModal('packaging');assert.equal(sheet,'');
});

test('packaging reorder uses recorded reductions only, not receipts or positive corrections',()=>{
 const now=Date.UTC(2026,11,25),day=86400000;
 const box={id:'box',name:'Коробки',stock:14,reorderDays:7,createdAt:now-40*day};
 const movements=[
  {id:'1',packagingId:'box',type:'writeoff',qty:-30,date:now-2*day},
  {id:'2',packagingId:'box',type:'inventory',qty:-30,date:now-5*day},
  {id:'3',packagingId:'box',type:'receipt',qty:100,date:now-4*day},
  {id:'4',packagingId:'box',type:'inventory',qty:20,date:now-3*day},
  {id:'5',packagingId:'box',type:'writeoff',qty:-200,date:now-31*day},
 ];
 const s={settings:{packagingV1:{items:[box],movements:[...movements,movements[0]]}}};
 const before=JSON.stringify(s),r=M.reorderRows(s,now)[0];
 assert.equal(r.daily,2);assert.equal(r.daysLeft,7);assert.equal(r.low,true);assert.equal(r.target,14);assert.equal(JSON.stringify(s),before);
 box.stock=15;assert.equal(M.reorderRows(s,now)[0].low,false);
 box.reorderDaily=4;assert.equal(M.reorderRows(s,now)[0].low,true);
 box.reorderDays=null;assert.equal(M.reorderRows(s,now)[0].low,false);
});
test('unknown usage, separately scoped packaging, and zero balance are not confused',()=>{
 const now=Date.UTC(2026,11,25),s={settings:{packagingV1:{items:[
  {id:'box',stock:2,reorderDays:7},
  {id:'inferno:box',stock:0,reorderDays:7},
  {id:'bag',stock:100,reorderDays:7,reorderDaily:20},
 ],movements:[]}}};
 const [a,b,c]=M.reorderRows(s,now);
 assert.equal(a.daily,null);assert.equal(a.low,false);assert.equal(b.low,true);assert.equal(b.daysLeft,0);assert.equal(c.low,true);
 for(const [d,v] of [['0','1'],['366',''],['1.5',''],['1','-2'],['1','0']])assert.throws(()=>M.reorderSettings(d,v));
 assert.deepEqual(JSON.parse(JSON.stringify(M.reorderSettings('',''))),{reorderDays:null,reorderDaily:null});
});
test('acknowledgement suppresses blocking until stock is replenished and gets low again, or reaches zero',()=>{
 const now=Date.UTC(2026,11,25),p={id:'box',stock:6,reorderDays:7,reorderDaily:1,reorderAck:{at:now-1000,zero:false}},s={settings:{packagingV1:{items:[p],movements:[]}}};
 assert.equal(M.reorderRows(s,now)[0].acknowledged,true);
 p.stock=0;assert.equal(M.reorderRows(s,now)[0].acknowledged,false);
 p.reorderAck.zero=true;assert.equal(M.reorderRows(s,now)[0].acknowledged,true);
 p.stock=6;s.settings.packagingV1.movements.push({id:'r',packagingId:'box',type:'receipt',qty:20,after:20,date:now-500},{id:'w',packagingId:'box',type:'writeoff',qty:-14,after:6,date:now-200});
 assert.equal(M.reorderRows(s,now)[0].acknowledged,false);
});
test('packaging gate waits on existing editor, blocks only when enabled, and only explicit OK acknowledges',()=>{
 const s=fixture(),p=s.settings.packagingV1.items[0];p.stock=5;p.reorderDays=7;p.reorderDaily=1;
 const banner={hidden:true},count={textContent:''},content={innerHTML:''},gate={open:false,addEventListener(){},showModal(){this.open=true},close(){this.open=false}};
 let saves=0,busy=true,ready=true;
 const fields={packagingAlertBanner:banner,packagingAlertCount:count,packagingAlertGate:gate,packagingGateRows:content,modal:{classList:{contains:()=>busy}}};
 const ctx={window:{},state:s,PackagingModel:M,document:{getElementById:id=>fields[id],querySelector:()=>null},esc:v=>String(v??''),requireWarehouseEditReady:()=>ready,warehouseEditReady:()=>ready,save:()=>saves++};
 vm.runInNewContext(readFileSync(new URL('../../packaging-v1.js',import.meta.url),'utf8'),ctx);
 ctx.window.renderPackagingAlerts();assert.equal(banner.hidden,false);assert.equal(count.textContent,'1');assert.equal(gate.open,false);
 ctx.window.setPackagingAlertBlock(true);assert.equal(saves,1);assert.equal(gate.open,false);
 busy=false;ctx.window.renderPackagingAlerts();assert.equal(gate.open,true);assert.match(content.innerHTML,/Короб/);assert.equal(saves,1);
 ctx.window.ackPackagingGate();assert.equal(saves,2);assert.equal(gate.open,false);assert.equal(banner.hidden,false);
 ctx.window.renderPackagingAlerts();assert.equal(saves,2);assert.equal(gate.open,false);
 p.stock=100; // old object was replaced by ack; update current record
 s.settings.packagingV1.items[0].stock=100;ctx.window.renderPackagingAlerts();assert.equal(banner.hidden,true);
});

test('catalog ignores marketplace cabinet filters and shows both accounting warehouses',()=>{
 const s=fixture(),main=s.settings.packagingV1.items[0];main.name='Пакет основной';s.settings.packagingV1.items.push({id:'inferno:box',name:'Коробка другая',stock:9,unitCost:50});
 const search={value:''},rows={innerHTML:''},modal={classList:{contains:()=>true}},fields={packSearch:search,packCatalogRows:rows,modal};
 let saves=0,ready=true;
 const ctx={window:{unifiedWarehouseEnabled:true},productWarehouseFilter:'main',state:s,PackagingModel:M,
  document:{getElementById:id=>fields[id]},esc:v=>String(v??''),fmt:v=>String(v),warehouseEditReady:()=>ready,
  selectedStoreIds:()=>{assert.fail('catalog must not depend on marketplace filters')},save:()=>saves++};
 vm.runInNewContext(readFileSync(new URL('../../packaging-v1.js',import.meta.url),'utf8'),ctx);
 const before=JSON.stringify(s);
 ctx.window.renderPackagingCatalog();assert.match(rows.innerHTML,/Пакет основной/);assert.match(rows.innerHTML,/Коробка другая/);assert.match(rows.innerHTML,/Основной/);assert.match(rows.innerHTML,/Инферно/);assert.equal(JSON.stringify(s),before);
 search.value='Пакет';ctx.window.refreshOpenPackagingCatalog();assert.match(rows.innerHTML,/Пакет основной/);assert.doesNotMatch(rows.innerHTML,/Коробка другая/);
 s.settings.packagingV1.items=[];ready=false;search.value='';ctx.window.refreshOpenPackagingCatalog();assert.match(rows.innerHTML,/Загружаем упаковку/);
 s.settings.packagingV1.items=[main];ready=true;ctx.window.refreshOpenPackagingCatalog();assert.match(rows.innerHTML,/Пакет основной/);assert.equal(saves,0);
});
