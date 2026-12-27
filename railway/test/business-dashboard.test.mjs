import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const ui = readFileSync(new URL('../../business-dashboard-v1.js', import.meta.url), 'utf8');
const report = readFileSync(new URL('../../kaspi-report-v2.js', import.meta.url), 'utf8');
const html = readFileSync(new URL('../../index.html', import.meta.url), 'utf8');
const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
const passport = readFileSync(new URL('../../docs/SITE-PASSPORT.md', import.meta.url), 'utf8');

test('business dashboard keeps day and week and all agreed profit layers', () => {
  for (const word of ['Сегодня','Неделя','Месяц','Год','Заказы','Выкупы','Прибыль заказов','Прибыль выкупов']) assert.match(ui, new RegExp(word));
  assert.doesNotMatch(ui, /Чистая прибыль/);
  assert.match(ui, /BUSINESS_PERIODS=new Set\(\['day','week','month','year'\]\)/);
  assert.match(ui, /BUSINESS_METRICS=new Set\(\['orders','buyouts','orderProfit','buyoutProfit'\]\)/);
  assert.match(ui, /BUSINESS_SUPPORTED_MARKETS=new Set\(\['Kaspi','WB','WB2','Ozon'\]\)/);
  assert.match(ui, /allMarketUnitProfit30/);
  assert.match(ui, /loadBusinessMarketplaceSummary/);
});

test('business dashboard includes Ozon orders, delivered buyouts and finance totals', () => {
  assert.match(ui, /Kaspi \+ WB1 \+ WB2 \+ Ozon · по часам/);
  assert.match(ui, /state\?\.ozonOrderFeed/);
  assert.match(ui, /line\?\.deliveredDate/);
  assert.ok(ui.includes("String(line?.status||'').toLowerCase()!=='delivered'"));
  assert.match(ui, /businessSummaryPart\(summary,\['Ozon'\]\)/);
  assert.match(ui, /ozonFboRefreshStatus/);
  assert.match(report, /loadOzonSummary\(n,\{range:span\}\)/);
  assert.match(report, /Ozon:ozonStats/);
});

test('business day chart uses real overlapping bars and no separate yesterday cap', () => {
  assert.match(ui, /business-yesterday-bar/);
  assert.doesNotMatch(ui, /business-yesterday-cap/);
  assert.match(ui, /border-top:3px solid #9d9da3/);
  assert.match(ui, /yesterdayShorter=sameSide&&!equal&&Math\.abs\(yv\)<Math\.abs\(v\)/);
  assert.match(ui, /todayShorter=sameSide&&!equal&&Math\.abs\(v\)<Math\.abs\(yv\)/);
  assert.match(ui, /todayZ=todayShorter\|\|equal\?3:2,yesterdayZ=yesterdayShorter\?3:1/);
  assert.match(ui, /todayHeight=equal/);
  assert.match(ui, /currentName.*previousName/);
});

test('business x-axis labels are 03 through 24 without 00', () => {
  assert.match(ui, /\[3,6,9,12,15,18,21,24\]/);
  assert.match(ui, /h===24\?100:\(\(h-\.5\)\/24\*100\)/);
  assert.match(ui, /String\(h\)\.padStart\(2,'0'\)/);
});

test('business card shows yesterday on the right and compares only through the same time of day', () => {
  assert.match(ui, /business-value-grid/);
  assert.match(ui, /businessYesterdayValue/);
  assert.match(ui, /businessYesterdaySameTime/);
  assert.match(ui, /businessElapsedTodayMs/);
  assert.match(ui, /partialBounds=\{start:fullYesterday\.bounds\.start,end:cutoff/);
  assert.match(ui, /businessOrderGroups\(partialBounds\)/);
  assert.doesNotMatch(ui, /businessFinanceExpenses/);
  assert.match(ui, /netProfit=profit/);
  assert.match(ui, /yesterdayCompare=businessYesterdaySameTime\(yesterday\)/);
});

test('business profit no longer subtracts Finance-tab expenses', () => {
  assert.doesNotMatch(ui, /Расходы бизнеса из «Финансов»/);
  assert.doesNotMatch(ui, /двойной учёт/);
  assert.doesNotMatch(ui, /financeAnalyticsEntry\(tx\)/);
  assert.match(ui, /const netProfit=summary\?\.profit===null\|\|summary\?\.profit===undefined/);
  assert.match(ui, /model\.summary\.estimated\?'≈ по данным маркетплейсов':'по данным маркетплейсов'/);
});

test('WB today business summary falls back to live buyouts instead of false zeros', () => {
  assert.match(report, /ensureWbLiveOverview\('WB',n\)/);
  assert.match(report, /ensureWbLiveOverview\('WB2',n\)/);
  assert.match(report, /businessWbLiveStats/);
  assert.match(report, /liveRevenue>0\|\|liveQty>0/);
  assert.match(report, /allMarketUnitProfit30/);
  assert.match(report, /fees:null,ads,profit:null/);
  assert.doesNotMatch(report, /historyProfit\/historyQty/);
  assert.match(report, /estimated:true,live:true/);
  assert.match(html, /let zeroCandidate=null/);
  assert.match(html, /hasBuyouts=.*buyoutCount/);
  assert.match(html, /zeroCandidate\|\|data/);
});

test('money formatting removes negative zero and unknown WB fields render as dash', () => {
  assert.match(ui, /Math\.abs\(raw\)>=\.005\?raw:0/);
  assert.match(ui, /function businessMaybeMoney/);
  assert.match(ui, /function businessExpenseMoney/);
  assert.match(ui, /return '—'/);
});

test('business dashboard assets are cache-busted and served', () => {
  assert.match(html, /kaspi-report-v2\.js\?v=20261227-prepared-product-days/);
  assert.match(html, /business-dashboard-v1\.js\?v=20261227-prepared-product-days/);
  assert.match(html, /ozon-fbo-v1\.js\?v=20261224-cached-revision/);
  assert.match(server, /'business-dashboard-v1\.js'/);
});

test('business dashboard has no breakdown button or breakdown sheet', () => {
  assert.doesNotMatch(ui, /Расшифровка/);
  assert.doesNotMatch(ui, /openBusinessDashboardDetails/);
  assert.doesNotMatch(ui, /business-foot/);
});

test('legacy store note cleanup remains active', () => {
  assert.match(ui, /function businessRemoveLegacyStoreNote\(\)/);
  assert.match(ui, /MutationObserver/);
});


test('known marketplace values remain visible when another marketplace is unknown', () => {
  assert.match(report, /knownCount=\{cost:0,fees:0,profit:0\}/);
  assert.match(report, /knownCount\[keyName\]\+\+/);
  assert.match(report, /if\(knownCount\[keyName\]===0\)total\[keyName\]=null/);
  assert.match(report, /if\(knownCount\[keyName\]<sourceCount\)partial\[keyName\]=true/);
  assert.match(report, /estimated:total\.estimated\|\|partial\.cost\|\|partial\.fees\|\|partial\.profit/);
  assert.doesNotMatch(report, /qty===0&&revenue===0&&ads!==0\?-Math\.abs\(ads\):null/);
  assert.match(report, /profit=financeAvailable&&model\?\.profit!==null&&model\?\.profit!==undefined\?Number\(model\.profit\):null/);
});


test('week chart compares the calendar week with the previous week through the same moment', () => {
  assert.match(ui, /function businessWeekBounds\(which=0\)/);
  assert.match(ui, /getUTCDay\(\)\+6/);
  assert.match(ui, /BUSINESS_WEEKDAYS=\['Пн','Вт','Ср','Чт','Пт','Сб','Вс'\]/);
  assert.match(ui, /function businessWeekSamePoint\(fullWeek,history=null\)/);
  assert.match(ui, /setBusinessDashboardPeriod\('week'\)/);
  assert.match(ui, /прошлая до /);
  assert.match(ui, /вся неделя/);
  assert.match(ui, /businessApplyRangeBuyouts/);
  assert.match(ui, /businessBuildDaySnapshot\(businessDayBounds\(0\),1,force\)/);
  assert.match(passport, /Переключатель «Неделя»/);
  assert.match(report, /explicitRangeBounds\(range\)/);
  assert.match(ui, /setBusinessDashboardPeriod\('year'\)/);
});

test('month chart compares the calendar month with the previous month through the same day and time', () => {
  assert.match(ui, /function businessMonthBounds\(which=0\)/);
  assert.match(ui, /Date\.UTC\(local\.getUTCFullYear\(\),local\.getUTCMonth\(\)\+Number\(which\|\|0\),1\)/);
  assert.match(ui, /function businessMonthSamePoint\(fullMonth,history=null\)/);
  assert.match(ui, /setBusinessDashboardPeriod\('month'\)/);
  assert.match(ui, /прошлый до /);
  assert.match(ui, /весь месяц/);
  assert.match(ui, /businessBuildMonthSnapshot/);
  assert.match(passport, /Переключатель «Месяц»/);
  assert.match(ui, /setBusinessDashboardPeriod\('year'\)/);
});

test('legacy net profit selection migrates to buyout profit and four buttons stay 2x2', () => {
  assert.match(ui, /saved\.metric==='netProfit'\)businessMetric='buyoutProfit'/);
  assert.doesNotMatch(ui, /\['netProfit','Чистая прибыль'\]/);
  assert.doesNotMatch(ui, /business-metrics button:last-child/);
});


test('report market selection is local UI state and does not restore stale WB2 from cloud', () => {
  assert.match(report, /REPORT_MARKET_UI_KEY='milioner_report_market_v1'/);
  assert.match(report, /localStorage\.getItem\(REPORT_MARKET_UI_KEY\)/);
  assert.match(report, /return REPORT_MARKETS\.includes\(saved\)\?saved:'all'/);
  assert.match(report, /state\.settings\.reportMarket=reportMarket/);
  assert.match(report, /localStorage\.setItem\(REPORT_MARKET_UI_KEY,market\)/);
  assert.doesNotMatch(report, /reportMarket=\['all','Kaspi','WB','WB2'\]\.includes\(state\.settings\.reportMarket\)/);
  assert.doesNotMatch(report, /state\.settings\.reportMarket=market;try\{save\(\)\}/);
  assert.match(html, /kaspi-report-v2\.js\?v=20261227-prepared-product-days/);
});

test('Reports use the scoped shared Bordeaux theme and compact controls without dropping actions', () => {
  const css = readFileSync(new URL('../../ads-bordeaux.css', import.meta.url), 'utf8');
  const markup = ui.slice(ui.indexOf('root.innerHTML=`<div class="business-top"'),ui.indexOf('const title=reports.querySelector'));
  assert.match(css,/body:has\(#reports\.active\),body:has\(#purchases\.active\),body:has\(#prices\.active\),body:has\(#ads\.active\)\{/);
  assert.match(css,/body:has\(#reports\.active\) :is\(button,input,select,textarea\),body:has\(#purchases\.active\)/);
  assert.match(css,/body:has\(#reports\.active\) :is\(header,nav\),body:has\(#purchases\.active\)/);
  assert.match(css,/#reports\.active \.business-periods\{[^}]*grid-template-columns:repeat\(5,minmax\(0,1fr\)\) 32px/);
  assert.match(css,/#reports\.active #reportMarketTabs\{[^}]*flex-wrap:nowrap/);
  assert.match(css,/#reports\.active \.business-value\{[^}]*white-space:normal;overflow-wrap:anywhere/);
  assert.match(css,/#reports\.active \.business-bar:not\(\.negative\)/);
  assert.equal((markup.match(/data-business-period=/g)||[]).length,4);
  for(const action of ["setBusinessDashboardYesterday()", "renderBusinessDashboard(true)", "openBusinessReconciliation()", "shiftBusinessDashboardSelection(-1)", "shiftBusinessDashboardSelection(1)"])assert.ok(markup.includes(action),action);
  assert.ok(markup.indexOf('class="business-periods"')<markup.indexOf('class="btn business-reconciliation"'));
  assert.match(markup,/Прибыль заказов.*Прибыль выкупов/);
  assert.match(html,/data-kaspi-purchase-report/);
});


test('Reports have three mutually exclusive full-page modes',()=>{
 const css=readFileSync(new URL('../../ads-bordeaux.css',import.meta.url),'utf8');
 const overlay=readFileSync(new URL('../src/ozon-protection/page.js',import.meta.url),'utf8');
 assert.match(html,/<button[^>]*data-report-mode-tab="reports"[^>]*aria-controls="reportDetails"[^>]*>Отчёты<\/button>/);
 assert.match(html,/<button[^>]*data-report-mode-tab="chart"[^>]*aria-controls="businessDashboard"[^>]*>График<\/button>/);
 assert.match(html,/<div id="reportDetails">[\s\S]*?id="reportPeriod"[\s\S]*?id="reportCalendarNav"[\s\S]*?id="mpReport"[\s\S]*?data-kaspi-purchase-report/);
 assert.match(ui,/<div id="businessChart" class="business-chart"><\/div>/);
 assert.doesNotMatch(ui,/businessChartToggle|toggleBusinessChart/);
 assert.match(css,/#reports\.active #businessDashboard\[hidden\],#reports\.active #reportDetails\[hidden\]/);
 assert.match(html,/<div class="report-mode-tabs"[^>]*><button[^>]*>Отчёты<\/button><button[^>]*>График<\/button><button[^>]*data-report-mode-tab="products"[^>]*>По товарам<\/button><\/div>/);
 assert.match(html,/<div id="productReportPage" hidden><\/div><\/section>/);
 assert.match(report,/window\.ensureProductSalesReport=openProductSalesReport/);
 assert.doesNotMatch(report,/productReportSheet|productReportReturn|data-product-report-more/);
 assert.match(ui,/if\(products\)products.hidden=!productMode/);
 assert.doesNotMatch(report,/productReportTitle\.before\(button\)/);
 assert.match(css,/#reports\.active \.report-mode-tabs\{display:grid;grid-template-columns:repeat\(3,minmax\(0,1fr\)\)/);
 assert.doesNotMatch(overlay,/business-dashboard-v1/,'page overlay must not defeat the chart script cache version');
});


test('Reports navigation uses a monochrome three-bar icon without changing its label or target',()=>{
 const button=html.match(/<button data-view="reports">[\s\S]*?<\/button>/)?.[0];
 assert.ok(button);assert.match(button,/<svg[^>]*aria-hidden="true"[^>]*stroke="currentColor"/);
 assert.equal((button.match(/<rect /g)||[]).length,3);assert.match(button,/<\/svg><\/span>Отчёты<\/button>/);assert.doesNotMatch(button,/◒/);
});
