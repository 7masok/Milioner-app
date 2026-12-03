import {pool, transaction, withDatabaseReadClient} from './db.js';
import {ensureCache} from './business-dashboard-cache.js';
import {archiveKaspiWeeks, readKaspiWeekPriceChanges} from './kaspi-weekly-history.js';
import {config} from './config.js';
import {loadBusinessReportState} from './business-report-worker.js';
import {createBusinessReportRuntime} from './business-report-runtime.js';
import {readBusinessReportApi} from './business-report-reader.js';
import {kaspiMarketingService} from './kaspi-marketing.js';
import {kaspiFeedRows, kaspiStockFeedStatus} from './stock.js';
import {listKaspiPrices} from './prices.js';
import {persistWarehouseProducts} from './warehouse-products.js';

const DAY = 86400000;
const OFFSET = 18000000;
const iso = timestamp => new Date(timestamp + OFFSET).toISOString().slice(0, 10);
const midnight = timestamp => Math.floor((timestamp + OFFSET) / DAY) * DAY - OFFSET;
const confirmed = (days, start, end) => {
  for (let day = start; day < end; day += DAY) if (!days.has(iso(day))) return false;
  return true;
};
const endOfTest = test => (test.weekly ? Math.ceil((test.startedAt + OFFSET) / DAY) * DAY - OFFSET : test.startedAt) + test.days * DAY;
const readPayload = row => typeof row.payload === 'string' ? JSON.parse(row.payload) : row.payload;

async function warehouseEdit(edit) {
  return transaction(async client => {
    await client.query('SELECT pg_advisory_xact_lock($1)',[730021]);
    const doc = (await client.query('SELECT payload FROM warehouse_state WHERE id=1 FOR UPDATE')).rows[0];
    if (!doc) return false;
    const payload = readPayload(doc), settings = payload.settings ||= {};
    if (!await edit(settings, client)) return false;
    await client.query('UPDATE warehouse_state SET payload=$1,revision=revision+1,updated_at=$2 WHERE id=1',
      [JSON.stringify(payload), Date.now()]);
    return true;
  });
}

async function setTestPrice(client, productId, previous, price, expectedCost) {
  const row = (await client.query('SELECT payload FROM warehouse_products WHERE id=$1 FOR UPDATE',[productId])).rows[0];
  if (!row) return false;
  const item = readPayload(row);
  if (expectedCost !== undefined && Number(item.cost) !== expectedCost) return false;
  const currentPrice = Number(item.kaspiPrice) || ((await listKaspiPrices(client)).rows.find(row => row.productId === productId)?.price);
  if (currentPrice !== previous) return false;
  if (currentPrice === price) return true;
  await persistWarehouseProducts(client,[{...item, kaspiPrice:price}]);
  return true;
}

async function calculate(now, params) {
  return transaction(async client => {
    await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
    await client.query("SET LOCAL statement_timeout='25s'");
    return withDatabaseReadClient(client, async () => {
      const state = await loadBusinessReportState(client);
      const runtime = createBusinessReportRuntime({state,market:'Kaspi',readApi:readBusinessReportApi,now});
      return runtime.kaspiAdvertising(params);
    });
  });
}

async function finishTests(settings, connection, now) {
  for (const test of Object.values(settings.kaspiPriceTests || {})) {
    if (!test.automatic || test.retryAt>now || test.stoppedAt || test.decision || now < endOfTest(test)) continue;
    const end = endOfTest(test);
    const from = iso(midnight(test.startedAt)-test.days*DAY), to = iso(end - DAY);
    const days=new Set(connection.confirmedDays);
    const baseline=midnight(test.startedAt)-test.days*DAY;
    const testStart=end-test.days*DAY;
    const downloaded = (await kaspiStockFeedStatus()).lastFetchedAt >= test.startedAt;
    const outcome = downloaded && connection.accountId === test.accountId
      && confirmed(days,baseline,baseline+test.days*DAY) && confirmed(days,testStart,end)
      ? await calculate(now,{from,to,...connection,test}) : null;

    await warehouseEdit(async (latest,client) => {
      const current = latest.kaspiPriceTests?.[test.productId];
      if (!current || current.startedAt !== test.startedAt || current.decision || current.stoppedAt) return false;
      if(!outcome&&current.restoredAt&&now<end+7*DAY){
        current.retryAt=now+6*3600000;
        return true;
      }
      const previous = current.restoredAt ? test.before : test.after;
      const winner = outcome?.after > outcome?.before ? test.after : test.before;
      const applied = await setTestPrice(client,test.productId,previous,winner);
      if (outcome || !applied || now >= end + 7 * DAY) {
        current.decision = {at:now, winner, applied, inconclusive:!outcome, ...outcome};
        const report=latest.kaspiWeeklyReports?.[kaspiReportWeek(current.startedAt).week];
        const daily=report?.priceTests?.find(entry=>entry.startedAt===current.startedAt&&entry.productId===current.productId);
        if(daily)daily.decision=current.decision;
        if(report?.priceTest?.startedAt===current.startedAt)report.priceTest.decision=current.decision;
      } else {
        current.restoredAt = now;
        current.retryAt=now+6*3600000;
      }
      return true;
    });
  }
}

export function chooseWeeklyPrice(rows) {
  return rows.filter(({metrics:m,price,stock}) => stock > 0 && m.bid >= 3 && m.views >= (m.bid === 3 ? 100 : 500)
    && m.clicks >= 30 && Number.isFinite(m.orders) && m.orders / m.clicks < .02
    && !m.totalPreliminary && m.testPriceFloor > 0 && m.testPriceFloor < price)
    .sort((a,b) => Number(b.metrics.bid === 3) - Number(a.metrics.bid === 3) || b.metrics.views - a.metrics.views
      || a.productId.localeCompare(b.productId))[0];
}

export function kaspiReportWeek(now) {
  const day=midnight(now), weekday=new Date(day+OFFSET).getUTCDay();
  const week=day-((weekday+6)%7)*DAY;
  return {week,from:iso(week-7*DAY),to:iso(week-DAY)};
}

async function saveReport(period, patch) {
  await ensureCache();
  const changed=await warehouseEdit(async (settings,client) => {
    const history=settings.kaspiWeeklyReports || {};
    const old=history[period.week] || {};
    const next={...old,...period,...patch};
    if (JSON.stringify(next)===JSON.stringify(old)) return false;
    next.updatedAt=Date.now();
    const reports=Object.entries({...history,[period.week]:next}).sort((a,b)=>Number(b[0])-Number(a[0]));
    await archiveKaspiWeeks(client,reports.slice(12).map(([,report])=>report));
    settings.kaspiWeeklyReports=Object.fromEntries(reports.slice(0,12));
    return true;
  });
  if(changed&&patch.status)console.info('KASPI_WEEKLY_REPORT',JSON.stringify({
    from:period.from,to:period.to,status:patch.status,reason:patch.reason||'',
    confirmedBids:patch.actions?.filter(row=>row.status==='applied').length,
    hasPriceTest:Boolean(patch.priceTest)
  }));
  if(changed&&patch.comparison)console.info('KASPI_WEEKLY_COMPARISON',JSON.stringify({
    from:period.from,to:period.to,previousFrom:patch.comparison.from,previousTo:patch.comparison.to
  }));
}

function observedBids(report, connection, from, until) {
  const campaigns=new Map(report.allCampaigns.map(campaign=>[campaign.key,campaign]));
  return (connection.bidChanges||[]).filter(row=>row.at>=from&&row.at<until).map(change=>{
    const campaign=campaigns.get(change.accountId+':'+change.campaignId);
    const matches=[...(campaign?.products.values()||[])].filter(row=>row.sku===change.sku);
    const row=matches.length===1?matches[0]:null;
    const history=row?.lines.filter(line=>line.day<iso(change.at)&&line.bid!=null&&Number(line.bid)>=3)
      .sort((a,b)=>b.day.localeCompare(a.day))||[];
    const lastDay=history[0]?.day;
    const rates=new Set(history.filter(line=>line.day===lastDay).map(line=>Number(line.bid)));
    const before=rates.size===1?[...rates][0]:null;
    return {sku:change.sku,campaignId:change.campaignId,campaign:campaign?.name,productId:row?.productId,name:row?.productId?row.name:row?.sourceName,
      bid:change.bid,at:change.at,before,beforeDate:before==null?null:lastDay};
  });
}

async function addComparison(period, now, connection, current, savedReport) {
  const from=iso(period.week-14*DAY), to=iso(period.week-8*DAY);
  const baseline=await calculate(now,{from,to,...connection});
  const days=new Set(connection.confirmedDays);
  const hasCoverage=confirmed(days,period.week-14*DAY,period.week-7*DAY);
  const priceSnapshot=savedReport?.prices?{}:{
    prices:Object.fromEntries((await listKaspiPrices()).rows.map(row=>[row.productId,row.price])),pricesCapturedAt:now
  };
  await saveReport(period,{comparison:{from,to,totals:baseline.weeklyTotals,
    preliminary:baseline.incomplete||!hasCoverage},...priceSnapshot,
    ...(current?{observed:observedBids(current,connection,period.week,period.week+DAY)}:{})});
}

function testBlocksProduct(test,now) {
  return !!test && !test.stoppedAt && !test.decision && (test.automatic || now < endOfTest(test));
}

async function campaignEntries(report,connection,from,to,settings,now) {
  const [feed,priceList]=await Promise.all([kaspiFeedRows(),listKaspiPrices()]);
  const rowsByProduct = new Map(), campaignsByProduct = new Map();
  const productsOnFeed = new Map(feed.map(row => [row.productId,row]));
  const prices = new Map(priceList.rows.map(row => [row.productId,row.price]));
  const currentTests = settings.kaspiPriceTests || {};
  for (const campaign of report.campaigns) {
    const [accountId,campaignId] = campaign.key.split(':');
    if (accountId !== connection.accountId || !/^\d+$/.test(campaignId)) continue;
    for (const row of campaign.products.values()) if (row.productId) {
      campaignsByProduct.set(row.productId,(campaignsByProduct.get(row.productId)||0)+1);
    }
    const current = await kaspiMarketingService.products({accountId,campaignId,from,to});
    const bySku = new Map(current.products.map(row => [row.sku,row]));
    for (const row of campaign.products.values()) {
      const test = currentTests[row.productId], stats = bySku.get(row.sku);
      if (!row.productId || !stats || !Number.isFinite(stats.bid) || testBlocksProduct(test,now)) continue;
      const feedRow = productsOnFeed.get(row.productId);
      const entry = {...feedRow,price:prices.get(row.productId),productId:row.productId,accountId,campaignId,sku:row.sku,metrics:report.metrics(row,campaign,stats)};
      const group = rowsByProduct.get(row.productId) || [];
      group.push(entry);rowsByProduct.set(row.productId,group);
    }
  }
  const entries = [...rowsByProduct.values()].flat();
  return {entries,campaignsByProduct};
}

export function dailySlotTaken(settings,now) {
  const day=iso(now);
  return settings.kaspiDailyPriceRun?.day===day && settings.kaspiDailyPriceRun.done ||
    Object.values(settings.kaspiPriceTests||{}).some(t=>t?.startedAt && (t.automatic||t.weekly) && iso(t.startedAt)===day);
}

export async function startDailyTest(settings,price,accountId,now,applyPrice) {
  const id=price.productId;
  if(dailySlotTaken(settings,now)||testBlocksProduct(settings.kaspiPriceTests?.[id],now)
    ||hasOpenBidTest(settings,id)||settings.kaspiWeeklyPriceDraft?.productId===id||!await applyPrice())return null;
  const test={productId:id,name:price.name,before:price.price,after:price.metrics.testPriceFloor,
    days:14,startedAt:now,daily:true,weekly:true,automatic:true,accountId};
  (settings.kaspiPriceTests||={})[id]=test;
  const period=kaspiReportWeek(now);
  const reports=settings.kaspiWeeklyReports||={};
  const saved=reports[period.week]||=period;
  (saved.priceTests||=[]).push(test);
  return test;
}

async function runDailyPrice(settings,connection,now,readCache) {
  const day=iso(now),start=midnight(now);
  const last=settings.kaspiDailyPriceRun;
  if(dailySlotTaken(settings,now)||last?.day===day&&last.retryAt>now||!connection.connected||connection.reconnect)return;
  if(!confirmed(new Set(connection.confirmedDays),start-7*DAY,start))return;
  // Persist the retry window before expensive reads, including provider failures and restarts.
  const claimed=await warehouseEdit(latest=>{
    if(dailySlotTaken(latest,now)||latest.kaspiDailyPriceRun?.day===day&&latest.kaspiDailyPriceRun.retryAt>now)return false;
    latest.kaspiDailyPriceRun={day,retryAt:now+3600000};
    return true;
  });
  if(!claimed)return;
  const feedStatus=await kaspiStockFeedStatus();
  if(!feedStatus.ready||feedStatus.lastFetchedAt<now-DAY)return;
  const from=iso(start-7*DAY),to=iso(start-DAY);
  const report=await calculate(now,{from,to,...connection});
  readCache.report=report;
  if(report.incomplete)return;
  const {entries,campaignsByProduct}=await campaignEntries(report,connection,from,to,settings,now);
  readCache.entries=entries;
  const price=chooseWeeklyPrice(entries.filter(row=>campaignsByProduct.get(row.productId)===1
    && !hasOpenBidTest(settings,row.productId) && settings.kaspiWeeklyPriceDraft?.productId!==row.productId
    && !feedStatus.missingOffers.some(offer=>String(offer.productId)===row.productId)));
  let started;
  await warehouseEdit(async (latest,db)=>{
    if(iso(Date.now())!==day||dailySlotTaken(latest,now))return false;
    if(price){
      started=await startDailyTest(latest,price,connection.accountId,now,async ()=>{
        const available=(await kaspiFeedRows(db)).find(row=>row.productId===price.productId);
        return available?.stock>0 && setTestPrice(db,price.productId,price.price,price.metrics.testPriceFloor,price.metrics.cost);
      });
      if(!started)return false;
    }
    latest.kaspiDailyPriceRun={day,done:true,productId:started?.productId||null};
    return true;
  });
  if(started)(settings.kaspiPriceTests||={})[started.productId]=started;
}

const bidTestDays = 14;
const latestBidTest = (settings,id) => settings.kaspiCapBidTests?.[id]?.at(-1);
const hasOpenBidTest = (settings,id) => {
  const test=latestBidTest(settings,id);
  return !!test && !test.decision;
};

export function capBidCandidate(row, cap) {
  const m=row.metrics, bid=Math.round((cap+3)*100)/100;
  return row.stock>0 && row.price>0 && m.bid===cap && m.clicks>=50 && m.orders>=5
    && m.matchedOrders>=5 && !m.totalPreliminary && m.totalProfit>0 && m.maxCpc>bid
    && m.totalProfit>(bid-(m.cpc??0))*m.clicks;
}

export function firstThirtyBidCandidate(row, history, monday) {
  const m=row.metrics;
  return monday && row.stock>0 && row.price>0 && m.bid>=3 && m.bid<30
    && m.bidProposal?.testBid===30 && !m.totalPreliminary && m.totalProfit>0
    && m.totalProfit>(30-(m.cpc??0))*m.clicks
    && !history?.some(test=>test.kind==='first30'&&test.startedAt);
}

export function capBidWinner(test, outcome) {
  return Number.isFinite(outcome?.profit) && outcome.profit>0 && outcome.profit>test.baseline.profit ? test.after : test.before;
}

async function updateCapBidTest(test, update) {
  return warehouseEdit(latest => {
    const current=latestBidTest(latest,test.productId);
    if(current?.id!==test.id || current.decision)return false;
    Object.assign(current,update);
    return true;
  });
}

function bidTestOutcome(report,productId) {
  if(report.incomplete)return null;
  const row=report.weeklyTotals.products.find(row=>String(row.productId)===String(productId));
  if(!row)return {profit:0,orders:0,adOrders:0,clicks:0};
  if(!Number.isFinite(row.profit)||!Number.isFinite(row.orderCount))return null;
  return {profit:row.profit,orders:row.orderCount,adOrders:row.orders??null,clicks:row.clicks??null};
}

export async function advanceCapBidTest(test,connection,now,outcomes,client,{
  marketing=kaspiMarketingService, update=updateCapBidTest, reportFor=calculate, priceChangesFor=readKaspiWeekPriceChanges
}={}) {
  if(test.retryAt>now||connection.accountId!==test.accountId)return;
  if(test.startedAt&&now<test.endAt)return;
  const today=iso(now);
  const {products}=await marketing.products({
    accountId:test.accountId,campaignId:test.campaignId,from:today,to:today
  });
  const live=products.find(row=>row.sku===test.sku)?.bid;
  if(!Number.isFinite(live)){
    await update(test,{retryAt:now+3600000});
    return;
  }

  if(!test.startedAt){
    if(live===test.after&&test.attemptedAt){
      const start= Math.ceil((test.attemptedAt+OFFSET)/DAY)*DAY-OFFSET;
      await update(test,{startedAt:test.attemptedAt,startAt:start,endAt:start+bidTestDays*DAY,retryAt:0});
      return;
    }
    if(live!==test.before||now>=midnight(test.id)+DAY){
      await update(test,{decision:{at:now,bid:live,reason:'cancelled'}});
      return;
    }
    if(!await update(test,{attemptedAt:now,retryAt:now+3600000}))return;
    const applied=await marketing.setBid({...test,bid:test.after,unchangedSince:test.id});
    if(applied.skipped){
      await update(test,{decision:{at:now,bid:live,reason:'manual'}});
      return;
    }
    const start=Math.ceil((now+OFFSET)/DAY)*DAY-OFFSET;
    await update(test,{startedAt:now,startAt:start,endAt:start+bidTestDays*DAY,retryAt:0});
    return;
  }

  const waiting=test.kind==='first30'&&(test.restoredAt||test.closing?.reason==='waiting');
  const restoredAt=test.restoredAt||test.closing?.at;
  const ownRollback=change=>waiting&&change.bidTestRollback===test.id&&change.bid===test.before;
  const changes=(connection.bidChanges||[]).filter(change=>change.accountId===test.accountId
    && change.campaignId===test.campaignId&&change.sku===test.sku&&change.at>=test.startedAt);
  const manual=changes.some(change=>!ownRollback(change)
    && (change.bid!==test.after || (waiting&&change.at>=restoredAt)));
  // A positive late result can already have been applied before a restart.
  if(test.restoredAt&&test.closing?.reason==='kept'&&live===test.after){
    const recorded=changes.filter(change=>change.at>=restoredAt&&!ownRollback(change));
    if(recorded.length===1&&recorded[0].bid===test.after&&recorded[0].bidTestResume===test.id){
      await update(test,{decision:{...test.closing,at:now},closing:null});
      return;
    }
  }
  if(waiting&&(manual||(live!==test.before&&(test.restoredAt||live!==test.after)))){
    await update(test,{decision:{at:now,bid:live,reason:manual?'manual':'changed'},closing:null});
    return;
  }
  if(!waiting&&live!==test.after){
    const decision=live===test.before&&test.closing
      ? {...test.closing,at:now} : {at:now,bid:live,reason:'changed'};
    await update(test,{decision});
    return;
  }
  if(manual){
    await update(test,{decision:{at:now,bid:live,reason:'manual'}});
    return;
  }
  if(waiting&&!test.restoredAt&&live===test.before){
    // Recover the rollback even if the process stopped before saving the wait status.
    await update(test,{restoredAt,closing:null,retryAt:now+3600000});
    return;
  }
  const days=new Set(connection.confirmedDays);
  const dates={from:iso(test.startAt),to:iso(test.endAt-DAY)};
  const key=dates.from;
  if(confirmed(days,test.startAt,test.endAt)&&!outcomes.has(key)){
    try {
      const [report,priceChanges]=await Promise.all([
        reportFor(now,{...dates,...connection}),
        priceChangesFor(client,test.startAt,test.endAt)
      ]);
      outcomes.set(key,{report,priceChanges});
    } catch(error) {
      if(test.kind!=='first30')throw error;
      console.warn('Kaspi first 30 bid test report:',String(error.message).slice(0,180));
      outcomes.set(key,null);
    }
  }
  const observed=outcomes.get(key);
  const priceChanged=observed?.priceChanges.some(change=>String(change.productId)===String(test.productId));
  const outcome=observed&&!priceChanged ? bidTestOutcome(observed.report,test.productId):null;
  if(test.kind==='first30'&&!outcome&&!priceChanged){
    if(test.restoredAt){
      await update(test,{retryAt:now+3600000});
      return;
    }
    const closing={at:now,bid:test.before,reason:'waiting'};
    if(!await update(test,{closing,retryAt:now+3600000}))return;
    const applied=await marketing.setBid({...test,bid:test.before,unchangedSince:test.endAt,bidTestRollback:test.id});
    if(applied.skipped){
      await update(test,{decision:{at:now,bid:live,reason:'manual'},closing:null});
      return;
    }
    await update(test,{restoredAt:now,closing:null});
    return;
  }
  const bid=capBidWinner(test,outcome);
  const decision={at:now,bid,reason:bid===test.after?'kept':test.kind==='first30'&&priceChanged?'inconclusive':'restored',outcome};
  if(bid!==live){
    if(!await update(test,{closing:decision,retryAt:now+3600000}))return;
    const applied=await marketing.setBid({...test,bid,unchangedSince:test.restoredAt||test.endAt,
      ...(test.restoredAt?{bidTestResume:test.id,ignoreTestRollback:test.id}:{})});
    if(applied.skipped){
      await update(test,{decision:{at:now,bid:live,reason:'manual',outcome},closing:null});
      return;
    }
  }
  await update(test,{decision,closing:null});
}

async function runCapBidTests(settings,connection,now,client) {
  if(!connection.connected||connection.reconnect)return false;
  const outcomes=new Map();
  let checked=false;
  const advance=async test=>{
    try{await advanceCapBidTest(test,connection,now,outcomes,client);}
    catch(error){console.warn('Kaspi cap bid test:',String(error.message).slice(0,180));}
  };
  for(const list of Object.values(settings.kaspiCapBidTests||{})){
    const test=list.at(-1);
    if(test&&!test.decision&&!(test.retryAt>now)&&(!test.startedAt||now>=test.endAt)){checked=true;await advance(test);}
  }
  const day=midnight(now), first=day-bidTestDays*DAY, last=settings.kaspiCapBidRun;
  if(last?.day===day&&(last.done||last.retryAt>now)||!confirmed(new Set(connection.confirmedDays),first,day))return checked;
  await warehouseEdit(latest=>{
    latest.kaspiCapBidRun={day,retryAt:now+3600000};
    return true;
  });
  const dates={from:iso(first),to:iso(day-DAY)};
  const [report,priceChanges]=await Promise.all([
    calculate(now,{...dates,...connection}),readKaspiWeekPriceChanges(client,first,now)
  ]);
  if(report.incomplete)return checked;
  const {entries,campaignsByProduct}=await campaignEntries(report,connection,dates.from,dates.to,settings,now);
  const planned=[];
  await warehouseEdit(latest=>{
    const cap=Number(latest.kaspiWeeklyBidLimit??30);
    for(const row of entries){
      const previous=latestBidTest(latest,row.productId);
      const firstThirty=firstThirtyBidCandidate(row,latest.kaspiCapBidTests?.[row.productId],day===kaspiReportWeek(now).week);
      if(campaignsByProduct.get(row.productId)!==1||hasOpenBidTest(latest,row.productId)
        ||previous?.decision?.at>first||testBlocksProduct(latest.kaspiPriceTests?.[row.productId],now)
        ||latest.kaspiWeeklyPriceDraft?.productId===row.productId||!(firstThirty||Math.round((cap+3)*100)/100!==30&&capBidCandidate(row,cap))
        ||priceChanges.some(change=>change.productId===row.productId)
        ||(connection.bidChanges||[]).some(change=>change.at>=first&&change.accountId===row.accountId
          &&change.campaignId===row.campaignId&&change.sku===row.sku))continue;
      const baseline=bidTestOutcome(report,row.productId);
      if(!baseline)continue;
      const test={id:now,productId:row.productId,accountId:row.accountId,campaignId:row.campaignId,sku:row.sku,
        before:row.metrics.bid,after:firstThirty?30:Math.round((cap+3)*100)/100,...(firstThirty?{kind:'first30'}:{}),price:row.price,baseline,baselineFrom:dates.from,baselineTo:dates.to};
      ((latest.kaspiCapBidTests||={})[row.productId]||=[]).push(test);
      planned.push(test);
    }
    latest.kaspiCapBidRun={day,done:true};
    return true;
  });
  for(const test of planned)await advance(test);
  return checked||planned.length>0;
}

export async function runKaspiWeekly(client, now = Date.now()) {
  const period=kaspiReportWeek(now), {week,from,to}=period;
  const settings = readPayload((await client.query('SELECT payload FROM warehouse_state WHERE id=1')).rows[0] || {payload:{}}).settings || {};
  const previous=settings.kaspiWeeklyReports?.[week];
  const connection = await kaspiMarketingService.state();
  if (connection.connected && !connection.reconnect) await finishTests(settings, connection, now);
  try {
    if(await runCapBidTests(settings,connection,now,client)){
      const current=readPayload((await client.query('SELECT payload FROM warehouse_state WHERE id=1')).rows[0]||{payload:{}}).settings;
      settings.kaspiCapBidTests=current?.kaspiCapBidTests;
    }
  } catch(error){console.warn('Kaspi cap bid automation:',String(error.message).slice(0,180));}
  const monday=midnight(now)===week, dailyReads={};
  try { await runDailyPrice(settings,connection,now,dailyReads); }
  catch(error){console.warn('Kaspi daily price test:',String(error.message).slice(0,180));}
  const oldRun=settings.kaspiWeeklyRun?.week===week && settings.kaspiWeeklyRun.completed;
  if (['done','legacy','missed'].includes(previous?.status) && previous.totals && previous.totals.basis!=='orders') {
    const current=await calculate(now,{from,to,...connection});
    await addComparison(period,now,connection,null,previous);
    await saveReport(period,{totals:current.weeklyTotals,preliminary:current.incomplete
      ||!confirmed(new Set(connection.confirmedDays),week-7*DAY,week)});
    return;
  }
  // A report can catch up after an outage. The existing Monday-only action schedule stays in force.
  if(previous?.totals&&!Array.isArray(previous.weekPriceChanges)){
    const weekPriceChanges=await readKaspiWeekPriceChanges(client,week-7*DAY,week);
    await saveReport(period,{weekPriceChanges});
  }
  if (previous?.status==='done' && !oldRun) {
    await warehouseEdit(latest => {
      if (latest.kaspiWeeklyRun?.week!==week) return false;
      latest.kaspiWeeklyRun={week,completed:true};
      return true;
    });
  }
  if (['done','legacy','missed'].includes(previous?.status) && previous.totals && !previous.comparison) {
    const current=previous.status==='legacy'?await calculate(now,{from,to,...connection}):null;
    await addComparison(period,now,connection,current);
    if(previous.status==='done')return;
  }
  if (previous?.status==='done' || (!monday && previous?.status==='missed' && previous.totals)) return;
  const missing=[];
  const days=new Set(connection.confirmedDays);
  for(let day=week-7*DAY;day<week;day+=DAY)if(!days.has(iso(day)))missing.push(iso(day));
  const blocked=!connection.connected||connection.reconnect?'connection':missing.length?'coverage':'';
  if (blocked || !monday || oldRun) {
    const status=oldRun?'legacy':monday?'waiting':'missed';
    if (previous?.status===status && previous?.reason===blocked && JSON.stringify(previous.missing)===JSON.stringify(missing)
      && (previous.totals || now-previous.updatedAt<3600000)) return;
    await saveReport(period,{status,reason:blocked,missing});
    const report=(monday&&dailyReads.report)||await calculate(now,{from,to,...connection});
    const totals=missing.length===7
      ? {...report.weeklyTotals,spend:null,views:null,clicks:null,orders:null}
      : report.weeklyTotals;
    const legacyTest=oldRun && Object.values(settings.kaspiPriceTests||{}).find(test=>
      test.automatic && !test.daily && kaspiReportWeek(test.startedAt).week===week);
    const observed=oldRun ? observedBids(report,connection,week,week+DAY) : [];
    await saveReport(period,{totals,preliminary:report.incomplete||missing.length>0,observed,
      weekBidChanges:observedBids(report,connection,week-7*DAY,week),
      ...(legacyTest?{priceTest:legacyTest}:{})});
    if(!previous?.comparison)await addComparison(period,now,connection,oldRun?report:null);
    return;
  }

  if (previous?.reason==='finance' && now < week+18*3600000 && now-previous.updatedAt<15*60000) return;
  const report=(monday&&dailyReads.report)||await calculate(now,{from,to,...connection});
  const complete=!report.incomplete;
  if (!complete && now < week + 18*3600000 && settings.kaspiWeeklyRun?.week!==week) {
    await saveReport(period,{
      status:'waiting',reason:'finance',missing:[],totals:report.weeklyTotals,preliminary:true
    });
    if(!previous?.comparison)await addComparison(period,now,connection);
    return;
  }
  if (previous?.status!=='running' || !previous.totals) await saveReport(period,{
    status:'running',reason:'',missing:[],totals:report.weeklyTotals,preliminary:!complete
  });
  const entries=dailyReads.entries?.filter(row=>!testBlocksProduct(settings.kaspiPriceTests?.[row.productId],now))
    || (await campaignEntries(report,connection,from,to,settings,now)).entries;
  let run = settings.kaspiWeeklyRun;
  if (run?.week !== week) {
    run = {week, completed:false, bids:entries.filter(row => row.stock > 0
      && !hasOpenBidTest(settings,row.productId)
      && (latestBidTest(settings,row.productId)?.decision?.reason!=='kept'
        || row.metrics.bid!==latestBidTest(settings,row.productId)?.after
        || row.metrics.profit<0 || row.metrics.score!=null&&row.metrics.score<10)
      && row.metrics.bidProposal?.bid >= 3 && row.metrics.bidProposal.bid !== row.metrics.bid
      && (row.metrics.bidProposal.bid < row.metrics.bid || complete)).map(row => ({
        accountId:row.accountId,campaignId:row.campaignId,sku:row.sku,productId:row.productId,name:row.name,
        before:row.metrics.bid,bid:row.metrics.bidProposal.bid,reason:row.metrics.bidProposal.text
      }))};
    await warehouseEdit(latest => {
      latest.kaspiWeeklyRun = run;
      return true;
    });
  }
  const key=row=>JSON.stringify([row.accountId,row.campaignId,row.sku]);
  const live=new Map(entries.map(row=>[key(row),row.metrics.bid]));
  const receipts=new Map((connection.bidChanges || []).filter(row=>row.weekStart===week).map(row=>[key(row),row]));
  const actions=run.bids.map(row=>({...row,status:'pending'}));
  const plans=entries.map(({productId,sku,metrics,price,stock})=>({
    productId,sku,bid:metrics.bid,score:metrics.score,price,stock,marginFloor:metrics.testProfitFloor,
    priceFloor:metrics.testPriceFloor,cost:metrics.cost,hold:metrics.bidProposal?.text
  }));
  const reportState={status:'running',reason:'',missing:[],totals:report.weeklyTotals,preliminary:!complete,
    priceTest:run.priceTest || null,plans,
    weekBidChanges:observedBids(report,connection,week-7*DAY,week)};
  for (const row of actions) {
    const receipt=receipts.get(key(row));
    if (receipt?.bid===row.bid) Object.assign(row,{status:'applied',at:receipt.at});
  }
  await saveReport(period,{...reportState,actions});
  for (const bid of actions) {
    if (bid.status==='applied') continue;
    if (bid.bid-bid.before>3.00001 || hasOpenBidTest(settings,bid.productId)||live.get(key(bid))!==bid.before) {
      bid.status='skipped';
      continue;
    }
    try {
      const result=await kaspiMarketingService.setBid({...bid,weekStart:week});
      Object.assign(bid,{status:result.skipped?'skipped':'applied',at:Date.now()});
    } catch (error) {
      await saveReport(period,{...reportState,actions,reason:'retry'});
      throw error;
    }
  }
  await saveReport(period,{...reportState,status:'done',actions});
  if(!previous?.comparison)await addComparison(period,now,connection);
  await warehouseEdit(latest => {
    if (latest.kaspiWeeklyRun?.week !== week) return false;
    latest.kaspiWeeklyRun = {week,completed:true};
    return true;
  });
}

export function startKaspiWeeklyLoop() {
  if (!config.writesEnabled || config.storeProfile === 'WB3') return;
  let running = false;
  setInterval(async () => {
    if (running) return;
    running = true;
    let client, locked;
    try {
      client = await pool.connect();
      locked = (await client.query('SELECT pg_try_advisory_lock(730150,6) AS locked')).rows[0]?.locked;
      if (locked) await runKaspiWeekly(client);
    } catch (error) {
      console.warn('Kaspi weekly automation:', String(error.message).slice(0,180));
    } finally {
      if (locked) await client.query('SELECT pg_advisory_unlock(730150,6)').catch(()=>{});
      client?.release();
      running = false;
    }
  },60000).unref();
}
