import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';

const html=readFileSync(new URL('../../index.html',import.meta.url),'utf8');
const cloud=readFileSync(new URL('../../cloud-sync-v3.js',import.meta.url),'utf8');
const report=readFileSync(new URL('../../kaspi-report-v2.js',import.meta.url),'utf8');

test('Products reload preserves search page and the approved ranking filter while legacy controls stay reset',()=>{
  assert.match(html,/const PRODUCT_UI_KEY=KEY\+'_product_ui_v1'/);
  assert.match(html,/savedView=localStorage\.getItem\(ACTIVE_VIEW_KEY\)/);
  assert.match(html,/startupView=!freshLogin/);
  assert.match(html,/function readProductUi\(\)/);
  assert.match(html,/function rememberProductUi\(patch=\{\}\)/);
  assert.match(html,/rememberProductUi\(\{q:/);
  assert.match(html,/rememberProductUi\(\{page:productPage\}/);
  assert.match(html,/const savedProductUi=readProductUi\(\),savedRankSort=/);
  assert.match(html,/rankSort:savedRankSort,rankDays:savedRankDays,rankDirection:savedRankDirection/);
  assert.match(html,/let productFilter='all';\nlet productFboOnly=false;\nlet productSort='name';/);
  assert.match(html,/let productRankSort=savedRankSort,productRankDays=savedRankDays,productRankDirection=savedRankDirection/);
});

test('bottom nav allocates one column per nine visible tabs',()=>{
  assert.match(html,/grid-template-columns:repeat\(9,minmax\(0,1fr\)\)/);
  assert.match(html,/data-view="prices"/);
});

test('Products reject invalid quantities and remove the ignored duplicate minimum field',()=>{
  assert.doesNotMatch(html,/eminSimple/);
  assert.match(html,/id="pstock" type="number" min="0" step="1"/);
  assert.match(html,/id="pmin" type="number" min="0" step="1"/);
  assert.match(html,/id="emin" type="number" min="0" step="1"/);
  assert.match(html,/Начальный остаток должен быть целым числом от 0/);
  assert.match(html,/Минимальный остаток должен быть целым числом от 0/);
  assert.match(html,/bundle-qty" type="number" min="1" step="1"/);
});

test('Products keep alias search and expose only one compact ranking control',()=>{
  const search=html.slice(html.indexOf('function productSearchHaystack('),html.indexOf('\nfunction readProductUi',html.indexOf('function productSearchHaystack(')));
  for(const token of ['kaspiAliases','wbAliases','wb2Aliases','ozonAliases','vendorCode','nmId','chrtId','barcode'])assert.match(search,new RegExp(token));
  assert.match(html,/id="q" class="search" placeholder="Поиск по названию или артикулам"/);
  assert.doesNotMatch(html,/data-product-filter=/);
  assert.doesNotMatch(html,/data-product-sort=/);
  assert.doesNotMatch(html,/id="productFilterPicker"/);
  assert.doesNotMatch(html,/id="productSortPicker"/);
  assert.doesNotMatch(html,/id="productSortDirection"/);
  assert.match(html,/id="productRankButton" type="button" class="btn product-rank-button" onclick="openProductRankFilter\(\)"/);
  assert.match(html,/id="productRankDaysInput" type="number" min="1" max="365"/);
});

test('Products ignore legacy saved filter sort state but persist the new ranking state',()=>{
  assert.match(html,/filter:'all',sort:'name',sortDirections:\{name:'asc'\},period:'30',customFrom:'',customTo:''/);
  assert.match(html,/rememberProductUi\(\{rankSort:productRankSort,rankDays:productRankDays,rankDirection:productRankDirection,page:1\}\)/);
  assert.match(html,/let productFilter='all';\nlet productFboOnly=false;\nlet productSort='name';/);
  assert.doesNotMatch(html,/id="productAtWarehouseCard"/);
  assert.doesNotMatch(html,/id="productAtWarehouseQty"/);
});

test('Products protect read-only cached state and live stock deletion',()=>{
  assert.match(html,/function requireWarehouseEditReady\(\)/);
  assert.match(html,/data-warehouse-readonly-cache/);
  assert.match(html,/Нельзя удалить товар с остатком/);
  assert.match(cloud,/applyWarehouseSnapshot=function\(remote\)\{\n  if\(typeof invalidateProductRenderStats==='function'\)invalidateProductRenderStats\(\)/);
  assert.match(cloud,/save=function\(\)\{\n  if\(typeof invalidateProductRenderStats==='function'\)invalidateProductRenderStats\(\)/);
});

test('Marketplace SKU ownership is checked in create edit and relink paths',()=>{
  assert.match(html,/function marketplaceSkuOwner\(field,value,excludeId=''/);
  assert.match(html,/function validateProductMarketplaceSkus\(values,excludeId=''/);
  assert.match(html,/validateProductMarketplaceSkus\(\{kaspi:kaspiSku,wb:wbSku,wb2:wb2Sku,ozon:ozonSku\},p\.id\)/);
  assert.match(html,/validateProductMarketplaceSkus\(\{kaspi,wb,wb2,ozon\},reused\?\.id\|\|'',isInferno\)/);
  assert.match(html,/marketplaceSkuOwner\(field,next,p\?\.id\)/);
});

test('Base product list cards stay compact and Ozon zero is not shown before load',()=>{
  const card=html.split('\n').find(x=>x.startsWith('function productCard('))||'';
  assert.doesNotMatch(card,/p\.photo|class="thumb"|p\.category|Без категории/);
  assert.doesNotMatch(card,/<b>\$\{physical\} шт\.<\/b><div class="muted">в продаже<\/div>/);
  assert.match(card,/class="name">\$\{esc\(p\.name\)\}<\/div>/);
  assert.match(html,/#productList \.name\{font-size:12px;line-height:1\.15;white-space:nowrap;overflow:hidden;text-overflow:ellipsis\}/);
  assert.match(html,/#productList\{gap:1px\}/);
  assert.match(html,/#productList>\.item\{padding:6px 8px;border-radius:9px\}/);
  assert.match(html,/id="productFboQty">—</);
});

test('Product details show progress before waiting on combined finance',()=>{
  const start=html.indexOf('async function openProduct(');
  const end=html.indexOf('\nfunction ',start+10);
  const fn=html.slice(start,end>start?end:start+16000);
  assert.match(fn,/Обновляю данные товара…/);
  assert.ok(fn.indexOf('Обновляю данные товара…')<fn.indexOf('await window.refreshAllMarketUnitProfit()'));
});


test('Advertising page exposes a 30-day audit of unresolved expenses for WB1 and WB2',()=>{
  assert.match(html,/onclick="adsCloseSettings\(\);openAdsLinkAudit\(\)">Аудит привязки<\/button>/);
  assert.match(html,/async function openAdsLinkAudit\(period\)/);
  assert.match(html,/function openReportAdsLinkAudit\(\)/);
  assert.match(report,/openReportAdsLinkAudit\(\)/);
  assert.match(html,/\/api\/wb-ad-link-audit\?market=/);
  assert.match(html,/Без привязки · /);
  assert.match(html,/function setAdsAuditMarket\(market\)/);
  assert.match(html,/chip\('WB1','WB 1'\)/);
  assert.match(html,/chip\('WB2','WB 2'\)/);
});

test('Products keep search FBO filter and one ranking button without old dropdown controls',()=>{
  assert.doesNotMatch(html,/<select id="filter"/);
  assert.doesNotMatch(html,/<select id="sort"/);
  assert.doesNotMatch(html,/<input id="filter"/);
  assert.doesNotMatch(html,/<input id="sort"/);
  assert.doesNotMatch(html,/class="product-picker/);
  assert.doesNotMatch(html,/class="product-sort-direction"/);
  assert.doesNotMatch(html,/data-product-period=/);
  assert.match(html,/id="q" class="search" placeholder="Поиск по названию или артикулам"/);
  assert.match(html,/id="productRankButton" type="button" class="btn product-rank-button"/);
  assert.match(html,/id="productFboCard" type="button" class="card purchase-filter-card" onclick="toggleProductFboFilter\(\)"/);
  assert.match(html,/aria-pressed="false"/);
});

test('FBO Ozon metric toggles a positive-FBO product filter and keeps search combined',()=>{
  assert.match(html,/function syncProductFboFilterCard\(\)/);
  assert.match(html,/button\.classList\.toggle\('active',productFboOnly\)/);
  assert.match(html,/button\.setAttribute\('aria-pressed',productFboOnly\?'true':'false'\)/);
  assert.match(html,/function toggleProductFboFilter\(\)\{productFboOnly=!productFboOnly;productPage=1;/);
  const start=html.indexOf('function renderProducts(rebuildStats=false){');
  const end=html.indexOf('\nfunction wbRelinkNotice(',start);
  const render=html.slice(start,end);
  assert.match(render,/!productFboOnly\|\|\(Number\(stats\.fboMap\?\.get\(String\(p\.id\)\)\)\|\|0\)>0/);
  assert.match(render,/&&\(!q\|\|String\(stats\.searchMap\.get\(String\(p\.id\)\)\|\|''\)\.includes\(q\)\)/);
  assert.match(render,/На FBO Ozon по этому запросу товаров нет\./);
});


test('Products paints the tab before heavy statistics and warms cache off the critical path',()=>{
  assert.match(html,/function scheduleProductRenderWarmup\(delay=350\)/);
  assert.match(html,/productIdle\(warm,1800\)/);
  assert.match(html,/function invalidateProductRenderStats\(\)\{productRenderStatsCache=null;clearTimeout\(productHeavyMetricTimer\);scheduleProductRenderWarmup\(\)\}/);
  const start=html.indexOf('function openView(view,remember=true){');
  const end=html.indexOf("document.querySelectorAll('nav button').forEach(b=>b.onclick",start);
  const fn=html.slice(start,end);
  assert.match(fn,/const productsNeedFirstPaint=view==='products'&&!productRenderStatsCache/);
  assert.match(fn,/requestAnimationFrame\(\(\)=>\{/);
  assert.match(fn,/try\{render\(\)\}/);
  assert.match(fn,/invalidateProductRenderStats\(\);renderProducts\(true\)/);
  assert.ok(fn.indexOf("finalView.classList.add('active')")<fn.indexOf('requestAnimationFrame('));
  assert.ok(fn.indexOf('requestAnimationFrame(')<fn.indexOf('try{render()}'));
});

test('Products show current buyer-delivery stock and selected-period projected profit',()=>{
  assert.doesNotMatch(html,/Введено в продажу за 30 дней|productReceived30/);
  assert.match(html,/В пути до покупателя/);
  assert.match(html,/id="productToBuyerQty">—</);
  assert.match(html,/Прибыль в пути до покупателя/);
  assert.match(html,/id="productToBuyerProfit">—</);
  assert.match(html,/onclick="openToBuyerProfitBreakdown\(\)"/);
  assert.match(html,/function marketplaceOrderInTransitToBuyer\(/);
  assert.match(html,/function marketplaceToBuyerSnapshot\(/);
  assert.match(html,/marketProductQtyMap=new Map\(\)/);
  assert.match(html,/function marketplaceToBuyerProfitRows\(periodStats,snapshot=marketplaceToBuyerSnapshot\(\)\)/);
  assert.match(html,/projected=transitQty\*unitProfit/);
  assert.match(html,/function marketplaceToBuyerProfitSummary\(periodStats,snapshot\)/);
  assert.match(html,/buyer&&cardProfitReady\?marketplaceToBuyerProfitSummary\(cardProfitStats,buyer\):null/);
  assert.match(html,/const title='Прибыль в пути до покупателя',spec=productRankSpec\(\)/);
  assert.match(html,/SORTED','ACCEPTED_BY_CARRIER','SENT_TO_CARRIER','READY_FOR_PICKUP/);
  assert.match(html,/KASPI_DELIVERY_TRANSIT/);
  assert.match(html,/DELIVERING/);
  assert.match(html,/SOLD'\]\.includes\(st\)\)return false/);
  assert.match(html,/COMPLETED'\]\.includes\(u\)\|\|st==='ARCHIVE'/);
});

test('Products combine free sale and warehouse stock in one top metric',()=>{
  const section=html.slice(html.indexOf('<section id="products"'),html.indexOf('<section id="movement"'));
  assert.match(section,/<div class="label">Доступно<\/div><div class="num" id="productStockQty">—<\/div>/);
  assert.doesNotMatch(section,/productAtWarehouseQty|productAtWarehouseCard/);
  assert.match(html,/set\('productStockQty',Math\.round\(stats\.availableTotal\+stats\.warehouseTotal\)/);
});

test('Products static shell never shows unconfirmed zero totals',()=>{
  for(const id of ['productStockQty','productReservedQty','productInboundQty','productFboQty','productStockCost','productStockProfit','productToBuyerQty','productToBuyerProfit']){
    assert.match(html,new RegExp('id="'+id+'">—<'));
  }
  assert.match(html,/id="productList" class="list"><div class="empty">Подготавливаю товары…<\/div>/);
});


test('Products expose one numeric period and use it across card analytics',()=>{
  assert.doesNotMatch(html,/data-product-period=/);
  assert.doesNotMatch(html,/id="productPeriod"/);
  assert.doesNotMatch(html,/id="productPeriodStatus"/);
  assert.doesNotMatch(html,/id="productCustomRange"/);
  assert.match(html,/id="productRankDaysInput" type="number" min="1" max="365"/);
  assert.match(html,/function productRankSpec\(\)/);
  assert.match(html,/function productRankButtonText\(\).*Период · /);
  assert.match(html,/function productCard\(p,metric=.*period=productRankSpec\(\)/);
  assert.match(html,/profitLabel=period\?\.label\|\|'30 дней'/);
  assert.match(html,/period=productRankSpec\(\),periodStats=currentProductPeriodStats\(period\)/);
  assert.doesNotMatch(html,/PRODUCT_CARD_PROFIT_SPEC/);
  assert.doesNotMatch(html,/Продажи\/день за 25 дней/);
});

test('Products rank by orders, buyouts or total profit for one persistent custom day count',()=>{
  assert.match(html,/function openProductRankFilter\(\)/);
  assert.match(html,/option value="sales".*>Количество заказанных штук<\/option>/);
  assert.match(html,/option value="buyouts".*>Количество выкупленных штук<\/option>/);
  assert.match(html,/option value="profit".*>Общей прибыли<\/option>/);
  assert.match(html,/function applyProductRankFilter\(\)/);
  assert.match(html,/days<1\|\|days>365/);
  assert.match(html,/function ensureProductRankStats\(force=false\)/);
  const start=html.indexOf('function renderProducts(rebuildStats=false){');
  const end=html.indexOf('\nfunction wbRelinkNotice(',start);
  const render=html.slice(start,end);
  assert.match(render,/if\(productRankSort!=='name'&&rankReady\)rows\.sort\(\(a,b\)=>compareProductsForList\(a,b,productRankSort,productRankDirection,stats,rankStats,rankSpec,true\)\)/);
  assert.match(render,/else rows\.sort\(\(a,b\)=>String\(a\?\.name\|\|''\)\.localeCompare/);
  assert.match(render,/productRankSort==='sales'&&typeof compareProductOrderQuantity==='function'\)rows\.sort/);
  assert.match(render,/productRankSort==='buyouts'&&rankReady\)rows\.sort\(\(a,b\)=>compareProductsForList\(a,b,'sales'/);
  assert.doesNotMatch(render,/currentProductSort\(|productSortDirection\(|data-product-sort/);
});

test('Products uses scoped Bordeaux cards, controls and green search while preserving all stock metrics and actions',()=>{
 const css=readFileSync(new URL('../../ads-bordeaux.css',import.meta.url),'utf8');
 const style=css.slice(css.indexOf('/* Products: use the shared compact Bordeaux theme.'));
 assert.match(css,/body:has\(#products\.active\),body:has\(#home\.active\)[^{]*\{\s*--bg:#faf4f2/);
 assert.match(html,/ads-bordeaux\.css\?v=20261231-products-top-row/);
 assert.match(style,/body:has\(#products\.active\) nav button\[data-view="products"\]\.active\{background:var\(--ad-soft\)/);
 assert.match(style,/#products\.active \.product-stock-metrics\{grid-template-columns:repeat\(2,minmax\(0,1fr\)\)/);
 assert.match(style,/#products\.active \.product-stock-metrics \.num\{[^}]*overflow-wrap:anywhere/);
 assert.match(style,/#products\.active #q\{[^}]*border:2px solid #14965c/);
 assert.match(style,/#products\.active #productStoreTabs\.store-multi-tabs\{grid-template-columns:repeat\(5,minmax\(0,1fr\)\)/);
 assert.match(style,/#products\.active #productStoreTabs>button.active,[^{]*\[aria-pressed="true"\]\{background:var\(--ad-gradient\)/);
 assert.doesNotMatch(style,/display:none|visibility:hidden|pointer-events:none|\.badge\.(?:ok|warn|bad)/);
 const product=html.slice(html.indexOf('<section id="products"'),html.indexOf('</section>',html.indexOf('<section id="products"')));
 for(const id of ['productStockQty','productReservedQty','productInboundQty','productFboQty','productStockCost','productStockProfit','productToBuyerQty','productToBuyerProfit','productToBuyerProfitCoverage','productWarehouseFilter','productRankButton','productStoreTabs','productCategoryPicker','productList','productPager'])assert.ok(product.includes('id="'+id+'"'),id);
 for(const action of ['openReserveBreakdown()','toggleProductFboFilter()','openStockProfitBreakdown()','openToBuyerProfitBreakdown()','openPackagingCatalog()','scheduleProductSearch()','openProductRankFilter()'])assert.ok(product.includes(action),action);
});

test('warehouse selector, injected history and packaging controls share one non-wrapping top grid',()=>{
 const css=readFileSync(new URL('../../ads-bordeaux.css',import.meta.url),'utf8');
 const markup=html.slice(html.indexOf('<section id="products"'),html.indexOf('<div class="metrics product-stock-metrics">',html.indexOf('<section id="products"')));
 assert.match(markup,/class="product-top-tools"><div id="productWarehouseFilterBar"[^]*<label[^]*for="productWarehouseFilter">Склад учёта<\/label>[^]*onchange="setProductWarehouseFilter\(this.value\)"[^]*<div class="pack-toolbar"><button[^]*onclick="openPackagingCatalog\(\)"[^]*<\/button><\/div><\/div>$/);
 assert.match(css,/#products\.active \.product-top-tools\{display:grid;grid-template-columns:minmax\(0,1fr\) minmax\(0,2.25fr\)/);
 assert.match(css,/#products\.active \.product-top-tools \.pack-toolbar\{display:grid;grid-template-columns:minmax\(0,1.16fr\) minmax\(0,1fr\)/);
 assert.match(css,/#products\.active \.product-top-tools \.pack-toolbar \.btn\{[^}]*min-height:40px;min-width:0;white-space:normal/);
 assert.match(css,/body:has\(#products\.active\) #products #productRankButton\.active\{color:#fff\}/);
});
