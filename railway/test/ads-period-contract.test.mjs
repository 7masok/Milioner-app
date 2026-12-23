import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const html = readFileSync(new URL('../../index.html', import.meta.url), 'utf8');
const passport = readFileSync(new URL('../../docs/SITE-PASSPORT.md', import.meta.url), 'utf8');
const agents = readFileSync(new URL('../../AGENTS.md', import.meta.url), 'utf8');
const adsServer = readFileSync(new URL('../src/wb-ads.js', import.meta.url), 'utf8');

test('Advertising exposes the standard five period choices without changing other screens', () => {
  assert.match(html, /id="adsPeriod" class="period"/);
  assert.match(html, /data-ads-period="today"[^>]*>Сегодня<\/button>/);
  assert.match(html, /data-ads-period="yesterday"[^>]*>Вчера<\/button>/);
  assert.match(html, /data-ads-period="7"[^>]*>7 дней<\/button>/);
  assert.match(html, /data-ads-period="30"[^>]*>30 дней<\/button>/);
  assert.match(html, /data-ads-period="custom"[^>]*>Свой период<\/button>/);
  assert.match(html, /id="adsDateFrom" type="date"/);
  assert.match(html, /id="adsDateTo" type="date"/);
});

test('Advertising period is persistent analysis state while the daily budget remains today-only', () => {
  assert.match(html, /localStorage\.getItem\('adsSelectedPeriod'\)/);
  assert.match(html, /function adsMetricsForRow\(row\)/);
  assert.match(html, /todaySpend=Number\(row\.todaySpend\)\|\|0/);
  assert.match(html, /data\.day===day\?wbAdsMoneyText\(todaySpend\)/);
});

test('Server fills a 30-day cache in the existing advertising snapshot', () => {
  assert.match(adsServer, /historyFrom = localDate\(Date\.now\(\) - 29 \* 86400000\)/);
  assert.match(adsServer, /beginDate=' \+ historyFrom \+ '&endDate=' \+ historyTo/);
  assert.match(adsServer, /periodMetrics: hasFreshStats/);
});

test('Passport defines the standard but explicitly forbids opportunistic mass alignment', () => {
  assert.match(passport, /«Сегодня», «Вчера», «7 дней», «30 дней», «Свой период»/);
  assert.match(passport, /текущая задача распространяет его только на «Рекламу»/);
  assert.match(passport, /Массовое выравнивание остальных экранов требует отдельного согласования/);
  assert.match(agents, /Единый UI-стандарт — цель для новых и затрагиваемых элементов, а не разрешение/);
});

test('Kaspi has its own advertising tab and selects only the marketing connection endpoint', async () => {
  const markup = html.slice(html.indexOf('<section id="ads"'), html.indexOf('<section id="settings"'));
  assert.match(markup, /data-ads-market="Kaspi"[^>]*>Kaspi<\/button>/);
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
  const start = html.indexOf('async function renderAds(){');
  const end = html.indexOf('async function saveAdsLimit(', start);
  vm.runInContext(html.slice(start, end), ctx);
  await ctx.renderAds();
  assert.deepEqual(requests, ['/api/kaspi-marketing/state']);
  assert.equal(ctx.result.shop, 'LUXAR');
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

test('WB campaign rows keep key metrics and search-query access visible with details collapsed', () => {
  const context = vm.createContext({
    adsDashboardData: { day:'2026-11-20', campaigns:[
      {id:41,name:'Длинное название кампании',status:9,rule:{dailyLimit:2000},metric:{complete:true,spend:250,revenue:1000,orders:3,clicks:15}},
      {id:42,name:'Неполный период',status:11,priceRule:{enabled:true,reason:'Цена вне диапазона',note:'Цена вне диапазона',running:false},metric:{complete:false,spend:90,revenue:300,orders:1,clicks:2}},
      {id:43,name:'Готовая кампания',status:4,priceRule:{enabled:true,reason:'Цена вне диапазона',note:'',running:false},metric:{complete:false}},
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
  for(const label of ['Расход','Клики','Заказы','ДРР']) assert.ok(head.includes('<small>'+label+'</small>'));
  assert.match(head,/aria-label="Запросы · корзины"[^>]*openWbQueryHistory\(41\)/);
  assert.doesNotMatch(head,/Расписание|changeAdsCampaignState/);
  assert.match(details,/Расписание/);
  assert.match(details,/changeAdsCampaignState\(41,'pause'/);
  assert.match(details,/<details><summary>Сравнение кампаний<\/summary>/);
  assert.match(nodes.get('adsList').innerHTML,/<small>Расход<\/small><b>—<\/b>/);
  const freeHead=nodes.get('adsList').innerHTML.split('<div id="adsDetails_42" class="ad-card-body">')[0];
  assert.match(freeHead,/На паузе<\/small><small class="wb-ad-price-status">Пауза по диапазону<\/small>/);
  assert.match(nodes.get('adsList').innerHTML,/Готова к запуску<\/small><small class="wb-ad-price-status">Пауза по диапазону<\/small>/);
  assert.doesNotMatch(nodes.get('adsList').innerHTML,/Цена вне диапазона/);
  assert.equal((nodes.get('adsList').innerHTML.match(/Пауза по диапазону/g)||[]).length,2);
  assert.doesNotMatch(head,/wb-ad-price-status/);

  const button={setAttribute(key,value){this[key]=value;}, 'aria-expanded':'false'}, caret={textContent:'⌄'};
  let collapsed=true;
  nodes.set('adsCard_41',{classList:{toggle(_class, value){collapsed=value;}},querySelector:s=>s==='.ad-card-head'?button:caret});
  context.adsToggleCard(41);
  assert.equal(collapsed,false);
  assert.equal(button['aria-expanded'],'true');
  assert.equal(caret.textContent,'⌃');
});
