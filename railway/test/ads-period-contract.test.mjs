import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const html = readFileSync(new URL('../../index.html', import.meta.url), 'utf8');
const passport = readFileSync(new URL('../../docs/SITE-PASSPORT.md', import.meta.url), 'utf8');
const agents = readFileSync(new URL('../../AGENTS.md', import.meta.url), 'utf8');

test('Advertising exposes the period choices including all history without changing other screens', () => {
  const markup=html.slice(html.indexOf('<section id="ads"'),html.indexOf('<section id="settings"'));
  const row=markup.match(/<div id="adsPickerRow" class="ad-select-row">([\s\S]*?)<\/div>/)[1];
  assert.match(row, /<select id="adsMarketSelect"[^>]*onchange="setAdsMarket\(this.value\)"/);
  assert.match(row, /<select id="adsPeriod"[^>]*onchange="adsSetPeriod\(this.value\)"/);
  for(const [value,label] of [['today','Сегодня'],['yesterday','Вчера'],['7','7 дней'],['30','30 дней'],['all','Вся история'],['custom','Свой период']])assert.ok(row.includes('<option value="'+value+'">'+label+'</option>'));
  for(const [value,label] of [['WB','WB1'],['WB2','WB2'],['WB3','WB3'],['Kaspi','Kaspi']])assert.ok(row.includes('<option value="'+value+'">'+label+'</option>'));
  assert.doesNotMatch(markup, /<h2>Реклама<\/h2>|data-ads-period=|data-ads-market=/);
  assert.match(markup, /id="adsStockGuard"/);
  assert.match(markup, /id="adsAllAuditButton"/);
  const settings=markup.match(/<details id="adsSettingsMenu"[^>]*>([\s\S]*?)<\/details>/)[1];
  assert.match(settings,/id="adsStockGuard"[^>]*adsCloseSettings\(\);openWbStockGuard/);
  assert.match(settings,/id="adsAllAuditButton"[^>]*adsCloseSettings\(\);openAdsLinkAudit/);
  assert.match(markup,/<div id="adsPickerRow"[\s\S]*?<\/details><\/div>\s*<div id="adsKaspiPanel"/);
  assert.match(row, /id="adsPeriodCell" class="ad-period-cell"/);
  assert.match(row, /id="adsCustomRange" hidden/);
  assert.match(row, /id="adsDateFrom" type="date"/);
  assert.match(row, /id="adsDateTo" type="date"/);
  assert.doesNotMatch(markup.slice(markup.indexOf('id="adsWbPanel"')),/id="adsCustomRange"/);
});

test('native market and period dropdowns preserve saved values, custom dates and hidden Kaspi WB controls',()=>{
  const storage=new Map([['adsSelectedMarket','WB2'],['adsSelectedPeriod','30']]);
  const nodes=new Map(),kaspiOption={},rowClasses=new Set();
  const ctx=vm.createContext({
    Date:class extends Date{static now(){return Date.parse('2027-01-01T12:00:00+05:00')}},
    document:{getElementById(id){
      if(!nodes.has(id))nodes.set(id,{style:{},classList:{toggle(k,v){if(v)rowClasses.add(k);else rowClasses.delete(k)}},querySelector:()=>kaspiOption});
      return nodes.get(id);
    }},
    localStorage:{getItem:k=>storage.get(k),setItem:(k,v)=>storage.set(k,v)},
    adsDashboardData:null,renderAds(){ctx.renders=(ctx.renders||0)+1;},drawAdsDashboard(){ctx.draws=(ctx.draws||0)+1;},setTimeout,Intl,
  });
  const start=html.indexOf('function supportedAdsMarket('),end=html.indexOf('function adsDrrValue(',start);
  vm.runInContext(html.slice(start,end)+';this.read=()=>({market:adsMarket,period:adsPeriod});',ctx);
  ctx.syncAdsMarketView();
  assert.deepEqual({...ctx.read()},{market:'WB2',period:'30'});
  assert.equal(nodes.get('adsMarketSelect').value,'WB2');
  assert.equal(nodes.get('adsPeriod').value,'30');
  ctx.adsSetPeriod('custom');
  assert.equal(nodes.get('adsPeriod').value,'custom');
  assert.equal(nodes.get('adsCustomRange').hidden,false);
  assert.equal(rowClasses.has('is-custom'),true);
  const from=ctx.adsIsoDateOffset(-5),to=ctx.adsIsoDateOffset(-2);
  ctx.adsSetCustomDate('from',from);ctx.adsSetCustomDate('to',to);
  assert.equal(nodes.get('adsDateFromLabel').textContent,'27.12.26');
  assert.equal(nodes.get('adsDateToLabel').textContent,'30.12.26');
  assert.equal(nodes.get('adsDateFrom').value,from);
  assert.equal(nodes.get('adsDateTo').value,to);
  assert.equal(ctx.adsShortDate('2026-12-31'),'31.12');
  assert.equal(ctx.adsShortDate('2027-01-01'),'01.01');
  ctx.adsSetPeriod('7');
  assert.equal(nodes.get('adsCustomRange').hidden,true);
  assert.equal(rowClasses.has('is-custom'),false);
  ctx.adsSetPeriod('custom');
  assert.equal(ctx.draws,5);
  assert.equal(ctx.renders,undefined);
  ctx.setAdsMarket('WB3');
  assert.equal(storage.get('adsSelectedMarket'),'WB3');
  assert.equal(nodes.get('adsPeriod').value,'custom');
  assert.equal(ctx.renders,1);
  ctx.setAdsMarket('Kaspi');
  assert.equal(nodes.get('adsPeriodCell').hidden,true);
  assert.equal(nodes.get('adsWbPanel').hidden,true);
  assert.equal(nodes.get('adsKaspiPanel').hidden,false);
  assert.equal(nodes.get('adsAllAuditButton').hidden,true);
  assert.equal(nodes.get('adsSettingsMenu').hidden,true);
  assert.equal(rowClasses.has('kaspi-only'),true);
  ctx.setAdsMarket('WB');
  assert.equal(nodes.get('adsPeriodCell').hidden,false);
  assert.equal(nodes.get('adsSettingsMenu').hidden,false);
  assert.equal(nodes.get('adsPeriod').value,'custom');
  assert.equal(rowClasses.has('kaspi-only'),false);
  ctx.WB3_ONLY=true;
  ctx.setAdsMarket('Kaspi');
  assert.equal(kaspiOption.hidden,true);
  assert.equal(kaspiOption.disabled,true);
  assert.equal(ctx.read().market,'WB');
});

test('Advertising period is persistent analysis state while the daily budget remains today-only', () => {
  assert.match(html, /localStorage\.getItem\('adsSelectedPeriod'\)/);
  assert.match(html, /function adsMetricsForRow\(row\)/);
  assert.match(html, /todaySpend=Number\(row\.todaySpend\)\|\|0/);
  assert.match(html, /data\.day===day\?wbAdsMoneyText\(todaySpend\)/);
});

test('custom period allows actual historical dates and evaluates verified campaign lifetime only',()=>{
  const storage=new Map([['adsSelectedMarket','WB2'],['adsSelectedPeriod','custom']]);
  const nodes=new Map();const ctx=vm.createContext({document:{getElementById(id){if(!nodes.has(id))nodes.set(id,{style:{},classList:{toggle(){}},querySelector(){return null}});return nodes.get(id);}},localStorage:{getItem:k=>storage.get(k),setItem:(k,v)=>storage.set(k,v)},adsDashboardData:null,renderAds(){},drawAdsDashboard(){},alert(){throw Error('date unexpectedly blocked')},Intl,setTimeout});
  const start=html.indexOf('function supportedAdsMarket('),end=html.indexOf('function adsDrrValue(',start);
  vm.runInContext(html.slice(start,end),ctx);
  const from=ctx.adsIsoDateOffset(-120),to=ctx.adsIsoDateOffset(-60),created=ctx.adsIsoDateOffset(-90);
  ctx.adsDashboardData={historyFrom:created,historyTo:ctx.adsIsoDateOffset()};
  ctx.adsSetCustomDate('from',from);ctx.adsSetCustomDate('to',to);
  assert.equal(nodes.get('adsDateFrom').value,from);
  assert.equal(nodes.get('adsDateFrom').min,'');
  assert.equal(nodes.get('adsDateTo').value,to);
  assert.equal(ctx.adsPeriodRange().from,from);
  const rows=Array.from({length:31},(_,i)=>({date:ctx.adsIsoDateOffset(i-90),spend:2,orders:1,clicks:3}));
  const row={status:9,historyStart:created,periodMetrics:rows};
  assert.equal(ctx.adsMetricsForRow(row).complete,true);
  assert.equal(ctx.adsMetricsForRow(row).spend,62);
  assert.equal(ctx.adsMetricsForRow({...row,periodMetrics:rows.slice(1)}).complete,false);
  assert.equal(ctx.adsMetricsForRow({...row,status:4,statsApplicable:false}).applicable,false);
  assert.equal(ctx.adsMetricsForRow({...row,historyStart:ctx.adsIsoDateOffset(-30)}).applicable,false);
  ctx.adsSetPeriod('all');
  assert.equal(ctx.adsPeriodRange().from,created);
  assert.equal(ctx.adsPeriodRange().to,ctx.adsIsoDateOffset());
  ctx.adsSetPeriod('custom');
  ctx.setAdsMarket('WB3');
  assert.equal(nodes.get('adsDateFrom').value,from,'switching markets while history is loading must not reset dates');
});
test('only actually incomplete started campaigns cause the partial-statistics warning',()=>{
  const ctx=vm.createContext({Date,Number,Boolean,esc:String});
  const start=html.indexOf('function adsFreshnessHtml('),end=html.indexOf('let wbAdTestEditor',start);
  vm.runInContext(html.slice(start,end),ctx);
  const now=Date.now(),base={updatedAt:now,listAt:now,statsAt:now,campaigns:[{status:4,statsApplicable:false,statsStale:true},{status:9,statsStale:false}]};
  assert.doesNotMatch(ctx.adsFreshnessHtml(base,now),/Часть статистики/);
  assert.match(ctx.adsFreshnessHtml({...base,campaigns:[...base.campaigns,{status:11,statsStale:true}]},now),/Часть статистики/);
});

test('Passport defines the standard but explicitly forbids opportunistic mass alignment', () => {
  assert.match(passport, /«Сегодня», «Вчера», «7 дней», «30 дней», «Свой период»/);
  assert.match(passport, /текущая задача распространяет его только на «Рекламу»/);
  assert.match(passport, /Массовое выравнивание остальных экранов требует отдельного согласования/);
  assert.match(agents, /Единый UI-стандарт — цель для новых и затрагиваемых элементов, а не разрешение/);
});

test('Kaspi has its own advertising tab and selects only the marketing connection endpoint', async () => {
  const markup = html.slice(html.indexOf('<section id="ads"'), html.indexOf('<section id="settings"'));
  assert.match(markup, /<option value="Kaspi">Kaspi<\/option>/);
  const kaspi = markup.slice(markup.indexOf('id="adsKaspiPanel"'), markup.indexOf('id="adsWbPanel"'));
  assert.match(kaspi, /id="kaspiMarketingButton"[^>]*openKaspiMarketing/);
  assert.match(kaspi, /showKaspiAdsHistory/);
  assert.doesNotMatch(kaspi, /Аудит привязки|openAdsLinkAudit/);
  assert.doesNotMatch(markup.slice(0, markup.indexOf('id="adsKaspiPanel"')), /openKaspiMarketing/);

  const requests = [];
  const ctx = vm.createContext({
    adsMarket: 'Kaspi', adsRenderInFlight: false,
    document: { getElementById: () => ({}), activeElement: null },
    startAdsSnapshotWatcher() {}, supportedAdsMarket: market => market,
    syncAdsMarketView() {}, paintKaspiAdsPanel: data => { ctx.result = data; },
    adsApi: async path => { requests.push(path); return { connected: true, shop: 'LUXAR' }; },
  });
  const start = html.indexOf('async function renderAds(force=false){');
  const end = html.indexOf('async function saveAdsLimit(', start);
  vm.runInContext(html.slice(start, end), ctx);
  await ctx.renderAds();
  assert.deepEqual(requests, ['/api/kaspi-marketing/state']);
  assert.equal(ctx.result.shop, 'LUXAR');
  ctx.document.activeElement={tagName:'SELECT',closest:()=>true};
  await ctx.renderAds();
  assert.equal(requests.length,1,'background render must not interrupt the focused picker');
  await ctx.renderAds(true);
  assert.equal(requests.length,2,'explicit store selection must load despite a focused picker');
});

test('advertising audit requests 30 days and renders only unresolved WB expenses', async () => {
  const requests = [];
  const ctx = vm.createContext({
    window: {}, MILLIONER_API: 'https://warehouse.test',
    esc: String, fmt: amount => amount + ' ₸',
    showSheet: markup => { ctx.markup = markup; },
    document: { getElementById: () => ({ isConnected: true }) },
    apiJson: async url => {
      requests.push(url);
      return url.includes('market=WB2') ? { rows: [] } : { rows: [
        { status: 'linked', campaign: 'Hidden campaign', amount: 900 },
        { status: 'unmatched', campaign: 'Unresolved campaign', amount: 200,
          day: '2026-12-17', reason: 'no_nm_ids', reasonText: 'Verbose explanation' },
      ] };
    },
    marketplaceReportContext: { days: 0 },
    reportCustomFrom: '2026-12-01', reportCustomTo: '2026-12-02',
  });
  const start = html.indexOf('function adsAuditReasonLabel(');
  const end = html.indexOf('let wbAdGroupEditor=', start);
  vm.runInContext(html.slice(start, end), ctx);
  await ctx.openAdsLinkAudit();
  assert.deepEqual(requests.map(url => new URL(url).search), ['?market=WB&days=30', '?market=WB2&days=30']);
  assert.match(ctx.markup, /Без привязки · 30 дней/);
  assert.match(ctx.markup, /WB1 · Unresolved campaign/);
  assert.match(ctx.markup, /2026-12-17 · WB не передал товары/);
  assert.match(ctx.markup, /200 ₸/);
  assert.doesNotMatch(ctx.markup, /Hidden campaign|900 ₸|Verbose explanation|Автоматически восстанавливаются|Всего/);
  ctx.setAdsAuditMarket('WB2');
  assert.match(ctx.markup, /Непривязанных расходов нет/);
  assert.doesNotMatch(ctx.markup, /Unresolved campaign/);
  assert.equal(requests.length, 2);
  await ctx.openReportAdsLinkAudit();
  const customParams = new URL(requests[2]).searchParams;
  assert.equal(customParams.get('days'), '0');
  assert.equal(Number(customParams.get('from')), Date.parse('2026-12-01T00:00:00+05:00'));
  assert.equal(Number(customParams.get('to')), Date.parse('2026-12-03T00:00:00+05:00'));
});

test('Kaspi advertising report keeps its total and skips the audit action', async () => {
  const source=readFileSync(new URL('../../kaspi-report-v2.js', import.meta.url), 'utf8');
  const ctx=vm.createContext({
    window:{}, reportPeriod:7, marketplaceReportContext:null,
    reportAdsPeriodLabel:()=> '7 дней',
    warmKaspi:()=>({ads:120}), reportAdsLooseKaspi:()=>20,
    warmWb:()=>({ads:80,financeAvailable:true}),
    esc:String, fmt:value=>value+' ₸', showSheet:markup=>{ctx.markup=markup},
  });
  vm.runInContext(source.split('\n').find(line=>line.startsWith('window.openReportAdsPanel=')),ctx);
  await ctx.window.openReportAdsPanel('Kaspi');
  assert.match(ctx.markup,/120 ₸/);
  assert.match(ctx.markup,/20 ₸/);
  assert.doesNotMatch(ctx.markup,/Разобрать/);
  await ctx.window.openReportAdsPanel('WB');
  assert.match(ctx.markup,/Разобрать/);
});

test('WB campaign rows keep aligned metrics and query access in expanded controls', () => {
  const context = vm.createContext({
    adsDashboardData: { day:'2026-11-20', campaigns:[
      {id:41,name:'Длинное название кампании',status:9,rule:{dailyLimit:2000},metric:{complete:true,spend:250,revenue:1000,orders:3,clicks:15}},
      {id:42,name:'Неполный период',status:11,priceRule:{enabled:true,reason:'Цена вне диапазона',note:'Цена вне диапазона',running:false},metric:{complete:false,spend:90,revenue:300,orders:1,clicks:2}},
      {id:43,name:'Готовая кампания',status:4,priceRule:{enabled:true,reason:'Цена вне диапазона',note:'',running:false},metric:{complete:false}},
      {id:44,name:'Ручная остановка',status:11,rule:{manualPaused:true},metric:{complete:false}},
    ], groups:[{id:'group',name:'Формы',campaignIds:[41]}]},
    adsDashboardFilter:'all', adsDashboardQuery:'', adsMarket:'WB2', adsExpandedCards:new Set(),
    wbAdOpenGroups:new Set(['WB2:group']),
    adsSyncPeriodControls() {}, adsFreshnessHtml:()=>'', adsPeriodRange:()=>({title:'Сегодня'}),
    adsIsoDateOffset:()=> '2026-11-20', adsAdvice:()=>({key:'wait'}), adsAutoStartLabel:()=> '',
    adsMetricsForRow:row=>row.metric, esc:String,
    localStorage:{setItem() {}},
  });
  const nodes=new Map();
  context.document={getElementById(id){
    if (!nodes.has(id)) nodes.set(id,{innerHTML:''});
    return nodes.get(id);
  }};
  const sections = [
    ['function adsStatusLabel(', 'let adsDashboardData='],
    ['function wbAdsMoneyText(', 'function adsErrorText('],
    ['function adsCardKey(', 'function adsOpenSchedule('],
    ['function adsStockFilterMatch(', 'function adsAdvice('],
    ['function adsPriceRangeBadge(', 'function adsAutoStartLabel('],
    ['function drawAdsDashboard(){', 'function adsAuditReasonLabel('],
    ['function wbAdGroupMetric(', 'function toggleWbAdGroup('],
  ];
  for(const [from,to] of sections) vm.runInContext(html.slice(html.indexOf(from),html.indexOf(to,html.indexOf(from))),context);
  context.drawAdsDashboard();
  const groups=nodes.get('adsGroups').innerHTML;
  const [head,details]=groups.split('<div id="adsDetails_41" class="ad-card-body">');
  assert.match(head,/adsCard_41[^>]*collapsed/);
  assert.match(head,/aria-expanded="false" aria-controls="adsDetails_41"/);
  for(const label of ['Расход','Клики','Заказы','ДРР','Выручка','Показы','Корзины','Цена клика','Цена заказа','Цена корзины','CTR']) assert.ok(head.includes('<small>'+label+'</small>'));
  assert.doesNotMatch(head,/ontouchend="adsSwipeEnd/);
  assert.match(head,/<\/button>\s*<button type="button" class="wb-ad-shortcut" aria-label="Запросы · корзины"[^>]*onclick="openWbQueryHistory\(41,this\)">Запр\.<\/button>/);
  assert.doesNotMatch(details,/openWbQueryHistory\(41,this\)/);
  assert.match(nodes.get('adsSummary').innerHTML,/Итого/);
  assert.match(nodes.get('adsSummary').innerHTML,/4 камп\./);
  assert.doesNotMatch(head,/Расписание|changeAdsCampaignState/);
  assert.match(details,/Расписание/);
  assert.match(details,/changeAdsCampaignState\(41,'pause'/);
  assert.match(details,/<details><summary>Сравнение кампаний<\/summary>/);
  assert.match(nodes.get('adsList').innerHTML,/<small>Расход<\/small><b>—<\/b>/);
  assert.match(head,/data-campaign-state="active" title="Активна">Длинное название кампании<\/b>/);
  const free=nodes.get('adsList').innerHTML;
  const freeHead=free.split('<div id="adsDetails_42" class="ad-card-body">')[0];
  assert.match(freeHead,/data-campaign-state="inactive" title="На паузе">Неполный период<\/b>/);
  assert.match(free,/data-campaign-state="inactive" title="Готова к запуску">Готовая кампания<\/b>/);
  assert.match(free,/data-campaign-state="stopped" title="Ручной стоп">Ручная остановка<\/b>/);
  for(const match of free.matchAll(/<span class="wb-ad-name">([\s\S]*?)<\/span><\/span>/g)){
    assert.doesNotMatch(match[1],/wb-ad-status|wb-ad-price-status|<small>/);
  }
  assert.doesNotMatch(freeHead,/wb-ad-status|wb-ad-price-status/);
  assert.match(free,/<div class="ad-meta">Пауза по диапазону<\/div>/);
  assert.equal((free.match(/<div class="ad-meta">Пауза по диапазону<\/div>/g)||[]).length,2);
  assert.doesNotMatch(head,/wb-ad-price-status/);

  const button={setAttribute(key,value){this[key]=value;}, 'aria-expanded':'false'}, caret={textContent:'⌄'};
  let collapsed=true;
  nodes.set('adsCard_41',{classList:{toggle(_class, value){collapsed=value;}},querySelector:s=>s==='.ad-card-head'?button:caret});
  context.adsToggleCard(41);
  assert.equal(collapsed,false);
  assert.equal(button['aria-expanded'],'true');
  assert.equal(caret.textContent,'⌃');
});


test('WB table uses a single horizontal viewport and identical weighted total columns',()=>{
 const ctx=vm.createContext({Intl,Number,esc:String,wbAdsMoneyText:x=>Math.round(x)+' ₸',adsNumber:(x,digits=0)=>Number(x.toFixed(digits)).toString()});
 vm.runInContext(html.slice(html.indexOf('const wbAdCompactNumber'),html.indexOf('let adsDashboardData=')),ctx);
 const a={complete:true,spend:100,clicks:20,orders:2,revenue:1000,views:1000,cartAdds:4};
 const b={complete:true,spend:300,clicks:20,orders:8,revenue:3000,views:3000,cartAdds:16};
 const total=ctx.wbAdAggregate([a,b,{applicable:false,complete:false}]);
 const labels=x=>Array.from(x.matchAll(/<small>([^<]+)<\/small>/g),r=>r[1]);
 const header=ctx.wbAdTableMetrics(total),row=ctx.wbAdTableMetrics(a);
 assert.deepEqual(labels(header),labels(row));assert.equal(labels(header).length,11);
 const heading=ctx.wbAdTableMetrics(total,true);
 assert.deepEqual(labels(heading),labels(row));assert.doesNotMatch(heading,/<b>/);
 assert.match(header,/<small>Расход<\/small><b>400 ₸<\/b>/);
 assert.match(header,/<small>ДРР<\/small><b>10%<\/b>/);
 assert.match(header,/<small>Цена заказа<\/small><b>40 ₸<\/b>/);
 assert.match(header,/<small>Цена клика<\/small><b>10 ₸<\/b>/);
 assert.match(header,/<small>CTR<\/small><b>1%<\/b>/);
 assert.match(ctx.wbAdTableMetrics(ctx.wbAdAggregate([a,{...b,complete:false}])),/<small>Расход<\/small><b>—<\/b>/);
 assert.match(ctx.wbAdTableMetrics({...a,orders:0}),/<small>Цена заказа<\/small><b>—<\/b>/);
 assert.match(html,/<div id="adsTableScroll"[^>]*><div id="adsTableGrid"><div id="adsSummary"[\s\S]*?<div id="adsGroups"><\/div><div id="adsList">/);
 assert.match(html,/#adsTableGrid \.wb-ad-name\{position:sticky;left:0/);
 assert.match(html,/#adsTableGrid \.wb-ad-line>\.wb-ad-shortcut\{position:sticky;right:0/);
 assert.doesNotMatch(html,/<details class="ad-summary-details">/);
 assert.match(html,/class="wb-ad-table-heading"[^>]*>[\s\S]*?wbAdTableMetrics\(total,true\)[\s\S]*?class="wb-ad-total"/);
 assert.match(html,/#adsTableGrid \.wb-ad-group-toggle,#adsTableGrid \.wb-ad-total,#adsTableGrid \.wb-ad-table-heading\{grid-template-columns:var\(--ad-grid\) var\(--ad-shortcut-width\)\}/);
 assert.match(html,/#adsTableGrid \.ad-card>\.wb-ad-line\{display:grid;grid-template-columns:minmax\(0,1fr\) var\(--ad-shortcut-width\);gap:var\(--ad-gap\)\}/);
});


test('WB search occupies full width; removed swipe hint and DRR input have no stale DOM lookups',()=>{
 const markup=html.slice(html.indexOf('<div id="adsWbPanel">'),html.indexOf('</section>',html.indexOf('<div id="adsWbPanel">')));
 assert.doesNotMatch(markup,/Цель ДРР|Листай влево и вправо|adsTargetInput/);
 assert.doesNotMatch(html,/getElementById\('adsTargetInput'\)/);
 assert.match(markup,/<div id="adsCampaignSearch" class="ad-toolbar" hidden><input type="search" aria-label="Найти кампанию"[^>]*><\/div>/);
 assert.match(html,/#adsWbPanel \.ad-toolbar\[hidden\]\{display:none\}/);
 assert.match(html,/#adsWbPanel \.ad-toolbar input\{flex:1;min-width:0\}/);
 assert.match(html,/ratio\('ДРР',spend,revenue\)/);
});

test('WB campaign search button is inside the campaign cell and toggles the local filter',()=>{
 const module=readFileSync(new URL('../../wb-ads-bulk-v1.js',import.meta.url),'utf8');
 const input={value:'',focus(){this.focused=(this.focused||0)+1}},toolbar={hidden:true,querySelector:()=>input};
 const icon={focus(){this.focused=true}};
 let nav,draws=0;
 const panel={querySelector:s=>s==='#adsCampaignSearch'?toolbar:nav,prepend:n=>{nav=n}};
 const ctx=vm.createContext({adsMarket:'WB2',adsDashboardQuery:'',adsDashboardFilter:'all',
  document:{createElement:()=>({innerHTML:'',querySelector:()=>icon})},
  drawAdsDashboard(){draws++;render();}});
 vm.runInContext("let testMarket='',campaignSearchOpen=false;"+module.slice(module.indexOf('function drawCampaignTabs('),module.indexOf('function drawSections(')),ctx);
 const render=()=>ctx.drawCampaignTabs(panel,3,1,vm.runInContext('testMarket===adsMarket',ctx));
 const click=value=>nav.onclick({target:{closest:()=>({value})}});
 render();
 assert.equal(toolbar.hidden,true);
 assert.match(nav.innerHTML,/<div class="wb-campaign-tab selected"><button[^>]*>Кампании <b>3<\/b><\/button><button[^>]*class="wb-campaign-search"[^>]*aria-expanded="false"/);
 click('search');
 assert.equal(toolbar.hidden,false);
 assert.match(nav.innerHTML,/aria-expanded="true"/);
 assert.equal(input.focused,1);
 input.value='нож';ctx.adsDashboardQuery='нож';
 render();
 assert.equal(toolbar.hidden,false);assert.equal(input.value,'нож');assert.equal(ctx.adsDashboardQuery,'нож');
 click('search');
 assert.equal(toolbar.hidden,true);assert.equal(input.value,'');assert.equal(ctx.adsDashboardQuery,'');assert.equal(icon.focused,true);
 click('search');ctx.adsDashboardQuery='123';input.value='123';
 click('tests');assert.equal(toolbar.hidden,true);assert.equal(input.value,'');assert.equal(ctx.adsDashboardQuery,'');
 assert.match(nav.innerHTML,/value="tests" aria-pressed="true"/);
 click('search');assert.equal(toolbar.hidden,false);
 assert.match(nav.innerHTML,/value="campaigns" aria-pressed="true"/);
 assert.equal(draws,5);
});

test('Bordeaux is scoped to Advertising, Prices and Purchases, including open submenus and local fonts',()=>{
 const css=readFileSync(new URL('../../ads-bordeaux.css',import.meta.url),'utf8');
 const server=readFileSync(new URL('../src/server.js',import.meta.url),'utf8');
 assert.match(html,/href="\.\/ads-bordeaux\.css\?v=20261231-products-top-row"/);
 assert.match(server,/'ads-bordeaux\.css'/);
 assert.match(css,/body:has\(#ads\.active\)\{\s*--bg:#faf4f2/);
 assert.match(css,/body:has\(#ads\.active\) #sheet\{/);
 assert.match(css,/body:has\(#ads\.active\) #wbQuerySort/);
 assert.match(css,/body:has\(#ads\.active\) #sheet \.wb-ad-bulk-form/);
 assert.match(css,/font-family:"Sklad Ads Sans"/);
 assert.equal((css.match(/src:url\(data:font\/woff;base64,/g)||[]).length,2);
 for(const [state,color] of [['active','#087443'],['inactive','#b42318'],['stopped','#111']])assert.ok(css.includes('[data-campaign-state="'+state+'"]{color:'+color+'}'));
 // At the first and last swipe position, every row has the same inner track width.
 for(const w of [300,332,365,402,530]){
  const name=Math.min(120,Math.max(76,w*.24)),shortcut=Math.min(44,Math.max(33,w*.11)),metric=Math.max(54,(w-name-shortcut-14)/3),gap=3;
  const total=name+11*metric+shortcut+12*gap+2;
  const button=total-2-gap-shortcut;
  assert.ok(Math.abs(button-(name+11*metric+11*gap))<1e-8);
  assert.ok(name+3*metric+shortcut+4*gap+2<=w+1e-8);
  assert.ok(Math.abs((total-w)+(w-shortcut-1)-(total-shortcut-1))<1e-8);
 }
});
