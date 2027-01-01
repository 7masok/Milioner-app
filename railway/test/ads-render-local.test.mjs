import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFileSync} from 'node:fs';
const html=readFileSync(new URL('../../index.html',import.meta.url),'utf8');
test('WB group toggles locally and remembers per market without rebuilding forms',()=>{
 const start=html.indexOf('function toggleWbAdGroup(');
 const ctx={adsMarket:'WB2',wbAdOpenGroups:new Set(['WB:g']),rememberWbAdOpenGroups(){calls++},adsSyncToggleAll(){updates++}};
 let calls=0,updates=0;
 vm.runInNewContext(html.slice(start,html.indexOf('\n}',start)+2),ctx);
 const body={hidden:true},arrow={},button={closest:()=>({querySelector:()=>body}),setAttribute(k,v){this[k]=v},querySelector:()=>arrow};
 for(const open of [true,false]){
  ctx.toggleWbAdGroup('g',button);
  assert.equal(body.hidden,!open);
  assert.equal(button['aria-expanded'],String(open));
  assert.equal(arrow.textContent,open?'⌃':'⌄');
  assert.equal(ctx.wbAdOpenGroups.has('WB2:g'),open);
  assert.ok(ctx.wbAdOpenGroups.has('WB:g'));
 }
 assert.equal(calls,2);assert.equal(updates,2);
});

test('campaign card shows price-range badge without changing WB status or safety labels',()=>{
 const context={adsIsoDateOffset:()=> '2026-12-23'};
 const a=html.indexOf('function adsPriceRangeBadge(');
 const b=html.indexOf('function adsFilter(',a);
 vm.runInNewContext(html.slice(a,b),context);
 const priceRule={enabled:true,reason:'Цена вне диапазона',running:false,note:'Цена вне диапазона'};
 const row={status:11,priceRule};
 assert.equal(context.adsPriceRangeBadge(row),'Пауза по диапазону');
 assert.equal(context.adsPriceRangeBadge({...row,status:4}),'Пауза по диапазону');
 assert.equal(context.adsPriceRangeBadge({...row,status:4,priceRule:{...priceRule,note:''}}),'Пауза по диапазону');
 assert.equal(context.adsPriceRangeBadge({...row,priceRule:{...priceRule,note:'Пауза'}}),'Пауза по диапазону');
 assert.equal(context.adsPriceRangeBadge({...row,status:9}),'Вне диапазона · ждём паузу');
 assert.match(context.adsPriceRangeBadge({...row,status:9,priceRule:{...priceRule,retryAt:Date.now()+60000}}),/^Вне диапазона · повтор паузы \d{2}:\d{2}$/);
 for(const rule of [{manualPaused:true},{stockPaused:true},{weekPaused:true},{autoPaused:true,autoPausedDay:'2026-12-23'}]){
  assert.equal(context.adsPriceRangeBadge({...row,rule}),'');
  assert.equal(context.adsPriceRangeBadge({...row,status:4,rule}),'');
 }
 assert.equal(context.adsPriceRangeBadge({...row,priceRule:{...priceRule,running:true}}),'');
 assert.equal(context.adsPriceRangeBadge({...row,priceRule:{...priceRule,reason:'Нет свежей цены WB'}}),'');
 assert.equal(context.adsPriceRangeBadge({...row,priceRule:{...priceRule,reason:''}}),'');
 assert.equal(context.adsPriceRangeBadge({status:11}),'');
 assert.equal(context.adsAutoStartLabel(row,'2026-12-23',false),'Реклама по цене');
 assert.equal(context.adsAutoStartLabel({...row,rule:{manualPaused:true}},'2026-12-23',false),'Автозапуск выключен вручную');
 assert.match(html,/const priceBadge=adsPriceRangeBadge\(row\)/);
 assert.match(html,/\[autoLabel,currentDetails,priceBadge\]\.filter/);
});

test('campaign title colors distinguish confirmed active, inactive and manual stop',()=>{
 const context={};
 vm.runInNewContext(html.slice(html.indexOf('function adsCampaignNameState('),html.indexOf('function adsProductLine(')),context);
 for(const row of [{status:9},{status:'9',rule:{manualPaused:true}},{status:9,priceRule:{reason:'Цена вне диапазона'}}])assert.equal(context.adsCampaignNameState(row),'active');
 for(const row of [{status:4},{status:11},{status:11,rule:{stockPaused:true}},{status:11,rule:{autoPaused:true}},{status:0}])assert.equal(context.adsCampaignNameState(row),'inactive');
 for(const row of [{status:4,rule:{manualPaused:true}},{status:11,rule:{manualPaused:true}},{status:7},{status:8}])assert.equal(context.adsCampaignNameState(row),'stopped');
 assert.match(html,/data-campaign-state="active"\]\{color:#087443\}/);
 assert.match(html,/data-campaign-state="inactive"\]\{color:#b42318\}/);
 assert.match(html,/data-campaign-state="stopped"\]\{color:#111\}/);
});

test('one all-campaigns control switches its label and preserves other markets',()=>{
 const state = {visible:false,hidden:false};
 const control={textContent:'',setAttribute(k,v){this[k]=v;}};
 const saved={};
 const document={
  querySelector:()=>control,
  querySelectorAll:()=>[
    ...(state.visible?[{closest:()=>null}]:[]),
    ...(state.hidden?[{closest:()=>({hidden:true})}]:[])
  ],
 };
 let draws=0;
 const ctx={document,adsMarket:'WB2',adsDashboardData:{groups:[{id:'g'}],campaigns:[{id:41},{id:42}]},wbAdOpenGroups:new Set(['WB:g']),adsExpandedCards:new Set(['WB:5']),rememberWbAdOpenGroups(){saved.groups=[...ctx.wbAdOpenGroups];},localStorage:{setItem(k,v){saved[k]=JSON.parse(v)}},drawAdsDashboard(){draws++;state.visible=ctx.wbAdOpenGroups.has('WB2:g');ctx.adsSyncToggleAll();}};
 vm.runInNewContext(html.slice(html.indexOf('function adsCardKey('),html.indexOf('function adsAdvice(')),ctx);
 ctx.adsSyncToggleAll();
 assert.equal(control.textContent,'Развернуть все');
 state.hidden=true;ctx.adsSyncToggleAll();
 assert.equal(control.textContent,'Развернуть все');
 ctx.adsToggleAll();
 assert.equal(control.textContent,'Свернуть все');
 assert.equal(control['aria-expanded'],'true');
 assert.deepEqual([...ctx.adsExpandedCards],['WB:5','WB2:41','WB2:42']);
 assert.deepEqual([...ctx.wbAdOpenGroups],['WB:g','WB2:g']);
 ctx.adsToggleAll();
 assert.equal(control.textContent,'Развернуть все');
 assert.deepEqual([...ctx.adsExpandedCards],['WB:5']);
 assert.deepEqual([...ctx.wbAdOpenGroups],['WB:g']);
 assert.equal(draws,2);
 assert.match(html,/id="adsToggleAllButton"[^>]*onclick="adsToggleAll\(\)"/);
 assert.doesNotMatch(html,/onclick="adsToggleAll\((?:true|false)\)"/);
});

test('legacy compact summary styles no longer offset WB table headings and totals',()=>{
 const legacy=readFileSync(new URL('../../kaspi-ads-v2.js',import.meta.url),'utf8');
 assert.doesNotMatch(legacy,/#adsSummary\b/);
 assert.match(html,/#adsTableGrid>#adsSummary\{margin:0;padding:0\}/);
});

test('stock filter includes confirmed shortage and stock pauses, not unlinked campaigns',()=>{
 const from=html.indexOf('function adsStockFilterMatch('),to=html.indexOf('function adsAdvice(',from);
 const ctx=vm.createContext({});
 vm.runInContext(html.slice(from,to),ctx);
 const risk={key:'risk'},paused={key:'paused'};
 for(const status of ['low','empty'])assert.equal(ctx.adsMatchesFilter({inventory:{status}},risk,'risk'),true);
 for(const status of ['unknown','no_demand','ok','inbound'])assert.equal(ctx.adsMatchesFilter({inventory:{status}},risk,'risk'),false);
 assert.equal(ctx.adsMatchesFilter({inventory:{status:'ok'},rule:{stockPaused:true}},paused,'risk'),true);
 assert.equal(ctx.adsMatchesFilter({inventory:{status:'low'},rule:{manualPaused:true}},paused,'risk'),false);
 assert.equal(ctx.adsMatchesFilter({inventory:{status:'unknown'}},risk,'all'),true);
 assert.equal(ctx.adsMatchesFilter({inventory:{status:'unknown'}},{key:'review'},'review'),true);
 assert.match(html,/\['risk','Запас',counts\('risk'\)\]/);
 assert.doesNotMatch(html,/Запас \/ привязка/);
 assert.match(html,/if\(inv.status==='unknown'\)return \{key:'risk',title:'Проверьте привязку к складу'/);
});

test('single campaign toggles instantly, keeps other cards and coalesces storage after rapid taps',()=>{
 const jobs=new Map(),writes=[];
 const card=()=>{const btn={setAttribute(k,v){this[k]=v}},arrow={textContent:'⌄'},result={collapsed:true,btn,arrow,querySelector:s=>s==='.ad-card-head'?btn:arrow};result.classList={toggle(_key,v){result.collapsed=v}};return result;};
 const a=card(),b=card();let nextId=0;
 const ctx={adsMarket:'WB2',adsExpandedCards:new Set(['WB:9']),document:{getElementById:id=>id==='adsCard_41'?a:b,querySelector:()=>null},localStorage:{setItem:(k,v)=>writes.push([k,JSON.parse(v)])},setTimeout:cb=>{const id=++nextId;jobs.set(id,cb);return id;},clearTimeout:id=>jobs.delete(id)};
 vm.runInNewContext(html.slice(html.indexOf('function adsCardKey('),html.indexOf('function adsOpenSchedule(')),ctx);
 ctx.adsToggleCard(41);
 assert.equal(a.collapsed,false);assert.equal(a.btn['aria-expanded'],'true');assert.equal(a.arrow.textContent,'⌃');
 assert.equal(b.collapsed,true);assert.equal(writes.length,0,'localStorage must not block the tap');
 ctx.adsToggleCard(41);ctx.adsToggleCard(42);
 assert.equal(a.collapsed,true);assert.equal(b.collapsed,false);
 assert.equal(jobs.size,1);
 [...jobs.values()][0]();
 assert.deepEqual(writes,[['adsExpandedCards',['WB:9','WB2:42']]]);
 ctx.localStorage.setItem=()=>{throw Error('quota')};
 ctx.adsToggleCard(42);assert.equal(b.collapsed,true);assert.doesNotThrow(()=>ctx.adsFlushExpandedCards());
});

test('background WB snapshots do not replace tapped cards; identical data does not redraw',()=>{
 let now=1000000,seq=0,draws=0;const jobs=new Map();
 const ctx={adsMarket:'WB2',adsDashboardData:null,Date:{now:()=>now},document:{activeElement:null,getElementById:id=>({classList:{contains:cls=>id==='ads'&&cls==='active'}})},adsIsoDateOffset:()=> '2027-01-02',adsFreshnessHtml:()=>'',adsPriceRangeBadge:()=>'',drawAdsDashboard:()=>draws++,setTimeout:cb=>{const id=++seq;jobs.set(id,cb);return id},clearTimeout:id=>jobs.delete(id),console};
 vm.runInNewContext(html.slice(html.indexOf('function adsRecordWbInteraction('),html.indexOf('async function saveAdsLimit(')),ctx);
 const initial={updatedAt:now,campaigns:[{id:41,status:9}]};
 const changed={...initial,campaigns:[{id:41,status:11}]};
 const target={closest:()=>true};
 ctx.adsApplyWbSnapshot('WB2',initial);assert.equal(draws,1);
 ctx.adsApplyWbSnapshot('WB2',structuredClone(initial));assert.equal(draws,1);
 ctx.adsRecordWbInteraction({type:'pointerdown',pointerId:3,target});
 ctx.adsApplyWbSnapshot('WB2',changed);assert.equal(draws,1);
 const advance=ms=>{now+=ms;const fns=[...jobs.values()];jobs.clear();for(const cb of fns)cb()};
 advance(350);assert.equal(draws,1);
 ctx.adsRecordWbInteraction({type:'pointerup',pointerId:3,target});
 ctx.adsRecordWbInteraction({type:'click',target});
 advance(100);assert.equal(draws,1);advance(350);assert.equal(draws,2);assert.equal(ctx.adsDashboardData.campaigns[0].status,11);
 ctx.adsApplyWbSnapshot('WB2',changed);assert.equal(draws,2);
 ctx.adsApplyWbSnapshot('WB2',changed,true);assert.equal(draws,3,'explicit update always redraws');
 ctx.adsRecordWbInteraction({type:'pointerdown',pointerId:5,target});
 ctx.adsApplyWbSnapshot('WB2',initial);
 ctx.adsMarket='WB';advance(350);assert.equal(draws,3,'old market cannot repaint');
});

test('background WB refresh preserves active editing and repaints when a time-based label changes',()=>{
 let now=1000000,draws=0;
 const ctx={adsMarket:'WB2',adsDashboardData:null,Date:{now:()=>now},document:{activeElement:null,getElementById:id=>({classList:{contains:cls=>id==='ads'&&cls==='active'}})},adsIsoDateOffset:()=> '2027-01-02',adsFreshnessHtml:()=>'',adsPriceRangeBadge:()=>'',drawAdsDashboard:()=>draws++,clearTimeout(){},console};
 vm.runInNewContext(html.slice(html.indexOf('function adsRecordWbInteraction('),html.indexOf('async function saveAdsLimit(')),ctx);
 const snap={updatedAt:now,campaigns:[{id:41}]};
 ctx.adsApplyWbSnapshot('WB2',snap);assert.equal(draws,1);
 ctx.document.activeElement={closest:()=>true,tagName:'INPUT'};
 ctx.adsApplyWbSnapshot('WB2',{...snap,campaigns:[{id:42}]});assert.equal(draws,1);
 ctx.document.activeElement=null;now+=600001;
 ctx.adsApplyWbSnapshot('WB2',snap);assert.equal(draws,2,'age transition must repaint despite identical snapshot');
});
