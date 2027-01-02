import {optedIn, weeklyDecision, mandatoryPricePlan, randomPricePlan, dailyPriceAttempt, oppositePricePlan, priceCycleChoice, priceCycleRetestBlocked} from './kaspi-automation-policy.js';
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
import {readPriceStockHistory} from './kaspi-price-stock-history.js';
import {runKaspiStockGuard,stockGuardBlocked,stockGuardContaminated} from './kaspi-stock-bid-guard.js';

const DAY = 86400000;
const OFFSET = 18000000;
const iso = timestamp => new Date(timestamp + OFFSET).toISOString().slice(0, 10);
const midnight = timestamp => Math.floor((timestamp + OFFSET) / DAY) * DAY - OFFSET;
const confirmed = (days, start, end) => {
  for (let day = start; day < end; day += DAY) if (!days.has(iso(day))) return false;
  return true;
};
const endOfTest = test => (test.weekly ? midnight(test.startedAt) + DAY : test.startedAt) + test.days * DAY;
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

async function checkedBid(bid,now,{legacy=false}={}){
  const settings=readPayload((await pool.query('SELECT payload FROM warehouse_state WHERE id=1')).rows[0]||{payload:{}}).settings||{};
  if(!optedIn(settings,bid)||stockGuardBlocked(settings,bid.productId)||(bid.weekStart&&stockGuardContaminated(settings,bid.productId,bid.weekStart-14*DAY,bid.weekStart))||testBlocksProduct(settings.kaspiPriceTests?.[bid.productId],now)
    ||settings.kaspiWeeklyPriceDraft?.productId===bid.productId||(!legacy&&hasOpenBidTest(settings,bid.productId)))return {ok:true,skipped:true};
  const row=(await kaspiFeedRows()).find(row=>row.productId===bid.productId);
  if(!(row?.stock>0))return {ok:true,skipped:true};
  return kaspiMarketingService.setBid(bid);
}

async function setTestPrice(client, productId, previous, price, expectedCost) {
  const row = (await client.query('SELECT payload FROM warehouse_products WHERE id=$1 FOR UPDATE',[productId])).rows[0];
  if (!row) return false;
  const item = readPayload(row);
  if (expectedCost !== undefined && Number(item.cost) !== expectedCost) return false;
  const currentPrice = Number(item.kaspiPrice) || ((await listKaspiPrices(client)).rows.find(row => row.productId === productId)?.price);
  if (currentPrice === price) return true;
  if (currentPrice !== previous) return false;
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

export function priceTestWindows(test) {
  const exposureStart=midnight(test.fetchedAt||test.startedAt)+DAY;
  const baseline=test.cycleBase?.start??test.deliveryBaseline?.start??midnight(test.startedAt)-test.days*DAY;
  return {baseline,exposureStart,end:exposureStart+test.days*DAY};
}

function storePriceTest(settings,test) {
  (settings.kaspiPriceTests||={})[test.productId]=test;
  const period=kaspiReportWeek(test.startedAt);
  const reports=settings.kaspiWeeklyReports||={};
  const report=reports[period.week]||=period;
  (report.priceTests||=[]).push(test);
}

function savePriceDecision(settings,test,decision) {
  test.decision=decision;
  const report=settings.kaspiWeeklyReports?.[kaspiReportWeek(test.startedAt).week];
  const entry=report?.priceTests?.find(row=>row.startedAt===test.startedAt&&row.productId===test.productId);
  if(entry)entry.decision=decision;
  if(report?.priceTest?.startedAt===test.startedAt&&report.priceTest.productId===test.productId)report.priceTest.decision=decision;
}

// A stock protection interval invalidates any in-flight automatic experiment.
// Keep the current price, do not roll it back or evaluate the distorted results.
export function stopKaspiStockTests(settings,now){
 let changed=false;
 for(const test of Object.values(settings.kaspiPriceTests||{})){
  if(test.automatic&&!test.decision&&!test.stoppedAt&&stockGuardBlocked(settings,test.productId)){
   savePriceDecision(settings,test,{at:now,winner:test.restoredAt?(test.cycleBase?.price??test.before):test.after,applied:false,inconclusive:true,reason:'stock-guard'});
   changed=true;
  }
 }
 for(const list of Object.values(settings.kaspiCapBidTests||{})){
  const test=list.at(-1);
  if(test&&!test.decision&&stockGuardBlocked(settings,test.productId)){
   test.decision={at:now,bid:test.startedAt?test.after:test.before,reason:'stock-guard'};changed=true;
  }
 }
 const run=settings.kaspiWeeklyRun;
 if(Array.isArray(run?.bids)&&!run.completed){
  const bids=run.bids.filter(row=>!stockGuardBlocked(settings,row.productId));
  if(bids.length!==run.bids.length){run.bids=bids;changed=true}
 }
 return changed;
}
// A failed raise and its follow-up share the same original benchmark. The
// decision, price write and new stage are committed in the same transaction.
export async function reconcilePriceCycle(settings,current,outcome,now,{baseline,lower,applyPrice}) {
  const choice=priceCycleChoice(current,outcome,lower);
  if(!choice)return false;
  const from=current.restoredAt?(current.cycleBase?.price??current.before):current.after;
  const {priceTerms,...profit}=outcome;
  let applied=await applyPrice(from,choice.price,choice.reason==='test-opposite-price'?priceTerms?.cost:undefined);
  if(choice.reason==='test-opposite-price'&&applied){
    const {productId,name,accountId,campaignId,days}=current;
    savePriceDecision(settings,current,{at:now,winner:choice.price,applied,...profit,reason:choice.reason});
    storePriceTest(settings,{productId,name,accountId,campaignId,days,before:from,after:choice.price,
      startedAt:now,daily:true,weekly:true,automatic:true,exposureTracked:true,priceTestKind:'opposite',
      cycleBase:{price:current.before,start:baseline,orders:current.selectionOrders}});
  }else{
    let {price,reason}=choice;
    if(reason==='test-opposite-price'){
      // A cost change between planning and the lock can invalidate the lower
      // price. Only try a guarded restore, never overwrite a manual edit.
      price=current.before;
      applied=await applyPrice(from,price);
      reason='net-profit-restored';
    }
    if(applied&&reason==='net-profit-restored'){
      current.retestGuard={price,at:now,cost:priceTerms?.cost,fee:priceTerms?.automationFeeRate,
        orders:current.cycleBase?.orders??current.selectionOrders};
    }
    savePriceDecision(settings,current,{at:now,winner:price,applied,...profit,reason});
  }
  return true;
}

async function finishTests(settings, connection, now, db) {
  let feedStatus;
  for (const test of Object.values(settings.kaspiPriceTests || {})) {
    if (!test.automatic || test.retryAt>now || test.stoppedAt || test.decision || stockGuardBlocked(settings,test.productId)) continue;
    if(test.exposureTracked&&!test.fetchedAt&&optedIn(settings,test)){
      feedStatus ||= await kaspiStockFeedStatus();
      if(feedStatus.lastFetchedAt>test.startedAt&&!feedStatus.missingOffers.some(offer=>String(offer.productId)===test.productId)){
        const fetchedAt=feedStatus.lastFetchedAt;
        await warehouseEdit(latest=>{
          const current=latest.kaspiPriceTests?.[test.productId];
          if(!current||current.startedAt!==test.startedAt||current.decision||current.stoppedAt||!optedIn(latest,current)||stockGuardBlocked(latest,current.productId))return false;
          current.fetchedAt=fetchedAt;
          return true;
        });
      }
      continue;
    }
    const {baseline,exposureStart,end}=priceTestWindows(test);
    if(stockGuardContaminated(settings,test.productId,baseline,end)){
      await warehouseEdit(latest=>{const current=latest.kaspiPriceTests?.[test.productId];if(!current||current.startedAt!==test.startedAt||current.decision)return false;savePriceDecision(latest,current,{at:now,winner:current.after,applied:false,inconclusive:true,reason:'stock-guard-window'});return true});
      continue;
    }
    if(optedIn(settings,test)&&now<end)continue;
    const from=iso(baseline), to=iso(end-DAY);
    const days=new Set(connection.confirmedDays);
    feedStatus ||= await kaspiStockFeedStatus();
    const downloaded=feedStatus.lastFetchedAt>test.startedAt;
    const cycle=!!test.cycleBase||test.priceTestKind==='random'&&test.after>test.before;
    let comparable=optedIn(settings,test)&&downloaded&&connection.accountId===test.accountId
      &&confirmed(days,baseline,baseline+test.days*DAY)&&confirmed(days,exposureStart,end);
    if(cycle&&comparable){
      const id=test.productId, baselineEnd=baseline+test.days*DAY;
      const changes=(await readKaspiWeekPriceChanges(db,baseline,end)).filter(row=>row.productId===id);
      // A recorded change within either measured window invalidates it.
      const changed=changes.some(row=>row.at<baselineEnd||row.at>=exposureStart);
      const previousTests=Object.values(settings.kaspiWeeklyReports||{}).flatMap(report=>[report.priceTest,...(report.priceTests||[])]);
      const oldExperiment=previousTests.some(prior=>prior?.productId===id&&prior.startedAt<baselineEnd
        &&prior.startedAt!==test.deliveryBaseline?.priorStartedAt
        &&(prior.decision?.at||prior.stoppedAt||endOfTest(prior))>baseline);
      comparable=!changed&&!oldExperiment
        &&(await readPriceStockHistory(db,[id],from,iso(baselineEnd),baseline,now,test.days)).has(id)
        &&(await readPriceStockHistory(db,[id],iso(exposureStart),iso(end),exposureStart,now,test.days)).has(id);
    }
    const outcome=comparable
      ?await calculate(now,{from,to,...connection,test:{...test,exposureStartAt:exposureStart,baselineStartAt:baseline}}):null;
    if(!outcome)console.info('KASPI_PRICE_TEST_DATA_ISSUE',JSON.stringify({productId:test.productId,
      sku:test.advertisingSku||null,from,to,reason:comparable?'unresolved-product-profit':'unconfirmed-price-or-comparison-window'}));

    await warehouseEdit(async (latest,client) => {
      const current = latest.kaspiPriceTests?.[test.productId];
      if (!current || current.startedAt !== test.startedAt || current.decision || current.stoppedAt || stockGuardBlocked(latest,current.productId)) return false;
      if (!current.campaignId || !optedIn(latest,current)) {
        savePriceDecision(latest,current,{at:now,winner:current.after,applied:false,inconclusive:true,reason:'automation-disabled'});
        return true;
      }
      if(cycle&&outcome){
        let lower=null;
        if(!current.cycleBase&&!current.crossesDelivery&&Math.round(outcome.after*100)<Math.round(outcome.before*100)){
          const offer=(await kaspiFeedRows(client)).find(row=>row.productId===test.productId&&row.stock>0);
          if(offer)lower=oppositePricePlan(current.before,outcome.priceTerms);
        }
        return reconcilePriceCycle(latest,current,outcome,now,{baseline,lower,
          applyPrice:(previous,price,cost)=>setTestPrice(client,test.productId,previous,price,cost)});
      }
      if(!outcome&&current.restoredAt&&now<end+7*DAY){
        current.retryAt=now+6*3600000;
        return true;
      }
      const base=current.cycleBase?.price??test.before;
      const previous = current.restoredAt ? base : test.after;
      // Mandatory tests stay at the baseline margin while the all-traffic
      // source is unavailable. No automatic raise or rollback on ad clicks.
      const winner = current.mandatory ? test.after : outcome?.after > outcome?.before ? test.after : base;
      const applied = await setTestPrice(client,test.productId,previous,winner);
      if (outcome || !applied || now >= end + 7 * DAY) {
        if(cycle&&!outcome&&applied)current.nextPriceTestAt=(current.restoredAt||now)+15*DAY;
        const {priceTerms,...profit}=outcome||{};
        savePriceDecision(latest,current,{at:now, winner, applied, inconclusive:!outcome, ...profit,
          ...(current.mandatory?{reason:'waiting-all-traffic-conversion'}:{})});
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

const WEEKLY_FINAL = ['done','legacy','missed'];
const WEEKLY_RETRY_MIN = [5,15,30,60];
const weeklyDeadline = week => week + DAY + 18*3600000; // Tuesday 18:00 Almaty.

export function kaspiWeeklyAttemptState(week, now, previous, providerRetryAt) {
  if (WEEKLY_FINAL.includes(previous?.status)) return {status:'finished'};
  const endsAt=weeklyDeadline(week);
  if (now>=endsAt) return {status:'expired'};
  if (providerRetryAt===undefined) {
    return previous?.retryAt>now ? {status:'backoff'} : {status:'ready'};
  }
  const retryAttempts=(previous?.retryAttempts||0)+1;
  const wait=WEEKLY_RETRY_MIN[Math.min(retryAttempts-1,WEEKLY_RETRY_MIN.length-1)]*60000;
  const retryAt=Math.min(endsAt,Math.max(now+wait,Number(providerRetryAt)||0));
  return {status:'running',reason:'retry',retryAttempts,retryAt};
}

async function saveReport(period, patch, {unfinishedOnly=false, skipCache=false}={}) {
  if(!skipCache)await ensureCache();
  const changed=await warehouseEdit(async (settings,client) => {
    const history=settings.kaspiWeeklyReports || {};
    const old=history[period.week] || {};
    if(unfinishedOnly&&WEEKLY_FINAL.includes(old.status))return false;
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
    hasPriceTest:Boolean(patch.priceTest), retryAttempts:patch.retryAttempts, retryAt:patch.retryAt,
    plannedBids:patch.plans?.filter(row=>row.plannedBid!==row.bid).length,
    blockedProducts:patch.plans?.filter(row=>row.delta===null).length
  }));
  if(changed&&patch.status&&['waiting','done','missed'].includes(patch.status)){
    for(const [scope,issues] of [['current',patch.totals?.automationIssues],['comparison',patch.decisionComparisonIssues]]){
      if(issues&&(issues.globalReasons.length||issues.unmatchedAds>0)){
        console.warn('KASPI_WEEKLY_DATA_ISSUE',JSON.stringify({from:period.from,to:period.to,scope,status:patch.status,
          globalReasons:issues.globalReasons,unmatchedAds:issues.unmatchedAds,
          unmatchedAdRows:issues.unmatchedAdRows.slice(0,30).map(({sku,date,amount,campaign})=>({sku,date,amount,campaign})),
          unmatchedRowCount:issues.unmatchedAdRows.length}));
      }
    }
    if(patch.plans){
      const holds=patch.plans.filter(row=>row.delta===null);
      if(holds.length)console.warn('KASPI_WEEKLY_PRODUCT_HOLDS',JSON.stringify({from:period.from,to:period.to,
        count:holds.length,byReason:Object.fromEntries([...new Set(holds.map(row=>row.reason))].map(reason=>[reason,holds.filter(row=>row.reason===reason).length])),
        products:holds.slice(0,100).map(({sku,reason})=>({sku,reason}))}));
    }
  }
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
  for (const campaign of report.allCampaigns) {
    for (const row of campaign.products.values()) if (row.productId) campaignsByProduct.set(row.productId,(campaignsByProduct.get(row.productId)||0)+1);
  }
  for (const campaign of report.campaigns) {
    const [accountId,campaignId] = campaign.key.split(':');
    if (accountId !== connection.accountId || !/^\d+$/.test(campaignId)) continue;
    if(!optedIn(settings,{accountId,campaignId})) continue;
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

const mandatoryAlreadyTested=test=>Boolean(test?.mandatory&&!['stock-guard','stock-guard-window'].includes(test.decision?.reason));
function dailyRun(settings,kind) {
  const saved=settings.kaspiDailyPriceRun;
  return saved?.[kind]??(kind==='mandatory'&&saved?.day&&!('mandatory' in saved)&&!('random' in saved)?saved:null);
}

export function dailySlotTaken(settings,now,kind) {
  const day=iso(now);
  const done=type=>dailyRun(settings,type)?.day===day&&dailyRun(settings,type).done;
  return Boolean((kind?done(kind):done('mandatory')||done('random')) ||
    Object.values(settings.kaspiPriceTests||{}).some(t=>t?.startedAt && (t.automatic||t.weekly)
      && iso(t.startedAt)===day && (!kind||kind===(t.priceTestKind??'mandatory'))));
}

function saveDailyRun(settings,kind,run) {
  const previous=settings.kaspiDailyPriceRun;
  settings.kaspiDailyPriceRun={
    day:run.day,
    ...(previous?.day===run.day?{mandatory:dailyRun(settings,'mandatory'),random:dailyRun(settings,'random')}:{}),
    [kind]:run
  };
}

function hasCurrentWeeklyBid(settings,id,now){
  const week=kaspiReportWeek(now).week;
  return (settings.kaspiWeeklyRun?.week===week&&settings.kaspiWeeklyRun.bids?.some(row=>row.productId===id))
    ||settings.kaspiWeeklyReports?.[week]?.actions?.some(row=>row.productId===id&&row.status==='applied');
}
export async function startDailyTest(settings,price,accountId,now,applyPrice) {
  const id=price.productId;
  if(stockGuardBlocked(settings,id)||stockGuardContaminated(settings,id,midnight(now)-28*DAY,midnight(now))||dailySlotTaken(settings,now,price.priceTestKind)||testBlocksProduct(settings.kaspiPriceTests?.[id],now)
    ||hasOpenBidTest(settings,id)||hasCurrentWeeklyBid(settings,id,now)||settings.kaspiWeeklyPriceDraft?.productId===id
    ||(price.campaignId && !optedIn(settings,{accountId,campaignId:price.campaignId}))||!await applyPrice())return null;
  const test={productId:id,name:price.name,before:price.price,after:price.nextPrice??price.metrics.testPriceFloor,
    days:14,startedAt:now,...(price.minProfit?{mandatory:true,priceTestKind:'mandatory'}:price.priceTestKind?{priceTestKind:price.priceTestKind}:{}),daily:true,weekly:true,automatic:true,accountId,...(price.campaignId?{campaignId:price.campaignId,exposureTracked:true}:{})};
  if(Number.isSafeInteger(price.orderCount))test.selectionOrders=price.orderCount;
  if(price.advertisingSku)test.advertisingSku=String(price.advertisingSku);
  if(price.crossesDelivery){
    test.crossesDelivery=true;
    const prior=settings.kaspiPriceTests?.[id];
    if(prior?.before<999&&prior.after===999&&prior.fetchedAt&&prior.days===test.days
      &&prior.decision?.reason==='net-profit-kept'&&prior.decision.applied){
      const window=priceTestWindows(prior);
      // Use the already measured 999 period only while the rolling baseline
      // still overlaps that experiment. A later price edit is still checked.
      if(window.end<=midnight(now)&&midnight(now)-test.days*DAY<prior.decision.at){
        test.deliveryBaseline={start:window.exposureStart,priorStartedAt:prior.startedAt};
      }
    }
  }
  storePriceTest(settings,test);
  return test;
}

export async function samplePriceStock(db,now) {
  const day=iso(now), mask=1<<new Date(now+OFFSET).getUTCHours();
  const status=await kaspiStockFeedStatus();
  if(!status.ready||status.lastFetchedAt<now-DAY)return false;
  const missing=new Set(status.missingOffers.map(row=>String(row.productId)));
  const ids=[...new Set((await kaspiFeedRows(db)).filter(row=>row.stock>0&&!missing.has(row.productId)).map(row=>row.productId))];
  await db.query(`INSERT INTO kaspi_price_test_stock_days(day,product_ids,hours) VALUES($1,$2,$3)
    ON CONFLICT(day) DO UPDATE SET hours=kaspi_price_test_stock_days.hours | EXCLUDED.hours,product_ids=ARRAY(
      SELECT id FROM unnest(kaspi_price_test_stock_days.product_ids) AS id
      WHERE id=ANY(EXCLUDED.product_ids)
    )`,[day,ids,mask]);
  await db.query('DELETE FROM kaspi_price_test_stock_days WHERE day<$1::date',[iso(midnight(now)-35*DAY)]);
  return true;
}
// Marketing uses the product-code SKU, while the price feed uses the seller SKU.
// The report already resolves the exact confirmed alias/manual link by campaign.
// Never infer a product from its name or choose between multiple price offers.
export function resolveDailyPriceOffer(row,campaign,feed,missing){
  const sku=String(row.sku||'');
  if(!sku)return {reason:'empty-ad-sku'};
  const recorded=[...(campaign?.products?.values()||[])].filter(entry=>String(entry.sku)===sku);
  const ids=new Set(recorded.map(entry=>entry.productId||''));
  if(recorded.length&&(ids.size!==1||ids.has('')))return {reason:'unlinked-or-conflicting-ad-sku'};
  const id=recorded.length?[...ids][0]:null;
  const exact=feed.filter(offer=>offer.sku===sku);
  if(exact.length>1||id&&exact.some(offer=>offer.productId!==id))return {reason:'conflicting-seller-sku'};
  const offers=exact.length?exact:id?feed.filter(offer=>offer.productId===id):[];
  if(offers.length!==1)return {reason:offers.length?'multiple-seller-offers':'no-seller-offer'};
  const offer=offers[0];
  if(missing.has(offer.sku))return {reason:'offer-missing-in-feed'};
  if(!(offer.stock>0))return {reason:'no-stock'};
  return {offer};
}

export function pickDailyPriceCandidates({entries, inStock, orderCounts, mandatory, random, choose=Math.random, onSkip=()=>{},mandatoryExcluded=new Set()}){
  const discounts=[], experiments=[];
  for(const row of entries){
    const orders=orderCounts.get(row.productId)??0;
    if(orders<4){
      if(mandatory){
        if(mandatoryExcluded.has(row.productId))onSkip(row,'mandatory-already-tested',orders);
        else {
          const plan=mandatoryPricePlan(row,orders,inStock.has(row.productId)?28:0,reason=>onSkip(row,reason,orders));
          if(plan)discounts.push({...plan,priceTestKind:'mandatory'});
        }
      }
      if(random)onSkip(row,'random-fewer-than-four-orders',orders);
    }else {
      if(mandatory)onSkip(row,'mandatory-four-or-more-orders',orders);
      if(random){
        const plan=randomPricePlan(row,orders,reason=>onSkip(row,reason,orders));
        if(plan) experiments.push(plan);
      }
    }
  }
  discounts.sort((a,b)=>a.orderCount-b.orderCount||a.productId.localeCompare(b.productId));
  return {mandatory:discounts[0],random:experiments[Math.floor(choose()*experiments.length)]};
}

async function runDailyPrice(settings,connection,now,db) {
  const day=iso(now),start=midnight(now),from=iso(start-28*DAY),to=iso(start-DAY);
  if(!connection.connected||connection.reconnect)return;
  const campaignIds=Object.entries(settings.kaspiAutomationCampaigns||{}).filter(([key,on])=>
    on===true&&key.startsWith(connection.accountId+':')&&/^\d+$/.test(key.split(':')[1])).map(([key])=>key.split(':')[1]);
  if(!campaignIds.length)return;
  const waiting=(latest,kind)=>dailySlotTaken(latest,now,kind)
    ||(dailyRun(latest,kind)?.day===day&&dailyRun(latest,kind).retryAt>now);
  const ready=['mandatory','random'].filter(kind=>!waiting(settings,kind)
    &&(kind==='mandatory'||connection.confirmedDays.includes(to)));
  if(!ready.length)return;
  const claimed=[];
  // Save each attempt before doing I/O, including history checks. Nothing is
  // marked done on error. A restart can resume each lane independently.
  if(!await warehouseEdit(latest=>{
    for(const kind of ready)if(!waiting(latest,kind)){
      saveDailyRun(latest,kind,dailyPriceAttempt(day,dailyRun(latest,kind),now));
      claimed.push(kind);
    }
    return claimed.length>0;
  }))return;

  const pending=reason=>console.info('KASPI_DAILY_PRICE',JSON.stringify({day,status:'waiting',kinds:claimed,reason}));
  try{
    const feedStatus=await kaspiStockFeedStatus();
    if(!feedStatus.ready||feedStatus.lastFetchedAt<now-DAY)return pending('price-feed');
    const report=await calculate(now,{from,to,...connection,priceOrderHistory:true});
    if(!report.priceOrderCounts)return pending('orders-28-days');
    const [feed,prices]=await Promise.all([kaspiFeedRows(),listKaspiPrices()]);
    const missing=new Set(feedStatus.missingOffers.map(row=>row.sku));
    const skips=[];
    const skip=(row,reason,orders)=>skips.push({sku:row.advertisingSku||row.sku,productId:row.productId||null,campaignId:row.campaignId,reason,...(Number.isFinite(orders)?{orders}:{} )});
    const logSkips=()=>{
      const counts={};
      for(const row of skips)counts[row.reason]=(counts[row.reason]||0)+1;
      console.info('KASPI_DAILY_PRICE_DIAGNOSTICS',JSON.stringify({day,kinds:claimed,counts}));
      for(let i=0;i<skips.length;i+=25)console.info('KASPI_DAILY_PRICE_SKIPS',JSON.stringify({day,rows:skips.slice(i,i+25)}));
    };
    const priced=new Map(prices.rows.map(row=>[row.productId,row.price]));
    const byProduct=new Map(), historical=new Map();
    for(const campaign of report.allCampaigns){
      for(const row of campaign.products.values())if(row.productId){
        if(!historical.has(row.productId))historical.set(row.productId,new Set());
        historical.get(row.productId).add(campaign.key);
      }
    }
    // Exactly one bounded Marketing read per opted-in campaign for the same
    // 28 completed days as orders. No Kaspi Pay or overall click dependency.
    for(const campaignId of campaignIds){
      const stats=await kaspiMarketingService.products({accountId:connection.accountId,campaignId,from,to});
      const campaign=report.allCampaigns.find(value=>value.key===connection.accountId+':'+campaignId);
      for(const row of stats.products){
        const {offer,reason}=resolveDailyPriceOffer(row,campaign,feed,missing);
        if(!offer){skip({...row,campaignId},reason);continue;}
        const id=offer.productId, group=byProduct.get(id)||[];
        group.push({...offer,advertisingSku:String(row.sku),campaignId,price:priced.get(id),metrics:{...row,...report.priceTerms(id)}});
        byProduct.set(id,group);
      }
    }
    const blocked=(latest,id)=>stockGuardBlocked(latest,id)||stockGuardContaminated(latest,id,start-28*DAY,start)||testBlocksProduct(latest.kaspiPriceTests?.[id],now)
      ||hasOpenBidTest(latest,id)||hasCurrentWeeklyBid(latest,id,now)||latest.kaspiWeeklyPriceDraft?.productId===id;
    const canRetest=(latest,row)=>{
      const prior=latest.kaspiPriceTests?.[row.productId];
      return !(prior?.nextPriceTestAt>now)&&!priceCycleRetestBlocked(prior,row,report.priceOrderCounts.get(row.productId)??0,start-28*DAY);
    };
    const entries=[];
    for(const group of byProduct.values()){
      if(group.length!==1){for(const row of group)skip(row,'multiple-ad-offers');continue;}
      const row=group[0],id=row.productId,orders=report.priceOrderCounts.get(id)??0;
      const reason=stockGuardBlocked(settings,id)?'stock-guard':stockGuardContaminated(settings,id,start-28*DAY,start)?'stock-guard-window':blocked(settings,id)?'active-test-or-weekly-bid':!canRetest(settings,row)?'retest-guard'
        :[...(historical.get(id)||[])].some(key=>key!==connection.accountId+':'+row.campaignId)?'multiple-historical-campaigns':null;
      if(reason){skip(row,reason,orders);continue;}
      entries.push(row);
    }
    const low=entries.filter(row=>(report.priceOrderCounts.get(row.productId)??0)<4
      &&!mandatoryAlreadyTested(settings.kaspiPriceTests?.[row.productId]));
    const inStock=claimed.includes('mandatory')?await readPriceStockHistory(db,low.map(row=>row.productId),from,day,start,now):new Set();
    const plans=pickDailyPriceCandidates({entries,inStock,orderCounts:report.priceOrderCounts,
      mandatory:claimed.includes('mandatory'),random:claimed.includes('random'),onSkip:skip,
      mandatoryExcluded:new Set(entries.filter(row=>mandatoryAlreadyTested(settings.kaspiPriceTests?.[row.productId])).map(row=>row.productId))});
    logSkips();

    for(const kind of claimed){
      const price=plans[kind];
      let started;
      const saved=await warehouseEdit(async (latest,client)=>{
        if(iso(Date.now())!==day||dailySlotTaken(latest,now,kind))return false;
        if(!Object.entries(latest.kaspiAutomationCampaigns||{}).some(([key,on])=>on===true&&key.startsWith(connection.accountId+':')))return false;
        if(price){
          const id=price.productId;
          if(blocked(latest,id)||!canRetest(latest,price)||(kind==='mandatory'&&mandatoryAlreadyTested(latest.kaspiPriceTests?.[id])))return false;
          started=await startDailyTest(latest,price,connection.accountId,now,async ()=>{
            const available=(await kaspiFeedRows(client)).find(row=>row.productId===id&&row.sku===price.sku);
            return available?.stock>0&&setTestPrice(client,id,price.price,price.nextPrice,price.metrics.cost);
          });
          if(!started)return false;
        }
        saveDailyRun(latest,kind,{day,done:true,productId:started?.productId??null});
        return true;
      });
      if(saved&&started)(settings.kaspiPriceTests||={})[started.productId]=started;
      console.info('KASPI_DAILY_PRICE',JSON.stringify({day,kind,status:!saved?'retry':started?'started':'no-candidate',
        ...(kind==='mandatory'?{lowDemand:low.length,stockVerified:inStock.size}:{}),
        ...(started?{productId:started.productId,before:started.before,after:started.after}:{})}));
    }
  }catch(error){
    if(Number(error.retryAt)>now)await warehouseEdit(latest=>{
      for(const kind of claimed){
        const run=dailyRun(latest,kind);
        if(run?.day===day&&!run.done)saveDailyRun(latest,kind,{...run,retryAt:Math.max(run.retryAt,error.retryAt)});
      }
      return true;
    });
    pending('technical');
    throw error;
  }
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
    && !history?.some(test=>test.kind==='first30'&&test.startedAt&&!['stock-guard','stock-guard-window'].includes(test.decision?.reason));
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

export function bidTestOutcome(report,productId,sku) {
  if(report.automationIncomplete??report.incomplete)return null;
  if(sku&&report.automationIssues?.unmatchedAdRows?.some(row=>String(row.sku)===String(sku)))return null;
  const row=report.weeklyTotals.products.find(row=>String(row.productId)===String(productId));
  if(!row)return {profit:0,orders:0,adOrders:0,clicks:0};
  if(!Number.isFinite(row.profit)||!Number.isFinite(row.orderCount))return null;
  return {profit:row.profit,orders:row.orderCount,adOrders:row.orders??null,clicks:row.clicks??null};
}

async function advanceCapBidTest(test,connection,now,outcomes,client) {
  if(test.retryAt>now||connection.accountId!==test.accountId)return;
  if(test.startedAt&&now<test.endAt)return;
  const today=iso(now);
  const {products}=await kaspiMarketingService.products({
    accountId:test.accountId,campaignId:test.campaignId,from:today,to:today
  });
  const live=products.find(row=>row.sku===test.sku)?.bid;
  if(!Number.isFinite(live)){
    await updateCapBidTest(test,{retryAt:now+3600000});
    return;
  }

  if(!test.startedAt){
    if(live===test.after&&test.attemptedAt){
      const start= Math.ceil((test.attemptedAt+OFFSET)/DAY)*DAY-OFFSET;
      await updateCapBidTest(test,{startedAt:test.attemptedAt,startAt:start,endAt:start+bidTestDays*DAY,retryAt:0});
      return;
    }
    if(live!==test.before||now>=midnight(test.id)+DAY){
      await updateCapBidTest(test,{decision:{at:now,bid:live,reason:'cancelled'}});
      return;
    }
    if(!await updateCapBidTest(test,{attemptedAt:now,retryAt:now+3600000}))return;
    const applied=await kaspiMarketingService.setBid({...test,bid:test.after,unchangedSince:test.id});
    if(applied.skipped){
      await updateCapBidTest(test,{decision:{at:now,bid:live,reason:'manual'}});
      return;
    }
    const start=Math.ceil((now+OFFSET)/DAY)*DAY-OFFSET;
    await updateCapBidTest(test,{startedAt:now,startAt:start,endAt:start+bidTestDays*DAY,retryAt:0});
    return;
  }

  if(live!==test.after){
    const decision=live===test.before&&test.closing
      ? {...test.closing,at:now} : {at:now,bid:live,reason:'changed'};
    await updateCapBidTest(test,{decision});
    return;
  }
  const changes=connection.bidChanges||[];
  if(changes.some(change=>change.accountId===test.accountId&&change.campaignId===test.campaignId
    && change.sku===test.sku&&change.at>=test.startedAt&&change.bid!==test.after)){
    await updateCapBidTest(test,{decision:{at:now,bid:live,reason:'manual'}});
    return;
  }
  const days=new Set(connection.confirmedDays);
  const dates={from:iso(test.startAt),to:iso(test.endAt-DAY)};
  const key=dates.from;
  if(confirmed(days,test.startAt,test.endAt)&&!outcomes.has(key)){
    const [report,priceChanges]=await Promise.all([
      calculate(now,{...dates,...connection}),
      readKaspiWeekPriceChanges(client,test.startAt,test.endAt)
    ]);
    outcomes.set(key,{report,priceChanges});
  }
  const observed=outcomes.get(key);
  const outcome=observed&&!observed.priceChanges.some(change=>change.productId===test.productId)
    ? bidTestOutcome(observed.report,test.productId,test.sku):null;
  if(!outcome)console.info('KASPI_CAP_TEST_DATA_ISSUE',JSON.stringify({productId:test.productId,sku:test.sku,from:dates.from,to:dates.to,
    reason:!observed?'missing-confirmed-days':observed.priceChanges.some(change=>change.productId===test.productId)?'price-changed':'unresolved-product-profit',
    globalReasons:observed?.report.automationIssues?.globalReasons||[]}));
  const bid=capBidWinner(test,outcome);
  const decision={at:now,bid,reason:bid===test.after?'kept':'restored',outcome};
  if(bid!==live){
    if(!await updateCapBidTest(test,{closing:decision,retryAt:now+3600000}))return;
    const applied=await checkedBid({...test,bid,unchangedSince:test.endAt},now,{legacy:true});
    if(applied.skipped){
      await updateCapBidTest(test,{decision:{at:now,bid:live,reason:'manual',outcome}});
      return;
    }
  }
  await updateCapBidTest(test,{decision,closing:null});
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
    if(!test||test.decision||stockGuardBlocked(settings,test.productId))continue;
    if(stockGuardContaminated(settings,test.productId,midnight(test.startedAt||now)-14*DAY,now)){
      checked=true;await updateCapBidTest(test,{decision:{at:now,bid:test.startedAt?test.after:test.before,reason:'stock-guard-window'}});continue;
    }
    if(!test.startedAt||!optedIn(settings,test)){
      checked=true;
      await updateCapBidTest(test,{decision:{at:now,bid:test.startedAt?test.after:test.before,reason:'automation-disabled'}});
    }else if(!(test.retryAt>now)&&now>=test.endAt){checked=true;await advance(test);}
  }
  return checked;
}

export async function runKaspiWeekly(client, now = Date.now()) {
  const period=kaspiReportWeek(now), {week}=period;
  let settings = readPayload((await client.query('SELECT payload FROM warehouse_state WHERE id=1')).rows[0] || {payload:{}}).settings || {};
  const previous=settings.kaspiWeeklyReports?.[week];
  let connection;
  try {
    connection=await kaspiMarketingService.state();
  } catch(error) {
    await recordWeeklyFailure(period,now,previous,error);
    throw error;
  }
  try{
    await runKaspiStockGuard({db:client,settings,connection,now,edit:warehouseEdit,marketing:kaspiMarketingService,stopTests:stopKaspiStockTests});
    settings=readPayload((await client.query('SELECT payload FROM warehouse_state WHERE id=1')).rows[0]||{payload:{}}).settings||{};
  }catch(error){
    // Never optimize prices or bids if this cycle could not establish the guard.
    console.warn('KASPI_STOCK_GUARD_ERROR',String(error.message).slice(0,180));
    return;
  }
  if(connection.connected&&!connection.reconnect){
    try {await finishTests(settings,connection,now,client);
      settings.kaspiPriceTests=readPayload((await client.query('SELECT payload FROM warehouse_state WHERE id=1')).rows[0]||{payload:{}}).settings?.kaspiPriceTests;}
    catch(error){console.warn('Kaspi price test reconciliation:',String(error.message).slice(0,180));}
  }
  try {
    if(await runCapBidTests(settings,connection,now,client)){
      const current=readPayload((await client.query('SELECT payload FROM warehouse_state WHERE id=1')).rows[0]||{payload:{}}).settings;
      settings.kaspiCapBidTests=current?.kaspiCapBidTests;
    }
  } catch(error){console.warn('Kaspi cap bid automation:',String(error.message).slice(0,180));}
  const monday=midnight(now)===week;
  try { if(!monday||previous?.status==='done')await runDailyPrice(settings,connection,now,client); }
  catch(error){console.warn('Kaspi daily price test:',String(error.message).slice(0,180));}
  if(kaspiWeeklyAttemptState(week,now,previous).status==='backoff')return;
  try {
    await runWeeklyReport(client,now,period,settings,previous,connection);
  } catch(error) {
    await recordWeeklyFailure(period,now,previous,error);
    throw error;
  }
}

async function recordWeeklyFailure(period,now,previous,error) {
  if(kaspiWeeklyAttemptState(period.week,now,previous).status!=='ready')return;
  const failure=kaspiWeeklyAttemptState(period.week,now,previous,error?.retryAt??0);
  await saveReport(period,failure,{unfinishedOnly:true,skipCache:true});
}

// Keep reporting completeness distinct from the safety of each product's
// decision. Preserve the existing stock, price, experiment and campaign guards.
export function buildWeeklyBidPlans({entries,campaignsByProduct,report,comparison,feed,priceChanges,settings,now}){
  const productMap=result=>new Map((result?.weeklyTotals.products||[]).map(row=>[String(row.productId),row]));
  const before=productMap(comparison),after=productMap(report);
  return entries.filter(row=>campaignsByProduct.get(row.productId)===1).map(row=>{
    const {productId,sku,accountId,campaignId,metrics,stock,price}=row;
    const previous=before.get(productId),current=after.get(productId);
    const profitBefore=previous?.automationProfit,profitAfter=current?.automationProfit;
    const week=kaspiReportWeek(now).week;
    const hold=stockGuardBlocked(settings,productId)?'Защита запаса 7 дней':stockGuardContaminated(settings,productId,week-14*DAY,week)?'Период защиты запаса: сравнение недостоверно':report.automationIncomplete?report.automationIssues.globalReasons.join('; ')
      :!comparison?'Нет подтверждённых данных предыдущей недели'
      :comparison.automationIncomplete?comparison.automationIssues.globalReasons.join('; ')
      :current?.automationHold||previous?.automationHold
      ||(!Number.isFinite(profitBefore)||!Number.isFinite(profitAfter)?'Нет подтверждённой прибыли товара за обе недели'
      :!feed?.ready||!(feed.lastFetchedAt>=now-DAY)?'Остатки Kaspi не подтверждены'
      :!(stock>0)?'Нет остатка в продаже'
      :feed.missingOffers.some(offer=>String(offer.productId)===productId)?'Товар отсутствует в выгрузке остатков'
      :hasOpenBidTest(settings,productId)?'Активен тест ставки'
      :settings.kaspiWeeklyPriceDraft?.productId===productId?'Есть черновик изменения цены'
      :priceChanges.some(change=>String(change.productId)===productId)?'Цена менялась в сравнительном периоде':null);
    const verdict=weeklyDecision(hold?null:profitBefore,hold?null:profitAfter,metrics.bid);
    const reason=hold||verdict.reason;
    return {productId,sku,accountId,campaignId,bid:metrics.bid,plannedBid:verdict.bid,profitBefore,profitAfter,delta:verdict.delta,
      hold:reason,reason,red:profitAfter<0,score:metrics.score,stock,price,name:row.name};
  });
}

async function runWeeklyReport(client,now,period,settings,previous,connection) {
  const {week,from,to}=period;
  const canRun=kaspiWeeklyAttemptState(week,now,previous).status==='ready';
  const oldRun=settings.kaspiWeeklyRun?.week===week && settings.kaspiWeeklyRun.completed;
  if (['done','legacy','missed'].includes(previous?.status) && previous.totals && previous.totals.basis!=='orders') {
    const current=await calculate(now,{from,to,...connection});
    await addComparison(period,now,connection,null,previous);
    await saveReport(period,{totals:current.weeklyTotals,preliminary:current.incomplete
      ||!confirmed(new Set(connection.confirmedDays),week-7*DAY,week)});
    return;
  }
  // Reports can catch up later, but automatic bid writes have a bounded recovery window.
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
  if (previous?.status==='done' || (previous?.status==='missed' && previous.totals)) return;
  const missing=[];
  const days=new Set(connection.confirmedDays);
  for(let day=week-7*DAY;day<week;day+=DAY)if(!days.has(iso(day)))missing.push(iso(day));
  const blocked=!connection.connected||connection.reconnect?'connection':missing.length?'coverage':'';
  if (blocked || !canRun || oldRun) {
    const status=oldRun?'legacy':canRun?'waiting':'missed';
    const reason=blocked || (!canRun&&previous?.retryAttempts ? 'retry-expired' : '');
    if (previous?.status===status && previous?.reason===reason && JSON.stringify(previous.missing)===JSON.stringify(missing)
      && (previous.totals || now-previous.updatedAt<3600000)) return;
    await saveReport(period,{status,reason,missing,retryAt:null});
    const report=await calculate(now,{from,to,...connection});
    const totals=missing.length===7
      ? {...report.weeklyTotals,spend:null,views:null,clicks:null,orders:null}
      : report.weeklyTotals;
    const legacyTest=oldRun && Object.values(settings.kaspiPriceTests||{}).find(test=>
      test.automatic && !test.daily && kaspiReportWeek(test.startedAt).week===week);
    const observed=oldRun ? observedBids(report,connection,week,week+DAY) : [];
    await saveReport(period,{status,reason,missing,retryAt:null,totals,preliminary:report.incomplete||missing.length>0,observed,
      weekBidChanges:observedBids(report,connection,week-7*DAY,week),
      ...(legacyTest?{priceTest:legacyTest}:{})});
    if(!previous?.comparison)await addComparison(period,now,connection,oldRun?report:null);
    return;
  }

  if (previous?.reason==='finance' && now < week+18*3600000 && now-previous.updatedAt<15*60000) return;
  const report=await calculate(now,{from,to,...connection});
  const complete=!report.automationIncomplete;
  if (!complete && now < week + 18*3600000 && settings.kaspiWeeklyRun?.week!==week) {
    await saveReport(period,{
      status:'waiting',reason:'finance',missing:[],retryAt:null,totals:report.weeklyTotals,preliminary:true
    });
    if(!previous?.comparison)await addComparison(period,now,connection);
    return;
  }
  if (previous?.status!=='running' || !previous.totals) await saveReport(period,{
    status:'running',reason:'',missing:[],totals:report.weeklyTotals,preliminary:report.incomplete
  });
  const {entries,campaignsByProduct}=await campaignEntries(report,connection,from,to,settings,now);
  const comparison=confirmed(days,week-14*DAY,week-7*DAY)&&complete && entries.length
    ?await calculate(now,{from:iso(week-14*DAY),to:iso(week-8*DAY),...connection}):null;
  const feed=entries.length?await kaspiStockFeedStatus():null;
  const priceChanges=comparison?await readKaspiWeekPriceChanges(client,week-14*DAY,now):[];
  const plans=buildWeeklyBidPlans({entries,campaignsByProduct,report,comparison,feed,priceChanges,settings,now});
  let run=settings.kaspiWeeklyRun;
  if(run?.week!==week || run.version!==2){
    run={week,version:2,completed:false,bids:plans.filter(row=>row.plannedBid!==row.bid).map(row=>({
      accountId:row.accountId,campaignId:row.campaignId,sku:row.sku,productId:row.productId,name:row.name,
      before:row.bid,bid:row.plannedBid,reason:row.hold
    }))};
    if(!await warehouseEdit(latest=>{
      latest.kaspiWeeklyRun=run;
      return true;
    }))return;
  }
  const key=row=>JSON.stringify([row.accountId,row.campaignId,row.sku]);
  const live=new Map(plans.map(row=>[key(row),row.bid]));
  const receipts=new Map((connection.bidChanges || []).filter(row=>row.weekStart===week).map(row=>[key(row),row]));
  const actions=run.bids.map(row=>({...row,status:'pending'}));
  const reportState={status:'running',reason:'',missing:[],totals:report.weeklyTotals,preliminary:report.incomplete,
    priceTest:run.priceTest || null,plans,decisionComparisonIssues:comparison?.automationIssues||null,
    weekBidChanges:observedBids(report,connection,week-7*DAY,week)};
  for (const row of actions) {
    const receipt=receipts.get(key(row));
    if (receipt?.bid===row.bid) Object.assign(row,{status:'applied',at:receipt.at});
  }
  await saveReport(period,{...reportState,actions});
  for (const bid of actions) {
    if (bid.status==='applied') continue;
    if(Date.now()>=weeklyDeadline(week))return;
    if (Math.abs(bid.bid-bid.before)>3.00001 || live.get(key(bid))!==bid.before) {
      bid.status='skipped';
      continue;
    }
    try {
      const result=await checkedBid({...bid,weekStart:week},now);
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
  let running = false, stockHour=0;
  setInterval(async () => {
    if (running) return;
    running = true;
    let client, locked;
    try {
      client = await pool.connect();
      locked = (await client.query('SELECT pg_try_advisory_lock(730150,6) AS locked')).rows[0]?.locked;
      if(locked){
        const now=Date.now(),hour=Math.floor(now/3600000);
        if(stockHour!==hour){
          try {await samplePriceStock(client,now);}
          catch(error) {console.warn('Kaspi price stock observation:',String(error.message).slice(0,180));}
          stockHour=hour;
        }
        await runKaspiWeekly(client,now);
      }
    } catch (error) {
      console.warn('Kaspi weekly automation:', String(error.message).slice(0,180));
    } finally {
      if (locked) await client.query('SELECT pg_advisory_unlock(730150,6)').catch(()=>{});
      client?.release();
      running = false;
    }
  },60000).unref();
}
