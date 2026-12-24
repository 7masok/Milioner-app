import {priceAds} from '../src/wb-price-ads.js';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import { PGlite } from '@electric-sql/pglite';
import { withGrowthAnalyticsPage } from '../src/growth-analytics-page.js';
import {createWbAdGroups} from '../src/wb-ad-groups.js';
import {createWbQueryHistory} from '../src/wb-query-history.js';
import {stockBlock} from '../src/wb-ad-inventory.js';
import {queryRule,patchBulkQueryRule} from '../src/wb-query-history-model.js';

const source = readFileSync(new URL('../src/wb-ads.js', import.meta.url), 'utf8');
function harness(configured = []) {
  const calls = [], queries = [];
  const context = vm.createContext({
    console: { info() {}, warn() {}, error() {} },
    Date, Intl, URL, AbortController, setTimeout, clearTimeout, setInterval,
    express: { Router: () => ({ get() {}, put() {}, post() {}, use() {} }) },
    pool: { query: async (sql, args) => { queries.push({ sql, args }); return { rows: configured }; } },
    campaignReady:async()=>true,syncSetupArticles:async()=>{},priceAds, readAdApiWindow: async () => 0, stockBlock, createWbQueryHistory, createWbAdGroups, queryRule, patchBulkQueryRule, config: {}, credentialFor: async () => 'test-token', requireTrustedOrigin() {}, requireWritesEnabled() {}, asyncRoute: fn => fn,
  });
  vm.runInContext(source.replace(/^import .*;\r?\n/gm, '').replace(/export /g, '') + '\nglobalThis.api = { enforce, fetchCampaigns, setStoredCampaignStatus, localDate, requestInterval, campaignName, campaignApiName, campaignPeriodMetrics, experimentStartBlock, saveBulkAdsLimits, saveWbCampaignName, storedSnapshot, saveSnapshot };', context);
  context.mockRequest = async url => { calls.push(url); return {}; };
  vm.runInContext('request = (...args) => mockRequest(...args); setStoredCampaignStatus = async () => {}; inventoryFor = async (m, rows) => new Map(rows.map(r => [Number(r.id), {known:true, allEmpty:false, allRisky:false}]));', context);
  return { context, api: context.api, calls, queries };
}
const limit = (id, extra = {}) => ({ campaignId: id, dailyLimit: 450, enabled: true, ...extra });
const campaign = (id, status = 9, spend = 500) => ({ id, status, todaySpend: spend, maxTodaySpend: spend });

test('over-limit pause precedes a failing scheduled start and later starts still run', async () => {
  const h = harness([limit(1, { scheduleEnabled: true, startTime: '00:00' }), limit(2), limit(3, { scheduleEnabled: true, startTime: '00:00' })]);
  h.context.mockRequest = async url => { h.calls.push(url); if (url.endsWith('id=1')) throw new Error('no budget'); return {}; };
  await h.api.enforce('WB', { day: h.api.localDate(), campaigns: [campaign(1, 11, 0), campaign(2), campaign(3, 11, 0)] });
  assert.match(h.calls[0], /pause\?id=2$/);
  assert.ok(h.calls.some(url => /start\?id=3$/.test(url)));
  assert.ok(h.queries.some(q => q.args?.some(arg => String(arg).includes('no budget'))));
});

test('a scheduled campaign already paused by WB stays paused after exhausting today’s limit', async () => {
  const h = harness([limit(1, { scheduleEnabled: true, startTime: '00:00' })]);
  await h.api.enforce('WB', { day: h.api.localDate(), campaigns: [campaign(1, 11, 500)] });
  assert.deepEqual(h.calls, []);
});

test('yesterday totals never pause active campaigns', async () => {
  const h = harness([limit(1)]);
  await h.api.enforce('WB', { day: '2000-01-01', campaigns: [campaign(1)] }, { allowStarts: false });
  assert.equal(h.calls.length, 0);
});

test('manual pause remains excluded from automatic starts', async () => {
  const h = harness([limit(1, { manualPaused: true, scheduleEnabled: true, startTime: '00:00' })]);
  await h.api.enforce('WB', { day: h.api.localDate(), campaigns: [campaign(1, 11, 0)] });
  assert.equal(h.calls.length, 0);
});

test('stale refresh permits known over-limit stops but prevents starts', async () => {
  const h = harness([limit(1), limit(2, { autoPaused: true, autoPausedDay: '2000-01-01' })]);
  await h.api.enforce('WB', { day: h.api.localDate(), campaigns: [campaign(1), campaign(2, 11, 0)] }, { allowStarts: false });
  assert.equal(h.calls.length, 1);
  assert.match(h.calls[0], /pause\?id=1$/);
});

test('partial statistics retain valid spend and expose failure and freshness', async () => {
  const h = harness();
  const failure = Object.assign(new Error('429'), { retryAt: Date.now() + 60000 });
  h.context.mockRequest = async url => {
    h.calls.push(url);
    if (url.includes('/api/advert/v2/adverts')) return { adverts: [{ id: 1, status: 9, name: 'One' }, { id: 2, status: 9, name: 'Two' }] };
    if (url.includes('/fullstats')) throw failure;
    return { cards: [] };
  };
  const result = await h.api.fetchCampaigns('WB', { day: h.api.localDate(), campaigns: [{ ...campaign(1), statsUpdatedAt: 123, nameSource: 'missing' }] });
  assert.equal(result.statsError, failure);
  assert.equal(result.campaigns.length, 2);
  assert.equal(result.campaigns[0].todaySpend, 500);
  assert.equal(result.campaigns[0].statsStale, true);
  assert.equal(result.campaigns[0].statsUpdatedAt, 123);
  assert.match(h.calls[0], /statuses=4,9,11$/);
});

test('status-only writes do not clear refresh errors or advance stats timestamp', async () => {
  const h = harness();
  await h.api.setStoredCampaignStatus('WB', 1, 11);
  assert.equal(h.queries.length, 1);
  assert.match(h.queries[0].sql, /UPDATE wb_ads_snapshots SET payload=jsonb_set/);
  assert.doesNotMatch(h.queries[0].sql, /updated_at=|last_error=|next_attempt_at=/);
});

test('zero stock pauses even without a saved limit rule', async () => {
  const h=harness();
  vm.runInContext('inventoryFor = async () => new Map([[1,{known:true,allEmpty:true,allRisky:true}]]);',h.context);
  await h.api.enforce('WB',{day:h.api.localDate(),campaigns:[campaign(1,9,0)]},{allowStarts:false});
  assert.equal(h.calls.length,1);assert.match(h.calls[0],/pause\?id=1$/);
  assert.ok(h.queries.some(q=>q.sql.includes('stock_paused=TRUE')));
});

test('stock guard blocks scheduled start when inventory is unknown or empty', async () => {
  for(const stock of [{known:false},{known:true,allEmpty:true}]) {
    const h=harness([limit(1,{scheduleEnabled:true,startTime:'00:00'})]);
    h.context.stock=stock;vm.runInContext('inventoryFor = async () => new Map([[1,stock]]);',h.context);
    await h.api.enforce('WB',{day:h.api.localDate(),campaigns:[campaign(1,11,0)]});
    assert.equal(h.calls.length,0);
  }
});

test('stock pause remains paused after replenishment until manual resume', async () => {
  const h=harness([limit(1,{stockPaused:true,scheduleEnabled:true,startTime:'00:00'})]);
  await h.api.enforce('WB',{day:h.api.localDate(),campaigns:[campaign(1,11,0)]});assert.equal(h.calls.length,0);
});

test('pending manual pause retries even without an enabled daily limit', async () => {
  const h=harness([limit(1,{manualPaused:true,enabled:false})]);
  await h.api.enforce('WB',{day:h.api.localDate(),campaigns:[campaign(1,9,0)]});assert.match(h.calls[0],/pause\?id=1$/);
});

test('campaign list and start actions have independent WB rate-limit lanes', () => {
  const h=harness();
  assert.equal(h.api.requestInterval('https://advert-api.wildberries.ru/api/advert/v2/adverts').key,'campaign-list');
  assert.equal(h.api.requestInterval('https://advert-api.wildberries.ru/adv/v0/start?id=1').key,'/adv/v0/start');
  assert.equal(h.api.requestInterval('https://advert-api.wildberries.ru/adv/v0/pause?id=1').key,'/adv/v0/pause');
});

test('scheduler permits due starts from the stored snapshot before refresh', () => {
  assert.match(source,/await enforce\(marketName, previous, \{ allowSchedule: true, allowStarts: true \}\);/);
});

test('product title never replaces a campaign name omitted by WB', () => {
  const h=harness();
  const cards=new Map([[77,{title:'Крылья',vendorCode:'wings'}]]);
  const value=h.api.campaignName({id:1,nmId:77},null,cards);
  assert.equal(value.title,'Кампания 1');
});

test('current WB campaign endpoint supplies the exact campaign name', async () => {
  const h=harness();
  h.context.mockRequest=async url=>url.includes('/api/advert/v2/adverts')?{adverts:[{id:1,status:9,name:'Крылья'}]}:{cards:[]};
  const result=await h.api.fetchCampaigns('WB',null);
  assert.equal(result.campaigns[0].name,'Крылья');
});

test('explicit WB campaign settings name wins over a generic row name', () => {
  const h=harness();
  assert.equal(h.api.campaignApiName({name:'Скелет',settings:{name:'Крылья'}}),'Крылья');
  assert.equal(h.api.campaignApiName({campaignName:'Кампания от 20.11.2026',settings:{name:'Крылья'}}),'Крылья');
  assert.equal(h.api.campaignApiName({name:'Крылья',settings:{name:'Кампания от 20.11.2026'}}),'Крылья');
});

test('a default title from WB does not overwrite an earlier confirmed custom name', async () => {
  const h=harness();
  h.context.mockRequest=async url=>url.includes('/api/advert/v2/adverts')
    ?{adverts:[{id:1,status:9,name:'Кампания от 20.11.2026'},{id:2,status:9,name:'Кампания от 20.11.2026'}]}:{cards:[]};
  const result=await h.api.fetchCampaigns('WB',{campaigns:[{id:1,name:'Моё имя',nameSource:'wb'}]});
  assert.deepEqual(Array.from(result.campaigns,row=>[row.name,row.nameSource]),[
    ['Моё имя','wb'],['Кампания от 20.11.2026','default'],
  ]);
});

test('conflicting campaign rows never use a second request or authorize the wrong articles',async()=>{
  const h=harness();
  const black={nm_id:123,subject:{nm_id:789}},gray={nm_id:456};
  h.context.mockRequest=async url=>{
    if(url.endsWith('statuses=4,9,11'))return {adverts:[
      {id:1,status:9,name:'Отвертки черные',nm_settings:[black,gray]},
      {id:1,status:9,name:'Отвертки черные',nm_settings:[black]},
    ]};
    if(url.endsWith('adverts?ids=1'))assert.fail('unexpected competing list request');
    return {cards:[]};
  };
  const result=await h.api.fetchCampaigns('WB',null);
  assert.deepEqual(Array.from(result.campaigns[0].nmIds),[]);
});

test('campaign statistics keep daily rows for the last 30 days while today stays separate', async () => {
  const h = harness();
  const today = h.api.localDate();
  const previous = new Date(Date.parse(today + 'T00:00:00Z') - 86400000).toISOString().slice(0, 10);
  h.context.mockRequest = async url => {
    h.calls.push(url);
    if (url.includes('/api/advert/v2/adverts')) return { adverts: [{ id: 1, status: 9, name: 'One' }] };
    if (url.includes('/fullstats')) return [{
      advertId: 1,
      stats: [
        { date: previous, sum: 100, orders: 1, sum_price: 500, views: 10, clicks: 2, atbs: 1 },
        { date: today, sum: 200, orders: 2, sum_price: 1000, views: 20, clicks: 4, atbs: 2 },
      ],
    }];
    return { cards: [] };
  };
  const result = await h.api.fetchCampaigns('WB', { day: today, campaigns: [] });
  const row = result.campaigns[0];
  assert.equal(row.todaySpend, 200);
  assert.equal(row.orders, 2);
  assert.equal(row.periodMetrics.length, 30);
  assert.deepEqual(
    Array.from(row.periodMetrics.slice(-2), x => ({ date: x.date, spend: x.spend, orders: x.orders })),
    [{ date: previous, spend: 100, orders: 1 }, { date: today, spend: 200, orders: 2 }],
  );
  const statsUrl = h.calls.find(url => url.includes('/fullstats'));
  assert.ok(statsUrl.includes('beginDate=' + result.historyFrom + '&endDate=' + result.historyTo));
});

test('experiment starts require known stock, current data, one unchanged article and bounded daily rules',async()=>{
 const h=harness([limit(1)]);h.context.testSnap={updatedAt:Date.now(),day:h.api.localDate(),campaigns:[{...campaign(1,11,0),nmIds:[777],statsStale:false}]};
 vm.runInContext('storedSnapshot=async()=>testSnap;',h.context);
 assert.equal(await h.api.experimentStartBlock('WB',1,'777'),'');
 assert.match(await h.api.experimentStartBlock('WB',1,'999'),/Состав кампании/);
 h.context.testSnap.updatedAt=Date.now()-21*60000;assert.match(await h.api.experimentStartBlock('WB',1,'777'),/свежие/);
 h.context.testSnap.updatedAt=Date.now();h.context.testSnap.campaigns[0].statsStale=true;assert.match(await h.api.experimentStartBlock('WB',1,'777'),/свежие/);
 h.context.testSnap.campaigns[0].status=4;assert.equal(await h.api.experimentStartBlock('WB',1,'777'),'');
 const manual=harness([limit(1,{manualPaused:true})]);manual.context.testSnap=h.context.testSnap;vm.runInContext('storedSnapshot=async()=>testSnap;',manual.context);assert.match(await manual.api.experimentStartBlock('WB',1,'777'),/Ручная пауза/);
 const scheduled=harness([limit(1,{scheduleEnabled:true})]);scheduled.context.testSnap=h.context.testSnap;vm.runInContext('storedSnapshot=async()=>testSnap;',scheduled.context);assert.match(await scheduled.api.experimentStartBlock('WB',1,'777'),/ежедневный запуск/);
});

test('bulk advertising settings update selected campaigns atomically with independent fields', async () => {
  const db=new PGlite();
  try {
    for (const file of ['005_wb_ad_limits.sql','010_wb_ads_snapshots.sql','011_wb_ad_name_overrides.sql','012_wb_ads_auto_resume.sql',
      '013_wb_ads_start_schedule.sql','014_wb_ads_manual_pause.sql','016_wb_ads_stock_protection.sql']) {
      await db.exec(readFileSync(new URL('../migrations/'+file,import.meta.url),'utf8'));
    }
    await db.exec('ALTER TABLE wb_ad_limits ADD COLUMN low_stock_days integer NOT NULL DEFAULT 5;');
    await db.query("INSERT INTO wb_ads_snapshots (market,payload) VALUES ('WB',$1),('WB2',$2)",[
      {campaigns:[campaign(1),campaign(2),campaign(3,7)]},{campaigns:[campaign(1)]},
    ]);
    await db.exec(`INSERT INTO wb_ad_limits
      (market,campaign_id,daily_limit,enabled,schedule_enabled,start_time,manual_paused,stock_paused,low_stock_mode,updated_at)
      VALUES ('WB',1,300,true,true,'07:00',true,true,'pause',0),('WB2',1,900,true,false,'10:00',false,false,'warn',0)`);
    const h=harness();
    h.context.pool.query=(...args)=>db.query(...args);
    const read=async (market,id)=>(await db.query('SELECT * FROM wb_ad_limits WHERE market=$1 AND campaign_id=$2',[market,id])).rows[0];
    await assert.rejects(h.api.saveBulkAdsLimits('WB',{campaignIds:[1,3],dailyLimit:450}),{status:409});
    assert.equal((await read('WB',1)).daily_limit,'300');
    await assert.rejects(h.api.saveBulkAdsLimits('WB',{campaignIds:[1],startTime:'25:00'}),{status:400});
    const saved=await h.api.saveBulkAdsLimits('WB',{campaignIds:[2,1,1],dailyLimit:600});
    assert.equal(saved.updated,2);
    let row=await read('WB',1);
    assert.equal(row.daily_limit,'600');
    assert.equal(row.start_time,'07:00');
    assert.equal(row.manual_paused,true);
    assert.equal(row.stock_paused,true);
    assert.equal(row.low_stock_mode,'pause');
    assert.equal((await read('WB',2)).schedule_enabled,false);
    await h.api.saveBulkAdsLimits('WB',{campaignIds:[2,1],startTime:'08:30'});
    row=await read('WB',2);
    assert.equal(row.daily_limit,'600');
    assert.equal(row.schedule_enabled,true);
    assert.equal(row.start_time,'08:30');
    assert.equal((await read('WB2',1)).daily_limit,'900');
    await h.api.saveBulkAdsLimits('WB',{campaignIds:[2],lowStockMode:'pause',lowStockDays:9,scheduleEnabled:false});
    row=await read('WB',2);
    assert.equal(row.low_stock_mode,'pause');
    assert.equal(row.low_stock_days,9);
    assert.equal((await read('WB',1)).low_stock_days,5);
    assert.equal((await read('WB2',1)).low_stock_days,5);
    await assert.rejects(h.api.saveBulkAdsLimits('WB',{campaignIds:[2],lowStockDays:0}),{status:400});
    await assert.rejects(h.api.saveBulkAdsLimits('WB',{campaignIds:[2],lowStockDays:2.5}),{status:400});
    assert.equal(row.schedule_enabled,false);
    assert.equal(row.start_time,'08:30');
    assert.equal(row.daily_limit,'600');
    assert.equal((await read('WB2',1)).low_stock_mode,'warn');
    await h.api.saveBulkAdsLimits('WB',{campaignIds:[1],dailyLimit:0});
    row=await read('WB',1);
    assert.equal(row.enabled,false);
    assert.equal(row.schedule_enabled,true);
    assert.equal(row.manual_paused,true);
    await db.exec(readFileSync(new URL('../migrations/153_wb_query_history.sql',import.meta.url),'utf8'));
    h.context.pool.connect=async()=>({query:(...args)=>db.query(...args),release(){}});
    const countRule=queryRule({mode:'counts',clickMinViews:100,minClicks:2,minSamples:200,minCarts:1,immunityViews:1000,autoExclude:true});
    const legacy=queryRule({minSamples:300,minCartPercent:2,clickEnabled:true,clickMinViews:150,minClickPercent:3,autoExclude:true,immunityViews:1200});
    for(const [market,id,rule] of [['WB',1,countRule],['WB',2,legacy],['WB2',1,countRule]])await db.query('INSERT INTO wb_query_rules VALUES($1,$2,$3::jsonb,0)',[market,id,JSON.stringify(rule)]);
    const qread=async (market,id)=>(await db.query('SELECT rule FROM wb_query_rules WHERE market=$1 AND campaign_id=$2',[market,id])).rows[0].rule;
    for(const [market,id,query,state,source] of [['WB',1,'auto-pending','pending','auto'],['WB',1,'manual-pending','pending','manual'],['WB',1,'already-excluded','confirmed','auto'],['WB',2,'other','pending','auto'],['WB2',1,'other-shop','pending','auto']])
     await db.query('INSERT INTO wb_query_exclusions(market,campaign_id,nm_id,query,state,source,updated_at) VALUES($1,$2,12,$3,$4,$5,0)',[market,id,query,state,source]);
    await h.api.saveBulkAdsLimits('WB',{campaignIds:[1],queryPatch:{minClicks:0,minCarts:3,autoExclude:false}});
    assert.deepEqual(await qread('WB',1),{...countRule,minClicks:0,minCarts:3,autoExclude:false});
    assert.deepEqual(await qread('WB',2),legacy);
    assert.deepEqual(await qread('WB2',1),countRule);
    assert.equal((await read('WB',1)).daily_limit,'0');
    const states=(await db.query('SELECT query,state FROM wb_query_exclusions ORDER BY query')).rows;
    assert.deepEqual(Object.fromEntries(states.map(x=>[x.query,x.state])),{'already-excluded':'confirmed','auto-pending':'cancelled','manual-pending':'pending',other:'pending','other-shop':'pending'});
    await h.api.saveBulkAdsLimits('WB',{campaignIds:[1,2],queryPatch:{immunityViews:1500}});
    assert.equal((await qread('WB',1)).immunityViews,1500);
    assert.deepEqual(await qread('WB',2),{...legacy,immunityViews:1500});
    await assert.rejects(h.api.saveBulkAdsLimits('WB',{campaignIds:[1,2],dailyLimit:777,queryPatch:{minCarts:4}}),{status:400});
    assert.equal((await read('WB',1)).daily_limit,'0');assert.equal((await qread('WB',1)).minCarts,3);
    await h.api.saveBulkAdsLimits('WB',{campaignIds:[2],dailyLimit:500,queryPatch:{clickMinViews:120,minClicks:2,minSamples:250,minCarts:1}});
    assert.deepEqual(await qread('WB',2),queryRule({mode:'counts',clickMinViews:120,minClicks:2,minSamples:250,minCarts:1,immunityViews:1500,autoExclude:true}));
    assert.equal((await read('WB',2)).daily_limit,'500');
    await db.exec("ALTER TABLE wb_query_rules ADD CONSTRAINT fail_query_bulk CHECK (campaign_id<>2 OR (rule->>'immunityViews')::int<>777)");
    await assert.rejects(h.api.saveBulkAdsLimits('WB',{campaignIds:[1,2],dailyLimit:999,queryPatch:{immunityViews:777}}));
    assert.equal((await read('WB',1)).daily_limit,'0');assert.equal((await read('WB',2)).daily_limit,'500');
    assert.equal((await qread('WB',1)).immunityViews,1500);assert.equal((await qread('WB',2)).immunityViews,1500);
    await assert.rejects(h.api.saveBulkAdsLimits('WB',{campaignIds:[1],queryPatch:{minClicks:-1}}),{status:400});
    await assert.rejects(h.api.saveBulkAdsLimits('WB',{campaignIds:[1],queryPatch:{autoExclude:'false'}}),{status:400});
    await assert.rejects(h.api.saveBulkAdsLimits('WB',{campaignIds:[1],queryPatch:{other:1}}),{status:400});
    assert.deepEqual(h.calls,[]);
    await h.api.saveWbCampaignName('WB',1,'  Название продавца  ');
    await h.api.saveWbCampaignName('WB2',1,'Другое имя');
    await assert.rejects(h.api.saveWbCampaignName('WB',3,'Закрыта'),{status:409});
    const names=await db.query("SELECT market,display_name FROM wb_ad_name_overrides WHERE campaign_id=1 ORDER BY market");
    assert.deepEqual(names.rows,[{market:'WB',display_name:'Название продавца'},{market:'WB2',display_name:'Другое имя'}]);
    await h.api.saveSnapshot('WB',{campaigns:[
      {id:1,status:9,nmIds:[123,456],membershipSource:'wb-settings-v1'},
    ]});
    h.context.mockRequest=async url=>{
      if (url.endsWith('statuses=4,9,11')) return {adverts:[{id:1,status:9,nm_settings:[{nm_id:123}]}]};
      if (url.includes('/fullstats')) return [{id:1,clicks:27}];
      return {cards:[{nmID:123,vendorCode:'black'}]};
    };
    const previous=await h.api.storedSnapshot('WB');
    const scheduled=await h.api.fetchCampaigns('WB',previous);
    await h.api.saveSnapshot('WB',scheduled);
    const refreshed=await h.api.storedSnapshot('WB');
    assert.deepEqual(refreshed.campaigns[0].nmIds,[123]);
    assert.deepEqual(refreshed.campaigns[0].vendorCodesByNm,{123:'black'});
    assert.equal(refreshed.campaigns[0].clicks,27);
  } finally {await db.close();}
});

test('bulk settings module adds a toolbar button and sends only edited fields', async () => {
  const module=readFileSync(new URL('../../wb-ads-bulk-v1.js',import.meta.url),'utf8');
  const html=withGrowthAnalyticsPage('<head></head><script>initOwnerAuth();</script>');
  const script=html.match(/<script data-source="wb-ads-bulk-v1\.js">\n([\s\S]+?)<\/script>/);
  assert.equal(script?.[1],module);
  assert.ok(script.index<html.indexOf('<script>initOwnerAuth();</script>'));
  const calls=[];
  let sheet='',closed=0;
  let toolbar;
  const filters={before(node){toolbar=node;}},actions={children:[],append(...nodes){this.children.push(...nodes);}};
  const context=vm.createContext({
    document:{
      head:{append(){}},
      getElementById:id=>id==='adsFilters'?filters:id==='wbAdBulkActions'?toolbar:id==='adsDetails_21'?{querySelector:()=>actions}:null,
      createElement:()=>({children:[],setAttribute(key,value){this[key]=value;},append(...nodes){this.children.push(...nodes);},addEventListener(_event,fn){this.click=fn;}}),
    },
    adsMarket:'WB2',adsDashboardData:{campaigns:[{id:21,name:'Кампания от 20.11.2026',nameSource:'default'}]},
    drawAdsDashboard(){actions.children=[];},esc:String,wbAdsMoneyText:String,
    showSheet(value){sheet=value;},closeModal(){closed++;},queueAdsRender(){},
    adsApi:async (url, options)=>calls.push([url,JSON.parse(options.body)]),
    FormData:class{constructor(form){this.fields=form.fields;}get(key){return this.fields[key];}getAll(key){return this.fields[key];}},
  });
  context.window=context;
  vm.runInContext(module,context);
  context.drawAdsDashboard();
  assert.equal(toolbar.children.length,1);
  const selectIcon=toolbar.children[0];
  assert.equal(selectIcon['aria-label'],'Выбрать кампании');
  assert.equal(selectIcon.title,'Выбрать кампании');
  assert.match(selectIcon.innerHTML,/<svg[\s\S]*<rect[\s\S]*<path/);
  assert.equal(selectIcon.textContent,undefined);
  assert.equal(toolbar.hidden,false);
  assert.match(module,/#adsWbPanel \.wb-ad-filter-row\{display:flex/);
  assert.match(module,/\.wb-ad-filter-row \.ad-filters\{flex:1;min-width:0/);
  assert.match(module,/wb-ad-bulk-actions>button\{[^}]*width:34px;height:34px/);
  assert.match(readFileSync(new URL('../../index.html',import.meta.url),'utf8'),/<div class="wb-ad-filter-row"><div id="adsFilters" class="ad-filters"><\/div><\/div>/);
  assert.deepEqual(actions.children.map(x=>x.textContent),['Задать своё имя']);
  toolbar.children[0].click();
  assert.match(sheet,/Массовые настройки · WB2/);
  assert.match(sheet,/name="campaign" value="21"/);
  assert.match(sheet,/class="wb-ad-bulk-form"/);
  for(const name of ['queryClickViews','queryMinClicks','queryCartViews','queryMinCarts','queryImmunity','queryAutoExclude'])assert.match(sheet,new RegExp('name="'+name+'"'));
  assert.match(sheet,/Автоисключение/);
  assert.match(module,/\.wb-ad-bulk-form :is\(input:not\(\[type=checkbox\]\),select\)\{box-sizing:border-box;width:100%/);
  const status={},button={};
  const form={dataset:{market:'WB2'},isConnected:true,fields:{campaign:['21'],dailyLimit:'',startTime:'08:30',lowStockMode:'pause',lowStockDays:'9'},querySelector:key=>key==='[data-bulk-error]'?status:button};
  await context.saveWbAdsBulkSettings(form);
  assert.deepEqual(calls,[['/api/promotion/limits-bulk/WB2',{campaignIds:[21],startTime:'08:30',lowStockMode:'pause',lowStockDays:9}]]);
  assert.equal(closed,1);
  form.fields={campaign:['21'],dailyLimit:'',queryMinClicks:'0',queryCartViews:'200',queryImmunity:'1000',queryAutoExclude:'off'};
  await context.saveWbAdsBulkSettings(form);
  assert.deepEqual(calls[1],['/api/promotion/limits-bulk/WB2',{campaignIds:[21],queryPatch:{minClicks:0,minSamples:200,immunityViews:1000,autoExclude:false}}]);
  assert.equal(closed,2);
  form.fields={campaign:['21'],queryImmunity:'0'};
  await context.saveWbAdsBulkSettings(form);
  assert.equal(calls.length,2);assert.match(status.textContent,/Иммунитет/);
  context.adsMarket='Kaspi';
  context.drawAdsDashboard();
  assert.equal(toolbar.hidden,true);
});

test('campaigns refresh while the statistics method is blocked; saved numbers are not zeroed', async () => {
  const h=harness();
  const later=Date.now()+3*3600000;
  h.context.readAdApiWindow=async (_db,url)=>url.includes('/fullstats')?later:0;
  h.context.mockRequest=async url=>{
    h.calls.push(url);
    return url.includes('/adverts')?{adverts:[{id:1,status:9,name:'Now',nm_settings:[{nm_id:77}]}]}:{cards:[]};
  };
  const row={...campaign(1),statsUpdatedAt:123,clicks:19,name:'Before'};
  const result=await h.api.fetchCampaigns('WB',{updatedAt:123,day:h.api.localDate(),campaigns:[row]});
  assert.equal(result.campaigns[0].name,'Now');
  assert.equal(result.campaigns[0].clicks,19);
  assert.equal(result.campaigns[0].statsUpdatedAt,123);
  assert.equal(result.statsDelay.retryAt,later);
  assert.ok(!h.calls.some(url=>url.includes('/fullstats')));
});

test('using the statistics slot does not require a second live list request', async () => {
  const h=harness();
  h.context.readAdApiWindow=async (_db,url)=>url.includes('/adverts')?Date.now()+3*3600000:0;
  h.context.mockRequest=async url=>{
    h.calls.push(url);
    return [{advertId:1, days:[{date:h.api.localDate(),clicks:24}]}];
  };
  const row={...campaign(1),name:'Saved',membershipSource:'wb-settings-v1',nmIds:[77]};
  const result=await h.api.fetchCampaigns('WB',{listAt:123,updatedAt:123,day:h.api.localDate(),campaigns:[row]});
  assert.equal(result.campaigns[0].name,'Saved');
  assert.equal(result.campaigns[0].clicks,24);
  assert.equal(result.listAt,123);
  assert.equal(h.calls.length,1);
  assert.match(h.calls[0],/fullstats/);
});

test('the next stats slot picks campaigns not checked in the preceding batch', async()=>{
 const h=harness();
 h.context.readAdApiWindow=async (_db,url)=>url.includes('/adverts')?Date.now()+3600000:0;
 h.context.mockRequest=async url=>{h.calls.push(url);return [];};
 const rows=Array.from({length:60},(_,i)=>({...campaign(i+1),name:'Saved',statsCheckedAt:i<50?Date.now()-3601000:0}));
 await h.api.fetchCampaigns('WB',{listAt:123,updatedAt:123,day:h.api.localDate(),campaigns:rows});
 assert.equal(h.calls.length,1);
 const ids=new URL(h.calls[0]).searchParams.get('ids').split(',').map(Number);
 assert.equal(ids.length,50);
 assert.deepEqual(ids.slice(0,10),[51,52,53,54,55,56,57,58,59,60]);
});

test('campaign-specific stock pause protects selected campaigns, not unrelated ones',async()=>{
 const rows=[1,2,3,4,5].map(id=>({...campaign(id,id===5?11:9,0),nmIds:[11]}));
 const inv=new Map(rows.map(r=>[r.id,{known:true,available:4,thresholdDays:r.id===3?3:7,allRisky:r.id!==3}]));
 const h=harness([limit(1,{lowStockMode:'pause',lowStockDays:7}),limit(2,{lowStockMode:'pause',lowStockDays:7}),limit(3,{lowStockMode:'pause',lowStockDays:3}),limit(4,{lowStockMode:'warn',lowStockDays:7}),limit(5,{scheduleEnabled:true,startTime:'00:00',lowStockMode:'pause',lowStockDays:7})]);
 h.context.campaignInv=inv;
 vm.runInContext('inventoryFor=async()=>campaignInv',h.context);
 await h.api.enforce('WB',{day:h.api.localDate(),campaigns:rows});
 assert.equal(h.calls.length,2);
 for(const id of [1,2])assert.ok(h.calls.some(x=>x.endsWith('/pause?id='+id)));
 assert.equal(h.queries.filter(q=>q.sql.includes('DO UPDATE SET stock_paused=TRUE')).length,2);
});

test('price controller resumes only with adequate confirmed stock and no manual pause',async()=>{
 const rule=limit(1,{enabled:false,weekPaused:true,stockPaused:true,lowStockMode:'pause',lowStockDays:7});
 const h=harness([rule]);
 vm.runInContext("storedSnapshot=async()=>({listAt:Date.now(),campaigns:[{id:1,status:11,nmIds:[42]}]});this.stock={known:false};inventoryFor=async()=>new Map([[1,stock]])",h.context);
 const check=(price=true)=>h.api.experimentStartBlock('WB2',1,42,true,price);
 assert.match(await check(),/проверить остаток/);
 h.context.stock={known:true,allEmpty:false,available:2,allRisky:true,thresholdDays:7};assert.match(await check(),/7 дн./);
 h.context.stock={known:true,allEmpty:false,available:30,allRisky:false,thresholdDays:7};assert.match(await check(),/закупки/);
 h.context.stock.recoveryReady=true;assert.equal(await check(),'');
 assert.ok(await check(false));
 rule.manualPaused=true;assert.match(await check(),/Ручная/);
 rule.manualPaused=false;h.context.stock={known:false};assert.match(await check(),/проверить остаток/);
});

test('mandatory setup prevents scheduled starts before configuration',async()=>{
 const h=harness([limit(1,{scheduleEnabled:true,startTime:'00:00'})]);
 h.context.campaignReady=async()=>false;
 await h.api.enforce('WB',{day:h.api.localDate(),campaigns:[campaign(1,11,0)]});
 assert.deepEqual(h.calls,[]);
});

test('archive keeps old daily observations and never requests status 4 statistics',async()=>{
 const h=harness(),today=h.api.localDate(),shift=(d,n)=>new Date(Date.parse(d+'T00:00:00Z')+n*86400000).toISOString().slice(0,10);
 const historical=shift(today,-60),recent=shift(today,-29);
 const previous={day:today,archiveSinceStats:true,campaigns:[{...campaign(1),name:'One',historyStart:historical,periodMetrics:[{date:historical,spend:100}],statsUpdatedAt:Date.now(),statsStale:false}]};
 h.context.mockRequest=async url=>{h.calls.push(url);if(url.includes('/api/advert/v2/adverts'))return {adverts:[{id:1,status:9,name:'One',timestamps:{created:historical}},{id:2,status:4,name:'Ready'}]};if(url.includes('/fullstats'))return [{advertId:1,days:[{date:today,sum:300,orders:2}]}];return {cards:[]};};
 const r=await h.api.fetchCampaigns('WB',previous);
 assert.equal(r.historyFrom,historical);assert.equal(r.campaigns[0].periodMetrics[0].spend,100);
 assert.equal(r.campaigns[0].periodMetrics.at(-1).spend,300);assert.equal(r.campaigns[1].statsApplicable,false);
 assert.equal(r.campaigns[1].statsStale,false);assert.ok(h.calls.some(x=>x.includes('ids=1&beginDate='+recent)));assert.ok(!h.calls.some(x=>x.includes('ids=1,2')));
});

test('historical refresh uses the same slot and does not replace current spend',async()=>{
 const h=harness(),today=h.api.localDate(),shift=(d,n)=>new Date(Date.parse(d+'T00:00:00Z')+n*86400000).toISOString().slice(0,10);
 const first=shift(today,-90),recent=shift(today,-29),oldEnd=shift(recent,-1),oldStart=shift(oldEnd,-29);
 const previous={day:today,listAt:Date.now(),statsAt:Date.now(),campaigns:[{...campaign(1),name:'One',historyStart:first,periodMetrics:[{date:recent,spend:500},{date:today,spend:500}],statsUpdatedAt:Date.now(),statsStale:false}]};
 h.context.mockRequest=async url=>{h.calls.push(url);if(url.includes('/api/advert/v2/adverts'))return {adverts:[{id:1,status:9,name:'One',timestamps:{created:first}}]};if(url.includes('/fullstats'))return [{advertId:1,days:[{date:oldEnd,sum:200}]}];return {cards:[]};};
 const r=await h.api.fetchCampaigns('WB',previous);
 assert.equal(r.archiveSinceStats,true);assert.equal(r.campaigns[0].todaySpend,500);assert.equal(r.campaigns[0].statsUpdatedAt,previous.campaigns[0].statsUpdatedAt);assert.equal(r.campaigns[0].periodMetrics[0].date,oldStart);assert.ok(h.calls.some(x=>x.includes('beginDate='+oldStart+'&endDate='+oldEnd)));
});

test('archive fills saved-history holes in alternating hourly slots, including after a restart',async()=>{
 const today=new Date(Date.now()+5*3600000).toISOString().slice(0,10),shift=(d,n)=>new Date(Date.parse(d+'T00:00:00Z')+n*86400000).toISOString().slice(0,10);
 const first=shift(today,-100),recent=shift(today,-29),oldEnd=shift(recent,-1);
 // A saved early day must not hide the missing middle of the campaign history.
 let snapshot={market:'WB',day:today,listAt:Date.now(),updatedAt:Date.now(),statsAt:Date.now(),archiveDay:today,campaigns:[{...campaign(1),name:'Saved',historyStart:first,historyArchiveCursor:first,periodMetrics:[{date:first,spend:120},...Array.from({length:30},(_,i)=>({date:shift(recent,i),spend:10}))],statsUpdatedAt:Date.now(),statsStale:false}]};
 const windows=[];
 async function next(blocked=false){
  // Fresh harness = server restart. Only persisted snapshot/window are retained.
  const h=harness();
  h.context.readAdApiWindow=async (_db,url)=>url.includes('/adverts')||blocked?Date.now()+3600000:0;
  h.context.mockRequest=async url=>{h.calls.push(url);const u=new URL(url),from=u.searchParams.get('beginDate'),to=u.searchParams.get('endDate');windows.push([from,to]);return [{advertId:1,days:[{date:to,sum:to===today?777:25}]}];};
  const result=await h.api.fetchCampaigns('WB',snapshot);
  assert.equal(h.calls.length,blocked?0:1);
  if(!blocked)snapshot={...snapshot,...result};
  return result;
 }
 await next();
 assert.deepEqual(windows[0],[shift(oldEnd,-29),oldEnd]);assert.equal(snapshot.archiveSinceStats,true);assert.equal(snapshot.campaigns[0].todaySpend,500);
 await next(true);assert.equal(windows.length,1,'persisted rate-limit window blocks both archive and fresh');
 await next();assert.deepEqual(windows[1],[recent,today]);assert.equal(snapshot.archiveSinceStats,false);assert.equal(snapshot.campaigns[0].todaySpend,777);
 await next();assert.deepEqual(windows[2],[shift(oldEnd,-59),shift(oldEnd,-30)]);assert.equal(snapshot.campaigns[0].todaySpend,777);
 await next();assert.deepEqual(windows[3],[recent,today]);
 await next();assert.deepEqual(windows[4],[shift(first,1),shift(oldEnd,-60)]);
 await next();assert.deepEqual(windows[5],[recent,today]);
 await next();assert.deepEqual(windows[6],[recent,today],'complete coverage resumes only routine recent requests');
 assert.equal(snapshot.campaigns[0].periodMetrics.length,101);assert.equal(snapshot.campaigns[0].periodMetrics[0].spend,120);
});

test('unavailable archived intervals are not requested again and missing fresh campaigns take priority',async()=>{
 const h=harness(),today=h.api.localDate(),shift=(d,n)=>new Date(Date.parse(d+'T00:00:00Z')+n*86400000).toISOString().slice(0,10),first=shift(today,-90),recent=shift(today,-29);
 const row={...campaign(1),name:'Saved',historyStart:first,statsUpdatedAt:Date.now(),statsCheckedAt:Date.now(),statsStale:false,periodMetrics:[],historyUnavailableRanges:[{from:first,to:shift(recent,-1)}]};
 h.context.readAdApiWindow=async (_db,url)=>url.includes('/adverts')?Date.now()+3600000:0;
 h.context.mockRequest=async url=>{h.calls.push(url);return [{advertId:1,days:[{date:today,sum:300}]}];};
 const r=await h.api.fetchCampaigns('WB',{day:today,updatedAt:Date.now(),campaigns:[row]});
 assert.equal(r.archiveSinceStats,false);assert.ok(h.calls[0].includes('beginDate='+recent));
 h.calls.length=0;
 const r2=await h.api.fetchCampaigns('WB',{day:today,updatedAt:Date.now(),campaigns:[{...row,historyUnavailableRanges:[]},{...campaign(2),name:'New'}]});
 assert.equal(r2.archiveSinceStats,false);assert.ok(h.calls[0].includes('ids=2,1&beginDate='+recent));
});

test('stock pause resumes only after purchase and reserve, never under manual stop or budget cap',async()=>{
 for(const extra of [{},{manualPaused:true},{autoPaused:true,autoPausedDay:new Date(Date.now()+5*3600000).toISOString().slice(0,10)}]){
  const h=harness([limit(1,{stockPaused:true,...extra})]);
  h.context.stock={known:true,available:30,recoveryReady:true,allEmpty:false,allRisky:false};
  vm.runInContext('inventoryFor=async()=>new Map([[1,stock]])',h.context);
  await h.api.enforce('WB',{day:h.api.localDate(),campaigns:[campaign(1,11,0)]});
  assert.equal(h.calls.length,Object.keys(extra).length?0:1);
  if(h.calls.length)assert.match(h.calls[0],/start\?id=1$/);
 }
});

test('WB3 runs only its own cabinet and an empty campaign snapshot does not hydrate inventory',async()=>{
 const h=harness();assert.deepEqual([...vm.runInContext('adMarkets()',h.context)],['WB','WB2']);
 h.context.config.storeProfile='WB3';assert.deepEqual([...vm.runInContext('adMarkets()',h.context)],['WB']);
 const before=h.queries.length;
 await h.api.enforce('WB',{campaigns:[]});assert.equal(h.queries.length,before);
 assert.match(source,/AND \(item->>'status'\)::int IS DISTINCT FROM \$3::int/);
});
