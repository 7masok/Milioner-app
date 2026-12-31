import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {splitWarehouses} from '../src/unified-warehouse-model.js';
import {readFileSync} from 'node:fs';
const code=readFileSync(new URL('../../store-selection-v1.js',import.meta.url),'utf8');
const html=readFileSync(new URL('../../index.html',import.meta.url),'utf8');
// Minimal DOM with identity and connectivity: replacing innerHTML detaches
// controls just as a mobile browser cancels a pending tap on removed nodes.
function productStoreBox(ctx,section='products'){
 let controls=[],writes=0,markup='';
 const box={classList:{add(){}},setAttribute(){},querySelectorAll(){return controls;},get writes(){return writes;},
  get innerHTML(){return markup;},set innerHTML(value){markup=value;writes++;for(const b of controls)b.isConnected=false;controls=[...value.matchAll(/data-store-select="([^"]+)"/g)].map(([_,market])=>{
   let attrs=new Map([['aria-pressed','false']]),classes=new Set(['market-tab']);
   return {dataset:{storeSelect:market},isConnected:true,classList:{contains:key=>classes.has(key),toggle(key,on){on?classes.add(key):classes.delete(key);}},getAttribute:key=>attrs.get(key),setAttribute:(key,val)=>attrs.set(key,val),finishTap(){if(this.isConnected)ctx.toggleStoreSelection(section,market);}};
  });}
 };
 return box;
}
function fixture(saved=new Map(),{photoCards,wb3Only=false,shipments=[],recommendations=[]}={}){
 const elements=new Map(),requests=[],calls={renders:0};
 const element={innerHTML:'',classList:{add(){},toggle(){}},setAttribute(){}};elements.set('orderStoreSelection',{...element});
 const ctx={URL,URLSearchParams,Response,AbortController,Date,Number,String,Math,Map,Set,JSON,
  WAREHOUSE_SCOPE_CONFIG:{enabled:true},warehouseScope:{enabled:true},WB3_ONLY:wb3Only,AbortSignal,appRuntimeStarted:true,
  location:{href:'https://warehouse.test/',origin:'https://warehouse.test',pathname:'/',search:'',assign(){throw Error('must not navigate');}},
  localStorage:{getItem:k=>saved.get(k)||null,setItem:(k,v)=>saved.set(k,v)},sessionStorage:{getItem:()=>null},APP_FRESH_LOGIN_KEY:'fresh',
  document:{getElementById:id=>elements.get(id)||null,querySelector:()=>null,querySelectorAll:()=>[]},
  state:{products:[{id:'main',wb:'MAIN',stock:6},{id:'inferno:child',wb3:'CHILD',stock:6,wbVariant:{nmId:'123',chrtId:456}}],settings:{},purchases:[],movements:[],wbOrderFeed:[]},
  productWarehouseFilter:'all',
  MILLIONER_API:'https://warehouse.test',selectedOrderMarket:'all',selectedWbAccount:'all',orderPage:1,productPage:1,productFboOnly:false,productUnlinkedOnly:false,productUiFrame:fn=>fn(),
  fetch:async(url,options)=>{requests.push({url,options});const data={ok:true,fetchedAt:1,sizes:{'123:456':{quantity:12}},items:{}};if(url.includes('/card-groups'))data.cards=photoCards?.[new URL(url).searchParams.get('market')]||[];return Response.json(data);},
  productCard:()=>'<div class="item row"><div class="grow"><div class="name">Товар</div></div></div>',
  esc:value=>String(value).replaceAll('&','&amp;').replaceAll('"','&quot;'),
  normalizeName:x=>String(x??'').trim().toLowerCase(),rememberProductUi(){},
  normalizeWarehouseSnapshot:s=>({...s}),renderMarketplaceOrders(){calls.renders++;},renderIntegrationStatus(){},renderProducts(){},renderPurchases(){},renderPurchasePlan(){},renderMovement(){},
  purchaseShipmentGroups:()=>shipments,purchaseRecommendations:()=>recommendations,purchasePage:1,purchasePlanSelection:new Set(),productForm:()=>'<h3>Добавить товар</h3>',validateProductMarketplaceSkus:()=>true,
  startAppRuntime(){},applyWarehouseSnapshot:s=>{ctx.state=s;},save(){throw Error('selection must not save warehouse');},
  prod:id=>ctx.state.products.find(p=>p.id===id),purchaseCoverDays:()=>25,reportPeriodStart:()=>1,reportPeriodEnd:()=>100,
  isBundleProduct:()=>false,marketplaceLifecycleStage:()=> 'new',stockProducts:()=>ctx.state.products,
  productAvailableStock:p=>p.stock-(p.reserved||0),purchaseInboundTimeline:id=>ctx.state.purchases.filter(p=>p.productId===id).map(row=>({row,qty:row.qty,status:row.status,days:1})),purchaseWorkflowStage:r=>r.workflowStageId,purchaseWarehouseQty:r=>r.qty,purchaseLastUnitCost:()=>100,
  alert:m=>{throw Error(m);},setTimeout,clearTimeout,setInterval:()=>1,
 };
 ctx.window=ctx;elements.set('orderStoreSelection',productStoreBox(ctx,'home'));vm.createContext(ctx);
 vm.runInContext(html.slice(html.indexOf('function productLinkedMarkets('),html.indexOf('function toggleProductLinkSort('))+'\n'+html.slice(html.indexOf('function productMatchesStore('),html.indexOf('function productStoreEmptyText(')),ctx);
 vm.runInContext(html.slice(html.indexOf('function bundleEligibleProducts('),html.indexOf('function editProductForm(')),ctx);
 vm.runInContext(html.slice(html.indexOf('function reusableManualProduct('),html.indexOf('function arrivalProductOptions(')),ctx);
 vm.runInContext(html.slice(html.indexOf('function marketplaceSkuOwner('),html.indexOf('function applyEditedMarketplaceSku(')),ctx);
 vm.runInContext(html.slice(html.indexOf('function showProductSkuConflict('),html.indexOf('function renderProducts(')),ctx);
 vm.runInContext(code,ctx);
 return {ctx,elements,requests,calls,saved};
}
test('five independent store buttons toggle without a navigation, parent WB category or All button',()=>{
 const f=fixture(),ctx=f.ctx,buttons=f.elements.get('orderStoreSelection');
 assert.doesNotMatch(buttons.innerHTML,/>Все<|>WB</);for(const label of ['Kaspi','WB1','WB2','WB3','Ozon'])assert.ok(buttons.innerHTML.includes('>'+label+'</button>'));
 ctx.toggleStoreSelection('home','WB3');assert.equal(ctx.selectedStoreIds('home').length,5);
 ctx.toggleStoreSelection('home','WB');assert.deepEqual([...ctx.selectedStoreIds('home')],['Kaspi','WB2','Ozon','WB3']);
 assert.equal(ctx.selectedOrderMarket,'all');assert.equal(f.calls.renders,2);
 const reload=fixture(f.saved);assert.deepEqual([...reload.ctx.selectedStoreIds('home')],['Kaspi','WB2','Ozon','WB3']);
});
test('WB3 home tap survives integration and order refresh, even when storage is full',()=>{
 const f=fixture(new Map([['sklad_stores_v2_home','["WB","WB2","Ozon"]']])),ctx=f.ctx,box=f.elements.get('orderStoreSelection');
 const [kaspi,wb1,wb2,wb3,ozon]=box.querySelectorAll();
 assert.equal(wb3.getAttribute('aria-pressed'),'false');assert.equal(box.writes,1);
 // Refresh must preserve the physical pointer target from touch-down to touch-up.
 for(let i=0;i<4;i++){ctx.renderIntegrationStatus();ctx.renderMarketplaceOrders();}
 assert.equal(box.querySelectorAll()[3],wb3);assert.equal(box.writes,1);
 ctx.localStorage.setItem=()=>{throw Error('QuotaExceededError');};
 wb3.finishTap();assert.equal(wb3.getAttribute('aria-pressed'),'true');
 assert.deepEqual([...ctx.selectedStoreIds('home')],['WB','WB2','Ozon','WB3']);
 assert.equal(wb1.getAttribute('aria-pressed'),'true');assert.equal(wb2.getAttribute('aria-pressed'),'true');assert.equal(ozon.getAttribute('aria-pressed'),'true');assert.equal(kaspi.getAttribute('aria-pressed'),'false');
 ctx.renderIntegrationStatus();wb3.finishTap();assert.equal(wb3.getAttribute('aria-pressed'),'false');assert.equal(box.writes,1);
 kaspi.finishTap();assert.equal(kaspi.getAttribute('aria-pressed'),'true');assert.equal(box.writes,1);
 assert.match(html,/if\(!globalThis.unifiedWarehouseEnabled\)document.querySelectorAll\('.market-tab\[data-market\]'\)/);
});
test('single missing-link shop selection never merges WB1 and WB3 with identical seller codes',()=>{
 const f=fixture(),ctx=f.ctx;const [main,child]=ctx.state.products;main.wb=child.wb3='SHARED';
 f.elements.set('productStoreTabs',productStoreBox(ctx));
 const active=()=>f.elements.get('productStoreTabs').querySelectorAll().filter(b=>b.getAttribute('aria-pressed')==='true').map(b=>b.dataset.storeSelect);
 ctx.paintStoreSelection('products',f.elements.get('productStoreTabs'));
 assert.deepEqual(active(),[]);assert.equal(ctx.productMatchesSelectedStores(main,'products'),true);assert.equal(ctx.productMatchesSelectedStores(child,'products'),true);
 ctx.toggleStoreSelection('products','WB3');assert.deepEqual(active(),['WB3']);assert.equal(ctx.productMatchesSelectedStores(main,'products'),true);assert.equal(ctx.productMatchesSelectedStores(child,'products'),false);
 ctx.toggleStoreSelection('products','WB');assert.deepEqual(active(),['WB']);assert.equal(ctx.productMatchesSelectedStores(main,'products'),false);assert.equal(ctx.productMatchesSelectedStores(child,'products'),true);
 assert.equal(fixture(f.saved).ctx.productMissingStore(),'WB');
 ctx.toggleStoreSelection('products','WB');assert.deepEqual(active(),[]);assert.equal(ctx.productMatchesSelectedStores(main,'products'),true);
 assert.equal(ctx.productMatchesSelectedStores(child,'products'),true);assert.equal(f.requests.length,0);
 assert.deepEqual([...ctx.selectedStoreIds('products')],['Kaspi','WB','WB2','WB3','Ozon']);assert.deepEqual([...ctx.selectedStoreIds('home')],['Kaspi','WB','WB2','Ozon']);
});
test('mobile tap survives background updates and a filled local-storage quota',()=>{
 const f=fixture(),ctx=f.ctx,box=productStoreBox(ctx);f.elements.set('productStoreTabs',box);
 const pending=[];let renders=0;ctx.productUiFrame=fn=>pending.push(fn);ctx.renderProducts=()=>{renders++;ctx.paintStoreSelection('products',box);};
 ctx.paintStoreSelection('products',box);
 const [kaspi,wb1,wb2]=box.querySelectorAll();
 // Touch starts on Kaspi, background refresh runs before release.
 for(let i=0;i<5;i++)ctx.paintStoreSelection('products',box);
 assert.equal(box.querySelectorAll()[0],kaspi);assert.equal(box.writes,1);
 ctx.localStorage.setItem=()=>{throw new Error('QuotaExceededError');};
 kaspi.finishTap();assert.equal(kaspi.getAttribute('aria-pressed'),'true');assert.equal(ctx.productMissingStore(),'Kaspi');
 ctx.paintStoreSelection('products',box);assert.equal(box.querySelectorAll()[0],kaspi);
 kaspi.finishTap();assert.equal(kaspi.getAttribute('aria-pressed'),'false');assert.equal(ctx.productMissingStore(),'');
 wb1.finishTap();wb2.finishTap();assert.equal(wb1.getAttribute('aria-pressed'),'false');assert.equal(wb2.getAttribute('aria-pressed'),'true');assert.equal(ctx.productMissingStore(),'WB2');
 assert.equal(pending.length,1);pending.shift()();assert.equal(renders,1);assert.equal(box.writes,1);
 assert.equal(f.requests.length,0);ctx.toggleProductUnlinkedOnly();assert.equal(ctx.productMissingStore(),'');assert.equal(wb2.getAttribute('aria-pressed'),'false');
});
test('product photos use each warehouse catalog even when both shops use the same seller code',async()=>{
 const wb1='https://basket-01.wbbasket.ru/wb1.webp',wb3='https://basket-03.wbbasket.ru/wb3.webp';
 const {ctx,requests}=fixture(new Map(),{photoCards:{
  WB:[{vendorCode:'SHARED',nmId:'12',photo:wb1}],
  WB3:[{vendorCode:'SHARED',nmId:'34',photo:wb3}]
 }});
 const main={id:'main',wb:'SHARED'},inferno={id:'inferno:child',wb3:'SHARED'};
 ctx.productCard(main);ctx.productCard(inferno);ctx.productCard(main);
 await new Promise(resolve=>setImmediate(resolve));
 assert.equal(requests.filter(r=>r.url.includes('/card-groups')).length,2);
 assert.ok(requests.some(r=>r.url.endsWith('/api/unified/market-prices/card-groups?market=WB3')));
 assert.ok(ctx.productCard(main).includes('src="'+wb1+'"'));
 assert.ok(ctx.productCard(inferno).includes('src="'+wb3+'"'));
 assert.ok(ctx.productCard({id:'group',variantMarket:'WB',variantNmId:'12'}).includes('src="'+wb1+'"'));
 assert.doesNotMatch(ctx.productCard({id:'stale',wb:'SHARED',wbIdentity:{nmId:'99'}}),/<img/);
 assert.doesNotMatch(ctx.productCard({id:'unlinked',wb2:'SHARED'}),/<img/);
});
test('standalone Inferno uses its local WB catalog and keeps existing imported photos while loading',async()=>{
 const previous='https://basket-03.wbbasket.ru/previous.webp',photo='https://basket-03.wbbasket.ru/current.webp';
 const {ctx,requests}=fixture(new Map(),{wb3Only:true,photoCards:{WB:[{vendorCode:'INFERNO',nmId:'90',photo}]}});
 const product={id:'child',wb:'INFERNO',photo};
 assert.ok(ctx.productCard({...product,photo:previous}).includes('src="'+previous+'"'));
 await new Promise(resolve=>setImmediate(resolve));
 assert.equal(requests[0].url,'https://warehouse.test/api/market-prices/card-groups?market=WB');
 assert.ok(ctx.productCard({...product,photo:previous}).includes('src="'+photo+'"'));
});
test('the same main session is forwarded to the gateway and full-snapshot revisions stay composite',async()=>{
 const f=fixture(),headers={Authorization:'Bearer opaque-session'};
 await f.ctx.fetch('https://warehouse.test/api/warehouse-state',{method:'PUT',headers,body:JSON.stringify({baseRevision:100000002,state:{}})});
 assert.equal(f.requests[0].url,'https://warehouse.test/api/unified/warehouse-state');assert.equal(JSON.parse(f.requests[0].options.body).baseRevision,100000002);assert.equal(f.requests[0].options.headers.Authorization,headers.Authorization);
 await f.ctx.fetch('https://warehouse.test/api/market-prices?market=WB3',{method:'POST',body:JSON.stringify({market:'WB3',baseRevision:100000002})});
 assert.equal(JSON.parse(f.requests[1].options.body).baseRevision,2);assert.match(f.requests[1].url,/\/api\/unified\/market-prices/);
 await f.ctx.fetch('https://warehouse.test/api/fbo-warehouse/reserve',{method:'POST',body:JSON.stringify({warehouseRevision:100000002})});assert.equal(JSON.parse(f.requests[2].options.body).warehouseRevision,1);
});
test('a main-only response from a legacy editor retains Inferno instead of treating it as deleted',()=>{
 const f=fixture();f.ctx.state.settings={unifiedWarehouseVersion:1,infernoSettings:{name:'Inferno'}};
 f.ctx.applyWarehouseSnapshot({products:[{id:'new-main'}],settings:{name:'main'}});
 assert.deepEqual(Array.from(f.ctx.state.products,x=>x.id),['new-main','inferno:child']);assert.equal(f.ctx.state.settings.unifiedWarehouseVersion,1);
});
test('Inferno procurement uses its exact FBO size and subtracts own free stock and paid inbound',async()=>{
 const f=fixture();f.ctx.setPurchaseWarehouseFilter('inferno');const p=f.ctx.prod('inferno:child');p.reserved=2;
 f.ctx.state.wbOrderFeed=[{market:'WB3',productId:p.id,qty:50,creationDate:50}];f.ctx.state.purchases=[{id:'inferno:p',productId:p.id,qty:10,status:'to_me',workflowStageId:'paid'}];
 f.ctx.startAppRuntime();await new Promise(resolve=>setTimeout(resolve,0));
 const [row]=f.ctx.purchaseRecommendations();assert.equal(row.qty,24);assert.equal(row.fbo,12);assert.equal(row.inbound,10);assert.equal(f.ctx.__lastPurchaseRecommendations[0].qty,24);
});
test('purchase stages precede accounting warehouse selector and marketplace tabs are not created',()=>{
 const section=html.slice(html.indexOf('<section id="purchases"'),html.indexOf('</section>',html.indexOf('<section id="purchases"')));
 assert.doesNotMatch(section,/<h2[^>]*>Закупки|purchaseStoreSelection|ozonFboSuppliesBtn/);
 assert.match(section,/id="purchaseWorkflowBar"[\s\S]*id="purchaseWarehouseFilter"[\s\S]*id="purchasePlan"/);
 assert.doesNotMatch(code,/purchaseStoreSelection/);
});
test('purchases select accounting warehouse independently of old store preferences and keep whole shipments',()=>{
 const main={id:'main',stock:6},other={id:'bay',stockWarehouseKey:'loc-bay'},inferno={id:'inferno:child'};
 const rows=[{key:'a',rows:[{productId:main.id}]},{key:'b',rows:[{productId:other.id}]},{key:'c',rows:[{productId:inferno.id}]},{key:'mixed',rows:[{productId:main.id},{productId:other.id}]}];
 const recs=[main,other].map(product=>({productId:product.id,product,qty:3}));
 const saved=new Map([['sklad_stores_v2_purchases',JSON.stringify(['Kaspi'])]]),f=fixture(saved,{shipments:rows,recommendations:recs});
 f.ctx.state.products.push(other);f.ctx.state.settings.extraProductWarehouses=[{key:'loc-bay',name:'Байстор'}];
 f.elements.set('purchaseWarehouseFilterBar',{});f.elements.set('purchaseWarehouseFilter',{dataset:{}});
 f.ctx.renderPurchases();const e=f.elements.get('purchaseWarehouseFilter');assert.match(e.innerHTML,/>Все склады<.*>Основной<.*>Инферно<.*>Байстор/);assert.equal(e.value,'all');
 assert.deepEqual(Array.from(f.ctx.purchaseShipmentGroups(),g=>g.key),['a','b','c','mixed']);assert.deepEqual(Array.from(f.ctx.selectedStoreIds('purchases')),['Kaspi','WB','WB2','WB3','Ozon']);
 f.ctx.purchasePlanSelection.add('main');f.ctx.purchasePage=4;f.ctx.setPurchaseWarehouseFilter('loc-bay');
 assert.equal(e.value,'loc-bay');assert.equal(f.ctx.purchasePage,1);assert.equal(f.ctx.purchasePlanSelection.size,0);assert.equal(saved.get('sklad_purchase_warehouse_v1'),'loc-bay');
 assert.deepEqual(Array.from(f.ctx.purchaseShipmentGroups(),g=>g.key),['b','mixed']);assert.equal(f.ctx.purchaseShipmentGroups()[1].rows.length,2);
 assert.deepEqual(Array.from(f.ctx.purchaseRecommendations(),g=>g.productId),['bay']);
 assert.deepEqual(Array.from(f.ctx.selectedStoreIds('purchases')),['Kaspi','WB','WB2','Ozon']);
 f.ctx.setPurchaseWarehouseFilter('inferno');assert.deepEqual(Array.from(f.ctx.purchaseShipmentGroups(),g=>g.key),['c']);assert.deepEqual(Array.from(f.ctx.selectedStoreIds('purchases')),['WB3']);
 f.ctx.toggleStoreSelection('home','WB3');assert.equal(e.value,'inferno');assert.deepEqual(Array.from(f.ctx.purchaseShipmentGroups(),g=>g.key),['c']);assert.equal(f.requests.length,0);
 f.ctx.setPurchaseWarehouseFilter('all');assert.equal(f.ctx.purchaseShipmentGroups().length,4);
});

test('order totals never label an unknown or foreign WB3 currency as tenge',()=>{
 const context={String,Number,Math,marketplaceLifecycleStage:()=> 'new',isPendingMarketplaceLine:()=>false};
 const line=html.split('\n').find(l=>l.startsWith('function marketplaceOrderTotals('));vm.createContext(context);vm.runInContext(line,context);
 const result=context.marketplaceOrderTotals([{market:'WB3',lines:[{qty:1,totalPrice:300,currency:'RUB'}]}]);assert.equal(result.qty,1);assert.equal(result.amount,0);assert.equal(result.partial,true);assert.equal(result.amountKnown,false);
});

test('new Inferno record IDs are canonical on the wire without changing foreign product references',()=>{
 const f=fixture();f.ctx.state.purchases=[{id:'new-lot',productId:'inferno:child',shipmentId:'new-shipment',adjustmentMovementId:'new-move'}];f.ctx.state.movements=[{id:'new-move',productId:'inferno:child'}];
 const wire=f.ctx.normalizeWarehouseSnapshot(f.ctx.state);assert.equal(wire.purchases[0].id,'inferno:new-lot');assert.equal(wire.purchases[0].shipmentId,'inferno:new-shipment');assert.equal(wire.purchases[0].adjustmentMovementId,wire.movements[0].id);assert.equal(f.ctx.state.purchases[0].id,'new-lot');
 f.ctx.state.products[1].components=[{productId:'main',qty:1}];const invalid=f.ctx.normalizeWarehouseSnapshot(f.ctx.state);assert.equal(invalid.products[1].components[0].productId,'main');
});

test('product analytics include only selected store sources even for a shared product',()=>{
 const start=html.indexOf('function selectedProductPeriodStats('),end=html.indexOf('function currentProductPeriodStats(',start),ctx={Map,Set,Object,Number,globalThis:null,unifiedWarehouseEnabled:true,selectedStoreIds:()=>['WB3']};ctx.globalThis=ctx;vm.createContext(ctx);vm.runInContext(html.slice(start,end),ctx);
 const source=new Map([['shared',{qty:12,profit:600,unitProfit:50,sources:{Ozon:{qty:10,profit:500},WB3:{qty:2,profit:100}}}]]),row=ctx.selectedProductPeriodStats(source).get('shared');assert.equal(row.qty,2);assert.equal(row.profit,100);assert.equal(row.unitProfit,50);assert.deepEqual(Object.keys(row.sources),['WB3']);assert.equal(source.get('shared').qty,12);
});

test('choosing a missing-link store clears the FBO-only filter',()=>{
 const f=fixture();f.ctx.productFboOnly=true;f.ctx.toggleStoreSelection('products','Ozon');assert.equal(f.ctx.productFboOnly,false);
});

test('WB products awaiting relink remain visible in their own store without selecting Ozon',()=>{
 const p={id:'ring',warehouseAdded:true,name:'Кольцо 3 розовое',wb:'',wbAliases:[],wbRelinkRequired:{oldSku:'Кольцо 3 розовое'}},before=JSON.stringify(p);
 for(const [stores,expected]of [[['WB'],true],[['Kaspi','WB','WB2'],true],[['Ozon'],true],[['WB2'],true],[['WB3'],true],[[],true]]){
  const f=fixture(new Map([['sklad_stores_v2_products',JSON.stringify(stores)]]));assert.equal(f.ctx.productMatchesSelectedStores(p,'products'),expected,stores.join(','));
 }
 assert.equal(JSON.stringify(p),before);assert.equal(p.wb,'');
 const second={id:'ring2',warehouseAdded:true,wb2RelinkRequired:{oldSku:'old'}};const f=fixture(new Map([['sklad_stores_v2_products','["WB2"]']]));assert.equal(f.ctx.productMatchesSelectedStores(second,'products'),true);assert.equal(f.ctx.productMatchesSelectedStores(p,'products'),true);
});

test('unstocked legacy marketplace cards stay outside Products even when all stores or their old WB marker are selected',()=>{
 const f=fixture(),ghost={id:'old-empty',name:'Старая карточка',wbRelinkRequired:{oldSku:'old'}},before=JSON.stringify(f.ctx.state);f.ctx.state.products.push(ghost);
 assert.equal(f.ctx.productMatchesSelectedStores(ghost,'products'),false);
 f.ctx.toggleStoreSelection('products','Ozon');assert.equal(f.ctx.productMatchesSelectedStores(ghost,'products'),false);
 assert.equal(f.ctx.state.products.includes(ghost),true);assert.equal(f.ctx.state.products.length,3);
});
test('a manually added zero-stock card stays in the catalog and old purchased zero-stock cards remain available',()=>{
 const f=fixture(),manual={id:'manual',warehouseAdded:true,wb:'new'},old={id:'old',wb:'old',stock:0};f.ctx.state.products.push(manual,old);f.ctx.state.purchases.push({id:'old-lot',productId:'old',qty:1,remainingQty:0,status:'received'});
 assert.equal(f.ctx.productMatchesSelectedStores(manual,'products'),true);assert.equal(f.ctx.productMatchesSelectedStores(old,'products'),true);
});
test('a user-owned size group with a WB1 child link is excluded only by the WB1 missing-link filter',()=>{
 const f=fixture(new Map([['sklad_stores_v2_products','["WB"]']])),group={id:'ring-group',name:'Кольцо три серебристое',kind:'variant-group',variantMarket:'WB',wb:''},legacy={id:'ring-old',variantGroupId:'ring-group',stock:2},size={id:'ring-size',variantGroupId:'ring-group',wb:'barcode',stock:0};f.ctx.state.products.push(group,legacy,size);
 assert.equal(f.ctx.productMatchesSelectedStores(group,'products'),false);assert.equal(group.wb,'');assert.equal(f.ctx.productMatchesSelectedStores({...group,kind:'simple',variantMarket:''},'products'),false);
 f.ctx.toggleStoreSelection('products','WB');f.ctx.toggleStoreSelection('products','Ozon');assert.equal(f.ctx.productMatchesSelectedStores(group,'products'),true);
});
test('deselecting all product stores shows all owned catalog products',()=>{
 const f=fixture(new Map([['sklad_stores_v2_products','[]']]));
 assert.equal(f.ctx.productMatchesSelectedStores({id:'owned',warehouseAdded:true},'products'),true);
 assert.equal(f.ctx.productMatchesSelectedStores({id:'external'},'products'),false);
 assert.equal(f.ctx.productMatchesSelectedStores({id:'linked',warehouseAdded:true,kaspi:'123'},'products'),true);
 assert.equal(f.ctx.productMatchesSelectedStores({id:'alias',warehouseAdded:true,kaspiAliases:['123']},'products'),true);
});


test('legacy manual empty cards and confirmed WB cards survive introduction of ownership flag',()=>{
 const f=fixture(),manual={id:'legacy0000001',name:'Legacy manual',kind:'simple',stock:0},linked={id:'legacy0000002',stock:0,wb:'legacy C',wbIdentity:{nmId:'123',chrtId:456,vendorCode:'legacy C'}};
 for(const p of [manual,linked]){const before=JSON.stringify(p);assert.equal(f.ctx.productMatchesSelectedStores(p,'products'),true);assert.equal(JSON.stringify(p),before);}
 const onlyWb=fixture(new Map([['sklad_stores_v2_products','["WB"]']]));assert.equal(onlyWb.ctx.productMatchesSelectedStores(linked,'products'),false);assert.equal(onlyWb.ctx.productMatchesSelectedStores(manual,'products'),true);
 for(const p of [{...linked,id:'recovered-wb1-123'}, {...manual,wbVariant:{nmId:'123'}}, {...linked,wbRelinkRequired:{oldSku:'old'}}, {...manual,warehouseAdded:false}, {...linked,wbIdentity:{nmId:'123',chrtId:456,vendorCode:'other'}}])assert.equal(f.ctx.productMatchesSelectedStores(p,'products'),false);
});

test('unlinked-only mode includes owned cards with an obsolete SKU independently of enabled stores',()=>{
 const {ctx}=fixture();
 ctx.productUnlinkedOnly=true;
 assert.equal(ctx.productMatchesSelectedStores({id:'owned',warehouseAdded:true,wbRelinkRequired:{oldSku:'old'}},'products'),true);
 assert.equal(ctx.productMatchesSelectedStores({id:'linked',warehouseAdded:true,wb:'new'},'products'),false);
 ctx.toggleStoreSelection('products','Ozon');assert.equal(ctx.productUnlinkedOnly,false);assert.equal(ctx.productMissingStore(),'Ozon');
 ctx.toggleProductUnlinkedOnly();assert.equal(ctx.productUnlinkedOnly,true);assert.equal(ctx.productMissingStore(),'');
 ctx.toggleProductUnlinkedOnly();assert.equal(ctx.productUnlinkedOnly,false);assert.equal(ctx.productMissingStore(),'');
});

function productCreation(selection, overrides={}){
 const f=fixture(),{ctx,elements}=f;
 let serial=0,saved=0;
 Object.assign(ctx,{
  id:()=>String(++serial),save:()=>saved++,requireWarehouseEditReady:()=>true,rememberCategory(){},
  render(){},closeModal(){},readCategoryPicker:()=>'',categoryPickerHtml:()=>'',productDisplayCost:()=>0,
  log(type,productId,qty){const row={id:'m'+(++serial),type,productId,qty};ctx.state.movements.push(row);return row;},
 });
 for(const [id,value] of Object.entries({pn:'Тест',pkind:'simple',pw:'MAIN-NEW',pwb3:'WB3-NEW',pcost:'25',pstock:'9',pmin:'3',pInfernoStock:'4',pInfernoMin:'2',...overrides}))elements.set(id,{value});
 elements.set('productWarehouseMain',{checked:selection.includes('main')});
 elements.set('productWarehouseInferno',{checked:selection.includes('inferno')});
 return {...f,saves:()=>saved};
}
test('product form always opens with neither warehouse selected and blocks Create until one is marked',()=>{
 const {ctx,elements}=productCreation([]);
 const verifyInitial=()=>{
  const markup=ctx.productForm();
  for(const id of ['Main','Inferno']){
   assert.match(markup,new RegExp('id="productWarehouse'+id+'"'));
   assert.doesNotMatch(markup,new RegExp('id="productWarehouse'+id+'"[^>]* checked'));
  }
  assert.match(markup,/id="createProductButton"[^>]* disabled/);
  assert.match(markup,/id="pMainMarketFields" style="display:none"/);
  assert.match(markup,/id="pInfernoMarketFields"[^>]*style="display:none"/);
 };
 verifyInitial();
 for(const m of ['Kaspi','WB','WB2','Ozon','WB3'])ctx.toggleStoreSelection('products',m);
 verifyInitial();
 elements.set('createProductButton',{disabled:true});elements.set('productWarehouseRequired',{style:{}});
 for(const [main,inferno] of [[true,false],[true,true],[false,true],[false,false]]){
  elements.get('productWarehouseMain').checked=main;
  elements.get('productWarehouseInferno').checked=inferno;
  ctx.refreshNewProductWarehouseFields();
  assert.equal(elements.get('createProductButton').disabled,!main&&!inferno);
  assert.equal(elements.get('productWarehouseRequired').style.display,main||inferno?'none':'block');
 }
});
test('one or both warehouses create only selected products with independent stock and links',()=>{
 for(const selection of [['main'],['inferno'],['main','inferno']]){
  const f=productCreation(selection);
  f.ctx.createProduct();
  const {main,inferno}=splitWarehouses(JSON.parse(JSON.stringify(f.ctx.normalizeWarehouseSnapshot(f.ctx.state))));
  const mainNew=main.products.filter(x=>x.name==='Тест'),infernoNew=inferno.products.filter(x=>x.name==='Тест');
  assert.deepEqual(mainNew.map(x=>[x.wb,x.stock,x.min]),selection.includes('main')?[['MAIN-NEW',9,3]]:[]);
  assert.deepEqual(infernoNew.map(x=>[x.wb,x.stock,x.min]),selection.includes('inferno')?[['WB3-NEW',4,2]]:[]);
  for(const [snapshot,newRows] of [[main,mainNew],[inferno,infernoNew]]){
   assert.equal(snapshot.purchases.length,newRows.length);
   assert.equal(snapshot.movements.length,newRows.length);
   if(newRows.length){
    assert.equal(snapshot.purchases[0].productId,newRows[0].id);
    assert.equal(snapshot.purchases[0].remainingQty,newRows[0].stock);
    assert.equal(snapshot.purchases[0].adjustmentMovementId,snapshot.movements[0].id);
   }
  }
  assert.equal(f.saves(),1);
 }
});
test('nothing is created if no warehouse is selected or Inferno validation fails',()=>{
 for(const [selection,overrides,error] of [[[],{},/Выберите хотя бы один склад/],[['main','inferno'],{pwb3:'CHILD'},/Артикул WB3 «CHILD» уже привязан к товару/],[['main','inferno'],{pw:'MAIN'},/WB1 артикул .* уже привязан/],[['main','inferno'],{pInfernoStock:'-1'},/Начальный остаток/]]){
  const f=productCreation(selection,overrides);
  assert.throws(()=>f.ctx.createProduct(),error);
  assert.equal(f.ctx.state.products.length,2);
  assert.equal(f.saves(),0);
 }
});
test('bundle creation keeps each component list local and rejects cross-warehouse references',()=>{
 for(const invalid of [false,true]){
  const {ctx}=productCreation(['main','inferno'],{pkind:'bundle'});
  ctx.readBundleComponents=key=>[{productId:key==='pbundleRows'||invalid?'main':'inferno:child',qty:2}];
  if(invalid){assert.throws(()=>ctx.createProduct(),/с того же склада/);assert.equal(ctx.state.products.length,2);continue;}
  ctx.createProduct();
  const {main,inferno}=splitWarehouses(JSON.parse(JSON.stringify(ctx.normalizeWarehouseSnapshot(ctx.state))));
  assert.equal(main.products.at(-1).components[0].productId,'main');
  assert.equal(inferno.products.at(-1).components[0].productId,'child');
  assert.equal(main.purchases.length+inferno.purchases.length,0);
 }
});

test('settings adds a distinct warehouse and new product form requires a checkbox there too',()=>{
 const f=productCreation([]);
 const {ctx,elements}=f;
 ctx.showSheet=x=>{ctx.sheet=x;};
 elements.set('newProductWarehouseName',{value:'  Резерв   2  '});
 ctx.addProductWarehouse();
 const [{key,name}]=ctx.state.settings.extraProductWarehouses;
 assert.equal(name,'Резерв 2');assert.match(ctx.sheet,/Резерв 2/);
 assert.throws(()=>ctx.addProductWarehouse(),/уже есть/);
 assert.match(ctx.productForm(),new RegExp('id="productWarehouse'+key+'"'));
 elements.set('productWarehouse'+key,{checked:true});
 elements.set('newWarehouseStock-'+key,{value:'5'});
 elements.set('newWarehouseMin-'+key,{value:'2'});
 elements.set('createProductButton',{disabled:true});
 ctx.refreshNewProductWarehouseFields();
 assert.equal(elements.get('createProductButton').disabled,false);
 ctx.createProduct();
 const {main,inferno}=splitWarehouses(JSON.parse(JSON.stringify(ctx.normalizeWarehouseSnapshot(ctx.state))));
 const row=main.products.find(x=>x.stockWarehouseKey===key);
 assert.equal(row.stock,5);assert.equal(row.min,2);assert.equal(row.wb,'');
 assert.equal(main.settings.extraProductWarehouses[0].name,name);
 assert.equal(main.purchases[0].productId,row.id);
 assert.equal(inferno.products.length,1);
 assert.equal(f.saves(),2);
});
test('edit keeps the source warehouse checked and adds independent linked catalog placements without copying inventory',()=>{
 const {ctx}=productCreation([]);
 const p=ctx.prod('main');p.name='Сердце 3Д';p.stock=19;p.kaspi='KSP';p.wb='MAIN';
 assert.match(ctx.editProductWarehouseBlock(p),/Основной.*Изменить склады/);
 assert.doesNotMatch(ctx.editProductWarehouseBlock(p),/Инферно/);
 const {copies}=ctx.prepareProductWarehouseCopies([p],['inferno']);
 ctx.applyProductWarehouseCopies(copies);
 assert.equal(copies.length,1);assert.equal(copies[0].name,'Сердце 3Д');assert.equal(copies[0].stock,0);
 assert.equal(copies[0].wb,undefined);assert.equal(copies[0].kaspi,undefined);
 assert.match(ctx.editProductWarehouseBlock(p),/Основной, Инферно/);
 assert.equal(ctx.prepareProductWarehouseCopies([p],['inferno']).copies.length,0);
 assert.equal(ctx.prepareProductWarehouseCopies(copies,['main']).copies.length,0);
 assert.equal(p.stock,19);assert.equal(p.kaspi,'KSP');
});
test('bulk all respects filters and adds once, already assigned Inferno cards are counted separately',()=>{
 const {ctx,elements,saves}=productCreation([]);
 ctx.isLegacyVariantRow=()=>false;ctx.state.products.push({id:'unfiltered',name:'Не в списке',stock:5});
 ctx.prod('main').name='Из основного';ctx.prod('inferno:child').name='Уже Инферно';
 const filtered=[ctx.prod('main'),ctx.prod('inferno:child')];
 elements.set('bulkProductWarehouseTools',{});
 ctx.renderProducts=()=>ctx.renderBulkProductWarehouse(filtered);
 ctx.showSheet=x=>{ctx.sheet=x;};
 ctx.renderProducts();ctx.selectAllBulkProductWarehouses({checked:true});ctx.openBulkProductWarehouse();
 assert.match(ctx.sheet,/Склады учёта/);
 elements.set('bulkProductWarehouseTarget',{value:'inferno'});
 elements.set('bulkProductWarehouseOperation',{value:'enable'});
 elements.set('bulkProductWarehousePreview',{});
 elements.set('bulkProductWarehouseSave',{});
 ctx.previewBulkProductWarehouse();
 assert.match(elements.get('bulkProductWarehousePreview').textContent,/Включить: 1 · Без изменений: 1/);
 ctx.saveBulkProductWarehouse();
 assert.equal(saves(),1);assert.equal(ctx.state.products.length,4);
 const copy=ctx.state.products.at(-1);
 assert.match(copy.id,/^inferno:/);assert.equal(copy.name,'Из основного');assert.equal(copy.stock,0);
 assert.equal(ctx.state.purchases.length,0);assert.equal(ctx.state.movements.length,0);
});
test('product checkboxes are ready immediately and select all uses checked, mixed and unchecked states',()=>{
 const {ctx,elements}=productCreation([]);
 ctx.isLegacyVariantRow=()=>false;
 const first=ctx.prod('main'),second=ctx.prod('inferno:child');
 const box={},all={},action={};
 elements.set('bulkProductWarehouseTools',box);
 elements.set('bulkProductWarehouseAll',all);
 elements.set('bulkProductWarehouseAction',action);
 let filtered=[first,second];
 ctx.renderProducts=()=>ctx.renderBulkProductWarehouse(filtered);
 ctx.renderProducts();
 assert.equal(box.hidden,false);
 assert.equal(action.hidden,true);
 assert.match(ctx.bulkProductWarehouseCard(first,'<article>Карточка</article>'),/type="checkbox"/);
 assert.equal(all.checked,false);
 ctx.selectBulkProductWarehouse({value:first.id,checked:true});
 assert.equal(all.indeterminate,true);assert.equal(action.textContent,'Склады · 1');
 ctx.selectAllBulkProductWarehouses({checked:true});
 assert.equal(all.checked,true);assert.equal(all.indeterminate,false);assert.equal(action.textContent,'Склады · 2');
 ctx.selectAllBulkProductWarehouses({checked:false});
 assert.equal(all.checked,false);assert.equal(action.hidden,true);
 ctx.selectBulkProductWarehouse({value:first.id,checked:true});
 filtered=[second];ctx.renderProducts();
 assert.equal(action.hidden,true);
 assert.equal(ctx.bulkWarehouseSourceProducts().length,0);
});
test('bulk never pulls bundle stock across warehouses and accepts components selected together',()=>{
 const {ctx}=productCreation([]);
 ctx.isBundleProduct=p=>p?.kind==='bundle';
 const part=ctx.prod('main'),bundle={id:'bundle',name:'Набор',kind:'bundle',components:[{productId:part.id,qty:2}],stock:0};
 ctx.state.products.push(bundle);
 assert.throws(()=>ctx.prepareProductWarehouseCopies([bundle],['inferno']),/Сначала добавьте.*компонент/);
 assert.equal(ctx.state.products.length,3);
 const {copies}=ctx.prepareProductWarehouseCopies([bundle,part],['inferno']);
 assert.equal(copies.length,2);assert.equal(copies[1].components[0].productId,copies[0].id);
});

test('one catalog row per explicit family, never by name; switch off and on with the same IDs',()=>{
 const {ctx}=productCreation([]);ctx.isLegacyVariantRow=()=>false;
 const p=ctx.prod('main');p.stock=19;
 const copy=ctx.prepareProductWarehouseCopies([p],['inferno']).copies[0];ctx.applyProductWarehouseCopies([copy]);
 const sameName={id:'different',name:p.name};ctx.state.products.push(sameName);
 assert.deepEqual(Array.from(ctx.warehouseDisplayRows([p,copy,sameName]),x=>x.id),[p.id,sameName.id]);
 let plan=ctx.planWarehouseAssignment([p,copy],'inferno','disable');
 assert.equal(plan.changes[0].id,copy.id);assert.equal(plan.skipped.length,0);
 copy.stockWarehouseDisabled=true;assert.equal(ctx.warehousePlacementActive(copy),false);
 plan=ctx.planWarehouseAssignment([p,copy],'inferno','enable');
 assert.equal(plan.copies.length,0);assert.equal(plan.changes[0].id,copy.id);assert.equal(p.stock,19);
 copy.stock=1;assert.equal(ctx.warehousePlacementActive(copy),true);
 assert.match(ctx.planWarehouseAssignment([p,copy],'inferno','disable').skipped[0],/остаток/);
 copy.stock=0;delete copy.stockWarehouseDisabled;copy.wb3='B';assert.match(ctx.planWarehouseAssignment([p,copy],'inferno','disable').skipped[0],/привязка/);
});
test('mass category applies across warehouses and leaves unselected families alone',()=>{
 const {ctx,elements,saves}=productCreation([]);ctx.isLegacyVariantRow=()=>false;
 const p=ctx.prod('main');const copy=ctx.prepareProductWarehouseCopies([p],['inferno']).copies[0];ctx.applyProductWarehouseCopies([copy]);
 ctx.renderProducts=()=>ctx.renderBulkProductWarehouse([p]);ctx.renderProducts();ctx.selectAllBulkProductWarehouses({checked:true});
 elements.set('bulkProductCategory',{value:'Кольца'});ctx.readCategoryPicker=()=> 'Кольца';
 ctx.saveBulkProductCategory();
 assert.equal(p.category,'Кольца');assert.equal(copy.category,'Кольца');assert.notEqual(ctx.prod('inferno:child').category,'Кольца');assert.equal(saves(),1);
});

test('warehouse breakdown stays out of product rows and separates received lots from sales availability',()=>{
 const {ctx}=productCreation([]);
 const main=ctx.prod('main');
 Object.assign(main,{name:'Венчик',stock:0,stockWarehouseFamily:'whisk'});
 ctx.state.products.push({id:'baystore:whisk',name:'Венчик',stock:0,stockWarehouseKey:'baystore',stockWarehouseFamily:'whisk'});
 ctx.state.settings.productWarehouses=[{id:'baystore',name:'Байстор'}];
 ctx.isLegacyVariantRow=()=>false;
 ctx.purchaseAtWarehouseQty=id=>id===main.id?150:0;
 ctx.showSheet=html=>{ctx.sheet=html};
 const list=ctx.bulkProductWarehouseCard(main,'<article>Остаток на складе: 150 шт.</article>',ctx.state.products);
 assert.match(list,/checkbox/);
 assert.doesNotMatch(list,/openProductWarehouseBreakdown|Основной: 0|Байстор: 0/);
 ctx.openProductWarehouseBreakdown(main.id);
 assert.match(ctx.sheet,/В продаже: 0 шт. · На складе: 150 шт./);
});

test('correcting Baystore accounting keeps product, lots and history IDs, and retires the empty Main placement',()=>{
 const {ctx}=productCreation([]);
 ctx.isLegacyVariantRow=()=>false;
 const loc='loc-baystore',p=ctx.prod('main');
 Object.assign(p,{name:'Венчик голд',stock:0,cost:409});
 ctx.state.settings.extraProductWarehouses=[{key:loc,name:'Байстор'}];
 const {copies:[stub]}=ctx.prepareProductWarehouseCopies([p],[loc]);
 ctx.state.products.push(stub);
 ctx.state.purchases.push({id:'lot150',productId:p.id,shipmentId:'bay',status:'at_warehouse',qty:150,landedUnitCost:409});
 ctx.state.movements.push({id:'old',productId:p.id,qty:150});
 const before=JSON.stringify([ctx.state.purchases,ctx.state.movements]);
 const plan=ctx.planWarehouseAccountingCorrection([p,stub],loc);
 assert.equal(plan.changes.length,1);
 assert.equal(plan.changes[0].warehouse,150);
 assert.equal(ctx.productWarehouseKey(p),'main');
 ctx.applyWarehouseAccountingCorrection(plan,loc);
 assert.equal(ctx.productWarehouseKey(p),loc);
 assert.equal(p.id,'main');assert.equal(p.cost,409);
 assert.equal(ctx.productWarehouseKey(stub),'main');
 assert.equal(ctx.warehousePlacementActive(stub),false);
 assert.equal(JSON.stringify([ctx.state.purchases,ctx.state.movements]),before);
 assert.equal(ctx.planWarehouseAccountingCorrection([p,stub],loc).changes.length,0);
});

test('accounting correction refuses a real destination record and leaves a mixed purchase intact',()=>{
 const {ctx}=productCreation([]);
 ctx.isLegacyVariantRow=()=>false;
 const loc='loc-baystore',p=ctx.prod('main');
 ctx.state.settings.extraProductWarehouses=[{key:loc,name:'Байстор'}];
 const item={id:'another',name:'Не Байстор',stock:3};
 const {copies:[stub]}=ctx.prepareProductWarehouseCopies([p],[loc]);
 ctx.state.products.push(item,stub);
 ctx.state.sales=[{id:'prior',productId:stub.id,qty:1}];
 assert.match(ctx.planWarehouseAccountingCorrection([p],loc).blocked[0],/самостоятельный учёт/);
 ctx.state.sales=[];
 ctx.state.purchases.push({id:'a',productId:p.id,shipmentId:'both',qty:2,status:'at_warehouse'},{id:'b',productId:item.id,shipmentId:'both',qty:3,status:'at_warehouse'});
 const plan=ctx.planWarehouseAccountingCorrection([p],loc);
 assert.equal(plan.changes.length,0);
 assert.match(plan.blocked[0],/оста[юе]тся на другом складе/);
 assert.equal(ctx.planWarehouseAccountingCorrection([p,item],loc).changes.length,2);
});

test('warehouse picker is first, without bulk marks, and does not save warehouse data',()=>{
 const products=html.match(/<section id="products"[^>]*>(.*?)<\/section>/s)[1];
 assert.match(products,/^<div class="product-top-tools"><div id="productWarehouseFilterBar"/);
 assert.doesNotMatch(products,/bulkProductWarehouseAll|bulkProductWarehouseTools/);
 const render=html.slice(html.indexOf('function renderProducts('),html.indexOf('function wbRelinkNotice('));
 assert.doesNotMatch(render,/bulkProductWarehouseCard|renderBulkProductWarehouse/);
 assert.match(render,/productMatchesWarehouseFilter\(p\)/);
 const {ctx,elements}=fixture();
 ctx.state.settings.extraProductWarehouses=[{key:'loc-demo',name:'Байстор'}];
 const bay={id:'bay',stockWarehouseKey:'loc-demo',warehouseAdded:true};
 ctx.state.products.push(bay);
 elements.set('productWarehouseFilterBar',{});
 elements.set('productWarehouseFilter',{dataset:{}});
 ctx.syncProductWarehouseFilter();
 assert.match(elements.get('productWarehouseFilter').innerHTML,/>Все склады<.*>Основной<.*>Инферно<.*>Байстор</);
 assert.equal(elements.get('productWarehouseFilter').value,'all');
 ctx.productPage=3;ctx.setProductWarehouseFilter('loc-demo');
 assert.equal(ctx.productPage,1);
 assert.deepEqual(ctx.state.products.filter(ctx.productMatchesWarehouseFilter),[bay]);
 ctx.setProductWarehouseFilter('inferno');
 const inferno=ctx.prod('inferno:child');inferno.warehouseAdded=true;
 assert.equal(ctx.productMatchesWarehouseListStore(inferno),true);
 assert.equal(ctx.productMatchesWarehouseFilter(bay),false);
 ctx.setProductWarehouseFilter('all');
 assert.equal(ctx.productMatchesWarehouseFilter(bay),true);
});

test('product summary follows Main, Baystore, Inferno and All without changing data',()=>{
 const {ctx,elements}=fixture();
 Object.assign(ctx,{homeOrdersSettled:true,groupMarketplaceOrders:rows=>rows,
  marketplaceOrderInTransitToBuyer:()=>true,isPendingMarketplaceLine:()=>false,
  fmt:String,syncProductFboFilterCard(){},productRenderStatsCache:null,productIdle:f=>f()});
 const pending=[];ctx.setTimeout=(f)=>{pending.push(f);return 1;};
 const load=(start,end)=>vm.runInContext(html.slice(html.indexOf(start),html.indexOf(end)),ctx);
 load('function productMatchesStore(', 'function productStoreEmptyText(');
 load('function reservedStockTotal(', 'async function openStockProfitBreakdown(');
 load('function marketplaceLineStockUnits(', 'async function openToBuyerProfitBreakdown(');
 load('function productValuationStockMap(', 'function renderProducts(');
 const main=ctx.prod('main'),inferno=ctx.prod('inferno:child');
 const bay={id:'bay',stockWarehouseKey:'loc-bay',stock:150,cost:409,warehouseAdded:true};
 const stale={id:'stub',stockWarehouseKey:'loc-bay',stock:0,stockWarehouseDisabled:true};
 Object.assign(main,{stock:50,cost:100,ozon:'main-offer'});Object.assign(inferno,{stock:3,cost:2,warehouseAdded:true});
 Object.assign(bay,{ozon:'bay-offer',ozonAliases:['100']});
 ctx.state.products.push(bay,stale);
 ctx.state.settings.extraProductWarehouses=[{key:'loc-bay',name:'Байстор'}];
 ctx.state.reservations=[{active:true,source:'WB',productId:'main',qty:2},{active:true,source:'Ozon',productId:'bay',qty:5}];
 ctx.state.ozonOrderFeed=[{market:'Ozon',lines:[{productId:'main',qty:4},{productId:'bay',qty:6},{productId:'',qty:7}]}];
 ctx.state.wbOrderFeed=[{market:'WB3',lines:[{productId:'inferno:child',qty:1}]}];
 const stats={products:ctx.state.products,stockMap:new Map([['main',48],['bay',145],['inferno:child',3]]),physicalMap:new Map([['main',50],['bay',150],['inferno:child',3]]),reservedMap:new Map([['main',2],['bay',5]]),atWarehouseMap:new Map(),atWarehouseCostMap:new Map(),costLotsMap:new Map(),transitMap:new Map([['main',10],['bay',20]])};
 ctx.productRenderStatsCache=stats;
 const profits=new Map([['main',{qty:2,unitProfit:4,sources:{Ozon:{qty:2,profit:8}}}],['bay',{qty:2,unitProfit:10,sources:{Ozon:{qty:2,profit:20}}}],['inferno:child',{qty:1,unitProfit:2,sources:{WB3:{qty:1,profit:2}}}]]);
 const ids=['productStockQty','productReservedQty','productInboundQty','productStockCost','productStockProfit','productToBuyerQty','productToBuyerProfit'];
 for(const id of [...ids,'productToBuyerProfitCoverage','productFboQty'])elements.set(id,{});
 const visible=()=>ids.map(id=>elements.get(id).textContent);
 const render=()=>ctx.renderProductSummary(stats,profits,true,profits,true);
 const before=JSON.stringify(ctx.state);
 ctx.setProductWarehouseFilter('main');render();
 assert.deepEqual(visible(),['48 шт.','2 шт.','10 шт.','—','200','4 шт.','16']);
 ctx.scheduleProductHeavyMetrics(stats);
 ctx.setProductWarehouseFilter('loc-bay');render();pending.shift()();
 assert.deepEqual(visible(),['145 шт.','5 шт.','20 шт.','61350','1500','6 шт.','60']);
 assert.deepEqual([...ctx.reserveBreakdown(true,true)].map(x=>x.stockUnits),[5]);
 assert.deepEqual([...ctx.marketplaceToBuyerSnapshot(true).marketProductQtyMap.keys()],['bay']);
 ctx.setProductWarehouseFilter('inferno');render();
 assert.deepEqual(visible(),['3 шт.','0 шт.','0 шт.','6','6','1 шт.','2']);
 ctx.setProductWarehouseFilter('all');render();
 assert.deepEqual(visible(),['196 шт.','7 шт.','30 шт.','66356','1706','18 шт.','78']);
 const allTotals=visible();ctx.toggleStoreSelection('products','Ozon');render();assert.deepEqual(visible(),allTotals);ctx.toggleStoreSelection('products','Ozon');
 assert.equal(JSON.stringify(ctx.state),before);

 const ozon=readFileSync(new URL('../../ozon-fbo-v1.js',import.meta.url),'utf8');
 const slice=(start,end)=>ozon.slice(ozon.indexOf(start),ozon.indexOf(end));
 ctx.data={accounts:[{stocks:{rows:[
  {offer_id:'main-offer',stocks:[{type:'fbo',present:8}]},
  {offer_id:'bay-offer',product_id:100,stocks:[{type:'fbo',present:12}]},
  {offer_id:'unknown',stocks:[{type:'fbo',present:7}]}
 ]}}]};
 vm.runInContext('let fboByKey,fboStockRows,fboTotal;'+slice('function rebuildFboMap(', 'window.ozonFboQtyForProduct=')+slice('function productFboSummaryTotal(', 'function populateOzonOrderFeed('),ctx);
 ctx.rebuildFboMap();
 for(const [warehouse,expected] of [['main','8 шт.'],['loc-bay','12 шт.'],['inferno','0 шт.'],['all','27 шт.']]){
  ctx.setProductWarehouseFilter(warehouse);ctx.updateFboMetric();
  assert.equal(elements.get('productFboQty').textContent,expected);
 }
});

test('missing link filters use active aliases, ignore obsolete articles, and respect explicit warehouse families',()=>{
 const {ctx}=fixture();const main={id:'m',warehouseAdded:true,stockWarehouseFamily:'family',kaspiAliases:['K']},copy={id:'inferno:c',warehouseAdded:true,stockWarehouseFamily:'family',wb:'W3'},sameName={id:'other',warehouseAdded:true,name:'same'},obsolete={id:'old',warehouseAdded:true,wb2:'OLD',wb2RelinkRequired:{oldSku:'OLD'}};
 ctx.state.products.push(main,copy,sameName,obsolete);
 ctx.toggleStoreSelection('products','Kaspi');assert.equal(ctx.productMatchesSelectedStores(main,'products'),false);assert.equal(ctx.productMatchesSelectedStores(copy,'products'),false);assert.equal(ctx.productMatchesSelectedStores(sameName,'products'),true);
 ctx.toggleStoreSelection('products','WB3');assert.equal(ctx.productMatchesSelectedStores(main,'products'),false);assert.equal(ctx.productMatchesSelectedStores(copy,'products'),false);
 ctx.toggleStoreSelection('products','WB2');assert.equal(ctx.productMatchesSelectedStores(obsolete,'products'),true);
 ctx.toggleStoreSelection('products','WB');assert.equal(ctx.productMatchesSelectedStores(copy,'products'),true);
});

test('imported WB3 cards stay out of the ordinary list and search until manually added',()=>{
 const f=fixture(),ctx=f.ctx,ghost={id:'inferno:cross',name:'Крест стразы',wb3:'Крест стразы',stock:0,warehouseAdded:false},owned={id:'inferno:owned-cross',name:'Крест зеленый',wb3:'Крест зеленый',stock:0,warehouseAdded:true};
 ctx.state.products.push(ghost,owned);
 for(const filter of ['', 'WB3','Kaspi']){if(filter)ctx.toggleStoreSelection('products',filter);assert.equal(ctx.productMatchesSelectedStores(ghost,'products'),false);}
 assert.equal(ghost.warehouseAdded,false);assert.equal(ghost.stock,0);assert.equal(f.requests.length,0);
 const render=html.slice(html.indexOf('function renderProducts('),html.indexOf('function wbRelinkNotice('));
 assert.doesNotMatch(render,/hiddenProductSearchRows|hiddenProductSearchCard|includeExistingCatalogProduct/);
});
test('manual Create adopts an existing hidden WB3 card and applies its opening stock once',()=>{
 const f=productCreation(['inferno'],{pwb3:'Крест стразы',pn:'Крест стразы',pInfernoStock:'5',pcost:'123'});
 const ghost={id:'inferno:cross',name:'Старое название',wb3:'Крест стразы',wb3Identity:{nmId:'321',chrtId:456},wbVariant:{market:'WB3',nmId:'321',chrtId:456},stock:0,cost:99,totalProfit:321,warehouseAdded:false};
 f.ctx.state.products.push(ghost);const before=f.ctx.state.products.length;
 assert.equal(f.ctx.productMatchesSelectedStores(ghost,'products'),false);
 f.ctx.createProduct();
 assert.equal(f.ctx.state.products.length,before);assert.equal(ghost.name,'Крест стразы');assert.equal(ghost.warehouseAdded,true);assert.equal(ghost.stock,5);assert.equal(ghost.totalProfit,321);assert.equal(ghost.wb3Identity.nmId,'321');
 assert.equal(f.ctx.state.purchases.length,1);assert.equal(f.ctx.state.purchases[0].productId,ghost.id);assert.equal(f.ctx.state.purchases[0].qty,5);assert.equal(f.ctx.state.movements.length,1);assert.equal(f.saves(),1);
 assert.equal(f.ctx.productMatchesSelectedStores(ghost,'products'),true);
 assert.throws(()=>f.ctx.createProduct(),/уже привязан/);
 assert.equal(f.ctx.state.purchases.length,1);assert.equal(f.ctx.state.products.length,before);
});
test('manual Create adopts a hidden WB3 record at zero stock without creating lots or a duplicate',()=>{
 const f=productCreation(['inferno'],{pwb3:'Крест стразы',pn:'Крест стразы',pInfernoStock:'0',pcost:'0'});
 const ghost={id:'inferno:cross',name:'Крест стразы',wb3:'Крест стразы',stock:0,warehouseAdded:false,cost:0};f.ctx.state.products.push(ghost);
 f.ctx.createProduct();assert.equal(ghost.warehouseAdded,true);assert.equal(ghost.stock,0);assert.equal(f.ctx.state.products.length,3);assert.equal(f.ctx.state.purchases.length,0);assert.equal(f.saves(),1);
});
test('manual Create adopts a unique hidden WB1 record by article, but does not merge different owners',()=>{
 const f=productCreation(['main'],{pw:'old-wb',pk:'old-kaspi',pkprice:'500',pstock:'0'});
 const p={id:'hidden-main',wb:'old-wb',kaspi:'old-kaspi',name:'Old',warehouseAdded:false,stock:0,totalProfit:42};f.ctx.state.products.push(p);f.ctx.createProduct();assert.equal(p.warehouseAdded,true);assert.equal(f.ctx.state.products.length,3);assert.equal(p.totalProfit,42);
 const g=productCreation(['main'],{pw:'old-wb',pk:'old-kaspi',pkprice:'500',pstock:'0'});const a={id:'a',wb:'old-wb',warehouseAdded:false,stock:0},b={id:'b',kaspi:'old-kaspi',warehouseAdded:false,stock:0};g.ctx.state.products.push(a,b);
 assert.throws(()=>g.ctx.createProduct(),/уже привязан/);assert.equal(a.warehouseAdded,false);assert.equal(b.warehouseAdded,false);assert.equal(g.saves(),0);
});
