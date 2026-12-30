import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const html=readFileSync(new URL('../../index.html',import.meta.url),'utf8');
const cloud=readFileSync(new URL('../../cloud-sync-v3.js',import.meta.url),'utf8');
const ads=readFileSync(new URL('../../kaspi-ads-v2.js',import.meta.url),'utf8');
const report=readFileSync(new URL('../../kaspi-report-v2.js',import.meta.url),'utf8');
const ozon=readFileSync(new URL('../../ozon-fbo-v1.js',import.meta.url),'utf8');
const compat=readFileSync(new URL('../../reservation-compat-v1.js',import.meta.url),'utf8');
const repair=readFileSync(new URL('../../save-conflict-v1.js',import.meta.url),'utf8');
const bell=readFileSync(new URL('../../stock-alerts-rescue-v1.js',import.meta.url),'utf8');
const server=readFileSync(new URL('../src/server.js',import.meta.url),'utf8');

test('Home header has final geometry in static HTML',()=>{
  const start=html.indexOf('<header>');
  const end=html.indexOf('</header>',start);
  const header=html.slice(start,end);
  for(const id of ['stockAlertBell','syncNowButton','kaspiStatusRow','wb1StatusRow','wb2StatusRow','wb3StatusRow','ozonStatusRow','cloudStatus','warehouseSnapshotNote']){
    assert.match(header,new RegExp('id="'+id+'"'));
  }
  assert.match(header,/class="sync sync-compact" data-compact-built="1"/);
  assert.match(header,/class="head-actions"/);
  assert.doesNotMatch(header,/aiAssistantButton|GPT/);
  assert.doesNotMatch(header,/class="title"|warehouse-logo|<span>Склад<\/span>/);
  assert.match(header,/class="headrow">[\s\S]*class="compact-market-stack"[\s\S]*class="head-actions"[\s\S]*class="header-status-line"/);
  assert.match(html,/#stockAlertBell\.stock-alert-button,#syncNowButton\{[^}]*border:1px solid var\(--line\)[^}]*color:#26313a/);
  assert.match(html,/#stockAlertBell \.stock-alert-icon,#syncNowButton \.sync-now-icon\{[^}]*width:19px;height:19px[^}]*stroke-width:1.9/);
  assert.match(header,/<svg class="stock-alert-icon" viewBox="0 0 24 24"/);
  assert.match(header,/<svg class="sync-now-icon" viewBox="0 0 24 24"/);
  const scope=readFileSync(new URL('../../warehouse-scope-v1.js',import.meta.url),'utf8');
  assert.doesNotMatch(scope,/header \.title/);
  assert.match(scope,/querySelector\('header'\)\?\.setAttribute\('aria-label', 'Инферно'\)/);

  const ai=readFileSync(new URL('../../ai-assistant-v1.js',import.meta.url),'utf8');
  assert.doesNotMatch(ai,/installButton|aiAssistantButton|insertBefore/);
  assert.match(html,/#stockAlertBell\.stock-alert-button,#syncNowButton\{[^}]*flex:0 0 36px/);
  assert.match(html,/\.compact-cloud\{[^}]*width:76px;min-width:76px;flex:0 0 76px/);
  assert.match(html,/#cloudStatus\{[^}]*width:76px;min-width:76px/);
  assert.match(html,/\.compact-market-stack\{[^}]*flex-direction:row/);
  assert.match(html,/@media\(prefers-reduced-motion:reduce\)\{header\{transition:none/);
});

test('header hides on down scroll, returns on up scroll, and ignores bounce and tiny jitter',()=>{
  const script=html.match(/<script id="warehouse-header-scroll">([\s\S]*?)<\/script>/)?.[1];
  assert.ok(script);
  const listeners={},frames=[],classes=new Set();
  let keyboardFocus=false;
  const header={offsetHeight:80,querySelector:()=>keyboardFocus?{}:null,
    classList:{remove:name=>classes.delete(name),toggle:(name,on)=>on?classes.add(name):classes.delete(name)},
    addEventListener:(name,fn)=>{listeners['header:'+name]=fn}};
  const window={scrollY:0,innerHeight:600,requestAnimationFrame:fn=>frames.push(fn),
    addEventListener:(name,fn,options)=>{listeners[name]=fn;if(name==='scroll')assert.equal(options.passive,true)}};
  const document={documentElement:{scrollHeight:2000},querySelector:()=>header};
  vm.runInNewContext(script,{window,document});
  const scroll=y=>{window.scrollY=y;listeners.scroll();frames.splice(0).forEach(fn=>fn());return classes.has('header-away')};
  assert.equal(scroll(50),false);
  assert.equal(scroll(160),true);
  assert.equal(scroll(157),true,'small touch jitter does not reveal the header');
  assert.equal(scroll(145),false);
  assert.equal(scroll(300),true);
  listeners['header:focusin']();assert.equal(classes.has('header-away'),false);
  keyboardFocus=true;assert.equal(scroll(400),false);
  keyboardFocus=false;assert.equal(scroll(500),true);
  assert.equal(scroll(1400),true);
  assert.equal(scroll(1450),true,'bottom overscroll clamps to page bounds');
  assert.equal(scroll(1400),true,'return from bottom bounce does not reveal');
  assert.equal(scroll(1380),false);
  assert.equal(scroll(-20),false);
  assert.equal(scroll(300),true);
  listeners.pageshow();assert.equal(classes.has('header-away'),false);
});

test('Home paints cached orders and market status before network refresh',()=>{
  for(const name of ['HOME_CACHE_KEY','function writeHomeCache()','function hydrateHomeCache()'])assert.ok(html.includes(name),name);
  assert.match(html,/homeOrdersSettled=true;/);
  assert.match(html,/state\.kaspiOrderFeed=rows\.filter/);
  assert.match(html,/state\.wbOrderFeed=rows\.filter/);
  assert.match(html,/homeCacheWriteScheduled/);
  assert.match(html,/HOME_CACHE_FRESH_MS=10\*60\*1000/);
  assert.match(html,/verifiedAt:Number\(homeCacheVerifiedAt\|\|0\)/);
  assert.match(html,/Date\.now\(\)-verifiedAt>HOME_CACHE_FRESH_MS/);
  assert.match(html,/if\(allOrders\.status==='fulfilled'\)homeCacheVerifiedAt=Date\.now\(\)/);
  assert.match(html,/render\(\);writeHomeCache\(\)/);
  assert.match(html,/function paintCachedHomeHeader\(cached\)/);
  assert.ok(html.indexOf('paintCachedHomeHeader(cached)')<html.indexOf('Date.now()-verifiedAt>HOME_CACHE_FRESH_MS'));
  const start=html.indexOf('function startAppRuntime(){');
  const end=html.indexOf('// Wait for the server-sync module',start);
  const runtime=html.slice(start,end);
  assert.ok(runtime.indexOf('hydrateHomeCache()')<runtime.indexOf('openView(startupView,false)'));
  assert.ok(runtime.indexOf('openView(startupView,false)')<runtime.indexOf('bootstrapWarehouseFromServer()'));
  assert.match(html,/requestIdleCallback\(run,\{timeout:1500\}\)/);
});


test('Home UI preferences are resolved before auth can reveal the app',()=>{
  const vars=html.slice(html.indexOf('let marketplaceReportContext=null;'),html.indexOf('let warehouseRemoteReady=',html.indexOf('let marketplaceReportContext=null;')));
  assert.match(vars,/milioner_order_period_ui_v1/);
  assert.match(vars,/milioner_order_market_ui_v2/);
  assert.match(vars,/homeOrderPeriodUiPreference\.mode/);
  assert.match(vars,/homeOrderMarketUiPreference\.market/);
  const helperStart=html.indexOf('function startOwnerRuntimeAfterAuth()');
  const helperEnd=html.indexOf('\nasync function initOwnerAuth()',helperStart);
  const helper=html.slice(helperStart,helperEnd);
  assert.match(helper,/cloudStatus\('онлайн','ok'\)/);
  assert.ok(helper.indexOf("setOwnerAuthMode('ready')")<helper.indexOf('startAppRuntime()'));
  const auth=html.slice(html.indexOf('async function initOwnerAuth()'),html.indexOf('function rememberOwnerSession',html.indexOf('async function initOwnerAuth()')));
  assert.match(auth,/if\(check\.ok\)\{startOwnerRuntimeAfterAuth\(\);return\}/);
  assert.doesNotMatch(cloud,/\[0,250,800,1800,3500\]/);
  assert.doesNotMatch(cloud,/showMarketSyncTimes\(\);restoreOrderMarketUi/);
  assert.doesNotMatch(cloud,/render\(\);setTimeout\(restoreOrderMarketUi,0\)/);
});

test('runtime compatibility scripts finish before owner runtime starts',()=>{
  const ordered=[
    './cloud-sync-v3.js',
    './save-conflict-v1.js',
    './purchase-delete-v1.js',
    './purchase-plan-ignore-v1.js',
    './kaspi-status-compat-v1.js',
    './kaspi-ads-v2-original.js',
    './reservation-compat-v1.js',
    './kaspi-ads-v2.js',
    './ozon-fbo-v1.js',
    './business-dashboard-v1.js'
  ];
  let previous=-1;
  for(const src of ordered){const at=html.indexOf(src);assert.ok(at>previous,src+' must load in deterministic order');previous=at}
  const authAt=html.lastIndexOf('<script>initOwnerAuth();</script>');
  assert.ok(authAt>previous);
  assert.equal(html.split('<script>initOwnerAuth();</script>').length-1,1);
  assert.doesNotMatch(ads,/createElement\(['\"]script['\"]\)/);
});

test('Products first paint retries instead of leaving the static loading shell forever',()=>{
  const start=html.indexOf('function openView(view,remember=true)');
  const end=html.indexOf("document.querySelectorAll('nav button').forEach(b=>b.onclick",start);
  const openView=html.slice(start,end);
  assert.match(openView,/products first paint failed/);
  assert.match(openView,/invalidateProductRenderStats\(\);renderProducts\(true\)/);
  assert.match(openView,/Повторно подготавливаю товары/);
});

test('Ozon FBO module owns the compact Ozon header after it is available',()=>{
  assert.match(cloud,/typeof window\.ozonFboRefreshStatus!==['\"]function['\"]\)paint\(['\"]Ozon['\"]/);
});

test('Home avoids unauthenticated compatibility fetches and repairs Ozon once after auth',()=>{
  assert.doesNotMatch(compat,/loadSharedOrderCache/);
  assert.doesNotMatch(ads,/stock-alerts-rescue-v1\.js/);
  assert.doesNotMatch(report,/setTimeout\(\(\)=>window\.refreshAllMarketUnitProfit\(\),1500\)/);
  assert.doesNotMatch(report,/setTimeout\(\(\)=>window\.refreshAllMarketUnitProfit\(\),7000\)/);
  assert.doesNotMatch(report,/kaspiPayImports\)\)\{delete state\.kaspiPayImports;setTimeout/);
  const tail=ozon.slice(ozon.lastIndexOf('ensureReportTab();'));
  assert.doesNotMatch(tail,/\nload\(\)\.then/);
  const repairStart=repair.indexOf('function repairMarketplaceUi(){');
  const repairEnd=repair.indexOf('\nfunction installMarketplaceUiRepair',repairStart);
  const repairFn=repair.slice(repairStart,repairEnd);
  assert.match(repairFn,/if\(!document\.body\?\.classList\.contains\('auth-ready'\)\)return false/);
  assert.match(repairFn,/ozonCompactAuthRefreshStarted=true/);
  assert.match(repairFn,/refreshOzonCompactStatus\(\)\.catch/);
});

test('expensive finance, Ozon and maintenance work are deferred off first Home paint',()=>{
  const start=html.indexOf('function startAppRuntime(){');
  const end=html.indexOf('// Wait for the server-sync module',start);
  const runtime=html.slice(start,end);
  assert.doesNotMatch(runtime,/bootstrapFinance|startFinanceServerWatcher/);
  assert.match(runtime,/ozonFboRefreshStatus\?\.\(\)/);
  assert.match(runtime,/\),3200\);setTimeout\(\(\)=>Promise\.resolve\(loadStorageStatus/);
  assert.match(runtime,/loadStorageStatus\(\{silent:true\}\)\)\.catch\(\(\)=>\{\}\),6500/);
  assert.match(runtime,/setTimeout\(\(\)=>maybeAutoGoogleBackup\(\),10000\)/);
  assert.ok(runtime.indexOf('openView(startupView,false)')<runtime.indexOf('ozonFboRefreshStatus?.()'));
  assert.doesNotMatch(runtime,/hydrateWarehouseFromLocalCache\(\);hydrateHomeCache\(\)/);
});

test('static assets can revalidate while API responses stay no-store',()=>{
  assert.match(server,/frontendRevalidateHeaders = \{ 'Cache-Control': 'public, max-age=0, must-revalidate' \}/);
  assert.match(server,/app\.use\('\/api', noStore\)/);
  assert.doesNotMatch(server,/app\.use\(noStore\)/);
  const staticAt=server.indexOf("app.get(['/','/index.html',");
  const apiNoStoreAt=server.indexOf("app.use('/api', noStore)");
  assert.ok(staticAt>0&&apiNoStoreAt>staticAt);
});

test('bell is present immediately and does not pulse on first paint',()=>{
  assert.match(html,/id="stockAlertBell"/);
  assert.match(html,/stock-alerts-rescue-v1\.js\?v=20261112-auto-realization/);
  assert.match(bell,/let lastSignature=null/);
  assert.match(bell,/const hadPrevious=lastSignature!==null/);
  assert.match(bell,/if\(hadPrevious&&\(unread\.length\+packUnread\)\)/);
});

test('compact status renderer paints Ozon without rebuilding the header',()=>{
  assert.match(cloud,/document\.querySelector\('\.sync\.sync-compact\[data-compact-built="1"\]'\)/);
  assert.match(cloud,/window\.ozonFboPaintStatus/);
  assert.match(cloud,/window\.refreshCompactMarketStatus=refresh/);
  assert.match(cloud,/paint\('Ozon','dotOzonTop','ozonTopStatus'\)/);
});

test('warehouse snapshots preserve live marketplace status and UI paint errors do not downgrade connectivity',()=>{
  assert.match(cloud,/const previousSettings=state\?\.settings&&typeof state\.settings==='object'\?state\.settings:\{\}/);
  assert.match(cloud,/const liveMarketStatus=previousSettings\.serverMarketStatus/);
  assert.match(cloud,/if\(liveMarketStatus\)state\.settings\.serverMarketStatus=liveMarketStatus/);
  const start=cloud.indexOf('bootstrapWarehouseFromServer=async function(){');
  const end=cloud.indexOf('startWarehouseServerWatcher=function',start);
  const boot=cloud.slice(start,end);
  assert.match(boot,/cloudStatus\('сервер подключён','ok'\)/);
  assert.match(boot,/try\{render\(\)\}catch\(error\)\{console\.error\('warehouse bootstrap render failed'/);
  assert.ok(boot.indexOf("cloudStatus('сервер подключён','ok')")<boot.indexOf("try{render()}catch"));
  assert.match(html,/window\.refreshCompactMarketStatus\?\.\(\)/);
});

test('healthy warehouse hides redundant verification line but cached data still shows its time',()=>{
 const begin=cloud.indexOf('function setReadOnlyCache(');
 const end=cloud.indexOf('warehouseSnapshot=function',begin);
 const note={hidden:true,textContent:''};let readOnly=false,cache={verifiedAt:Date.parse('2026-12-23T22:30:00Z')};
 const ctx={showingReadOnlyCache:false,readFastCache:()=>cache,Date,
  document:{documentElement:{toggleAttribute(name,value){assert.equal(name,'data-warehouse-readonly-cache');readOnly=value}},getElementById(id){assert.equal(id,'warehouseSnapshotNote');return note}}};
 vm.runInNewContext(cloud.slice(begin,end),ctx);
 ctx.setReadOnlyCache(true);assert.equal(readOnly,true);assert.equal(note.hidden,false);assert.match(note.textContent,/Сохранённые данные.*24\.12.*03:30.*Алматы/);
 ctx.setReadOnlyCache(false);assert.equal(readOnly,false);assert.equal(note.hidden,true);assert.equal(note.textContent,'');
 ctx.setReadOnlyCache(true);cache={};ctx.setReadOnlyCache(true);assert.match(note.textContent,/время неизвестно/);
 ctx.setReadOnlyCache(false);assert.equal(note.hidden,true);
 assert.match(html,/id="warehouseSnapshotNote"[^>]*hidden/);
 assert.match(html,/cloud-sync-v3\.js\?v=20261224-ad-setup-snapshot/);
});

test('Home shares Bordeaux theme and compact controls without changing order actions or hiding statuses',()=>{
 const css=readFileSync(new URL('../../ads-bordeaux.css',import.meta.url),'utf8');
 const style=css.slice(css.indexOf('/* Home: same compact Bordeaux theme'));
 assert.match(css,/body:has\(#home\.active\),body:has\(#reports\.active\)[^{]*\{\s*--bg:#faf4f2/);
 assert.match(style,/body:has\(#home\.active\) nav button\[data-view="home"\]\.active\{background:var\(--ad-soft\)/);
 assert.match(style,/#home\.active \.order-period-btn\.active\{background:var\(--ad-gradient\)/);
 assert.match(style,/#home\.active #orderStoreSelection\{display:grid!important;grid-template-columns:repeat\(5,minmax\(0,1fr\)\)/);
 assert.match(style,/#home\.active #orderStoreSelection \.market-tab\.active\{background:var\(--ad-gradient\)/);
 assert.match(style,/#home\.active \.order-search\{[^}]*border:2px solid #14965c/);
 assert.match(style,/#home\.active \.home-order-metrics \.num\{[^}]*padding:0;[^}]*overflow-wrap:anywhere/);
 assert.match(style,/#home\.active \.home-order-metrics \.card:after\{display:none\}/);
 assert.doesNotMatch(style,/\.badge\.(?:ok|warn|bad)\s*\{/);
 const home=html.slice(html.indexOf('<section id="home"'),html.indexOf('<section id="products"'));
 assert.equal((home.match(/data-order-period=/g)||[]).length,5);
 assert.equal((home.match(/data-store-select=/g)||[]).length,5);
 for(const id of ['koQty','koAmount','koUnmatched','orderCountBadge','orderSearch','kaspiOrderList','orderPager'])assert.match(home,new RegExp('id="'+id+'"'));
 assert.match(home,/onclick="toggleUnmatchedOrderFilter\(\)"/);
 assert.match(home,/oninput="setOrderSearch\(this.value\)"/);
});
