import {campaignReady,configureCampaign,syncSetupArticles,refreshPendingSetup,pendingSetupSnapshot} from './wb-campaign-setup.js';
import { priceAds, absentFromManageableList } from './wb-price-ads.js';
import {reserveAdApiRequest,saveAdApiRetry,readAdApiWindow,adRetryInterval,readAdStatusCache,saveAdStatusCache,STATUS_ENDPOINT,adTokenHash} from './wb-ad-api-windows.js';
import express from 'express';
import {createWbAdGroups} from './wb-ad-groups.js';
import {createWbQueryHistory} from './wb-query-history.js';
import {queryRule,patchBulkQueryRule} from './wb-query-history-model.js';
import { pool } from './db.js';
import { config } from './config.js';
import { credentialFor } from './connections.js';
import { asyncRoute, requireTrustedOrigin, requireWritesEnabled } from './http.js';
import { readWbGuardSource, wbGuardStore } from './wb-store-stock-guard.js';
import { campaignInventory, parseAdWarehouse, stockBlock, demandWindow } from './wb-ad-inventory.js';
import { hydrateWarehousePurchases } from './warehouse-purchases.js';
import { hydrateWarehouseReservations } from './warehouse-reservations.js';
import { hydrateWarehouseProducts } from './warehouse-products.js';

const ADVERT_API = 'https://advert-api.wildberries.ru';
const CONTENT_API = 'https://content-api.wildberries.ru';
// WB order sync starts immediately and performs the heaviest import after a deploy.
// Run promotion sync in the quiet half of the order-sync cycle so both jobs do not
// hit the seller-wide WB limiter at the same time.
const CHECK_MS = 15 * 60 * 1000;
const STARTUP_DELAY_MS = 2 * 60 * 1000;
const RATE_LIMIT_TTL_MS = 60 * 1000;
const MAX_AUTO_RETRY_MS = 2 * 60 * 1000;
const GENERAL_REQUEST_INTERVAL_MS = 1000;
const FULLSTATS_REQUEST_INTERVAL_MS = 21 * 1000;
const CONTENT_REQUEST_INTERVAL_MS = 700;
const CATALOG_TTL_MS = 6 * 60 * 60 * 1000;

const refreshInFlight = new Map();
const requestQueues = new Map();
const requestWindows = new Map();
const catalogCache = new Map();
const verifiedSnapshots = new Set();
const retryTimers = new Map();
const MANAGEABLE_CAMPAIGN_STATUSES = new Set([4, 9, 11]);
const STAT_CAMPAIGN_STATUSES = new Set([7, 9, 11]);

export const wbAdsRouter = express.Router();

function market(value) {
  const normalized = String(value || 'WB').toUpperCase();
  return normalized === 'WB1' ? 'WB' : normalized;
}

function allowed(value) {
  return /^WB(?:[2-9]\d*|1\d+)?$/.test(value);
}

function localDate(timestamp = Date.now()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Qyzylorda',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date(Number(timestamp) || Date.now()));
  const part = type => parts.find(item => item.type === type)?.value || '';
  return part('year') + '-' + part('month') + '-' + part('day');
}

async function tokenFor(marketName) {
  return credentialFor(marketName, marketName === 'WB2' ? config.wbToken2 : config.wbToken);
}

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function retryAfterMs(response,url) {
  const raw = String(
    response.headers.get('x-ratelimit-retry')
    || response.headers.get('retry-after')
    || response.headers.get('x-ratelimit-reset')
    || '',
  ).trim();
  if (!raw) return adRetryInterval(url);
  const seconds = Number(raw);
  if (Number.isFinite(seconds)) return Math.max(1000, seconds * 1000 + 250);
  const date = Date.parse(raw);
  return Number.isFinite(date) ? Math.max(1000, date - Date.now() + 250) : adRetryInterval(url);
}

function requestInterval(url) {
  if (url.includes('/adv/v3/fullstats')) return { key: 'stats', interval: FULLSTATS_REQUEST_INTERVAL_MS };
  if (url.startsWith(CONTENT_API)) return { key: 'content', interval: CONTENT_REQUEST_INTERVAL_MS };
  if (url.includes('/api/advert/v2/adverts')) return { key: 'campaign-list', interval: GENERAL_REQUEST_INTERVAL_MS };
  if (url.includes('/adv/v0/')) return { key: new URL(url).pathname, interval: GENERAL_REQUEST_INTERVAL_MS };
  return { key: 'general', interval: GENERAL_REQUEST_INTERVAL_MS };
}

async function request(url, token, { method = 'GET', body } = {}) {
  // The queue is keyed by token so two configured cabinets cannot accidentally
  // exceed the same WB account limit when the same token is reused.
  const queueKey = String(token) + '|' + requestInterval(url).key;
  const previous = requestQueues.get(queueKey) || Promise.resolve();
  const queued = previous.catch(() => {}).then(async () => {
    const window = requestWindows.get(queueKey) || { cooldowns: {}, nextAt: {} };
    const now = Date.now();
    const limiter = requestInterval(url);
    window.cooldowns ||= {};
    const cooldownUntil = Number(window.cooldowns[limiter.key] || 0);
    if (cooldownUntil > now) {
      const error = new Error('WB API cooldown');
      error.status = 429;
      error.endpoint = new URL(url).pathname;
      error.retryAt = cooldownUntil;
      error.limitSource = 'warehouse';
      throw error;
    }

    await reserveAdApiRequest(pool,url,token);
    const waitUntil = Number(window.nextAt[limiter.key] || 0);
    if (waitUntil > now) await delay(waitUntil - now);
    window.nextAt[limiter.key] = Date.now() + limiter.interval;
    requestWindows.set(queueKey, window);

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 20000);
      try {
        const response = await fetch(url, {
          method,
          headers: {
            Accept: 'application/json',
            Authorization: token,
            ...(body ? { 'Content-Type': 'application/json' } : {}),
          },
          body: body ? JSON.stringify(body) : undefined,
          signal: controller.signal,
        });
        const text = await response.text();
        let data = {};
        try {
          data = text ? JSON.parse(text) : {};
        } catch {}
        if (!response.ok) {
          const error = new Error(data?.message || data?.error || data?.detail || ('WB API HTTP ' + response.status));
          error.status = response.status;
          if (response.status === 429) {
            const waitMs = retryAfterMs(response,url);
            error.limitSource = 'wb';
            window.cooldowns[limiter.key] = Date.now() + waitMs;
            requestWindows.set(queueKey, window);
            error.retryAt = window.cooldowns[limiter.key];
            await saveAdApiRetry(pool,url,token,window.cooldowns[limiter.key]);
            error.endpoint = new URL(url).pathname;
            error.retryAfterMs = waitMs;
            if (false) { // Retry through the scheduler; never block the command queue.
              await delay(waitMs);
              window.cooldowns[limiter.key] = 0;
              requestWindows.set(queueKey, window);
              continue;
            }
          }
          throw error;
        }
        window.cooldowns[limiter.key] = 0;
        requestWindows.set(queueKey, window);
        return data;
      } finally {
        clearTimeout(timer);
      }
    }
    throw new Error('WB API retry failed');
  });
  requestQueues.set(queueKey, queued.catch(() => {}));
  return queued;
}

function campaignId(row) {
  return Number(row?.advertId ?? row?.id ?? row?.advert_id ?? 0);
}

function campaignRows(data) {
  const rows = Array.isArray(data)
    ? data
    : Array.isArray(data?.adverts)
      ? data.adverts
      : Array.isArray(data?.items)
        ? data.items
        : Array.isArray(data?.data)
          ? data.data
          : [];
  return rows.flatMap(row => Array.isArray(row?.advert_list)
    ? row.advert_list.map(item => ({
      ...row,
      ...item,
      status: item?.status ?? item?.statusId ?? row?.status ?? row?.statusId,
      payment_type: item?.payment_type ?? row?.payment_type,
    }))
    : row);
}

function active(row) {
  const status = Number(row?.status ?? row?.statusId ?? row?.status_id);
  return status === 9 || String(row?.status || '').toUpperCase() === 'ACTIVE';
}

function statMetric(row, day, fields) {
  const stats = Array.isArray(row?.stats)
    ? row.stats
    : Array.isArray(row?.dailyStats)
      ? row.dailyStats
      : Array.isArray(row?.days)
        ? row.days
        : [];
  const dailyValue = stats
    .filter(item => !item?.date || String(item.date).slice(0, 10) === day)
    .reduce((sum, item) => {
      const value = fields.map(field => item?.[field]).find(candidate => Number.isFinite(Number(candidate)));
      return sum + Math.max(0, Number(value) || 0);
    }, 0);
  if (stats.length) return dailyValue;
  const value = fields.map(field => row?.[field]).find(candidate => Number.isFinite(Number(candidate)));
  return Math.max(0, Number(value) || 0);
}

function isDefaultCampaignName(name) {
  return /^кампания(?:\s+от\s+\d{1,2}[.\/-]\d{1,2}[.\/-]\d{2,4}|\s+№?\s*\d+)$/iu.test(name);
}

function campaignApiName(row) {
  const names = [
    row?.settings?.name, row?.campaignName, row?.campaign_name, row?.params?.name,
    row?.advertName, row?.advert_name, row?.advert?.name, row?.name,
  ].filter(value => typeof value === 'string').map(value => value.trim()).filter(Boolean);
  return names.find(name => !isDefaultCampaignName(name)) || names[0] || '';
}

function spend(row, day) {
  return statMetric(row, day, ['sum', 'spend', 'expenses', 'cost']);
}

function isoDayRange(from, to) {
  const start = Date.parse(String(from || '') + 'T00:00:00Z');
  const end = Date.parse(String(to || '') + 'T00:00:00Z');
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return [];
  const days = [];
  for (let value = start; value <= end; value += 86400000) days.push(new Date(value).toISOString().slice(0, 10));
  return days;
}

function campaignPeriodMetrics(row, from, to) {
  const stats = Array.isArray(row?.stats)
    ? row.stats
    : Array.isArray(row?.dailyStats)
      ? row.dailyStats
      : Array.isArray(row?.days)
        ? row.days
        : [];
  const byDate = new Map(stats
    .map(item => [String(item?.date || '').slice(0, 10), item])
    .filter(([date]) => /^\d{4}-\d{2}-\d{2}$/.test(date)));
  const metric = (item, fields) => {
    const value = fields.map(field => item?.[field]).find(candidate => Number.isFinite(Number(candidate)));
    return Math.max(0, Number(value) || 0);
  };
  return isoDayRange(from, to).map(date => {
    const item = byDate.get(date);
    return {
      date,
      spend: metric(item, ['sum', 'spend', 'expenses', 'cost']),
      orders: metric(item, ['orders']),
      orderedItems: metric(item, ['shks', 'orders']),
      revenue: metric(item, ['sum_price', 'revenue']),
      views: metric(item, ['views']),
      clicks: metric(item, ['clicks']),
      cartAdds: metric(item, ['atbs', 'addToCart', 'add_to_cart']),
    };
  });
}

// WB allows 31 days per request, not a 31-day retention period. Keep daily
// rows already saved, replacing only dates explicitly refreshed by this request.
function mergeCampaignHistory(previous, incoming) {
  const rows = new Map();
  for (const item of [...(previous || []), ...(incoming || [])]) {
    if (/^\d{4}-\d{2}-\d{2}$/.test(String(item?.date || ''))) rows.set(item.date, item);
  }
  return [...rows.values()].sort((a,b)=>a.date.localeCompare(b.date));
}

function campaignHistoryStart(row, prior) {
  const value = row?.timestamps?.created ?? row?.timestamps?.started ?? prior?.historyStart;
  const day = String(value || '').slice(0,10);
  return /^\d{4}-\d{2}-\d{2}$/.test(day) && Number.isFinite(Date.parse(day)) && day<=localDate() ? day : '';
}

function shiftHistoryDay(day, offset) {
  return new Date(Date.parse(day+'T00:00:00Z')+offset*86400000).toISOString().slice(0,10);
}

function archiveCampaignRequest(rows, previousById, recentFrom, today) {
  // Use the existing hourly statistics slot, alternating historical work with
  // successful recent refreshes. Every eligible campaign must have recent data.
  // Historic work cannot advance today's totals.
  const eligible = rows.filter(row => STAT_CAMPAIGN_STATUSES.has(Number(row?.status ?? row?.statusId ?? 0)));
  if (!eligible.length || eligible.some(row => {
    const prior=previousById.get(campaignId(row));
    return !prior?.statsUpdatedAt || localDate(prior.statsUpdatedAt)!==today || prior.statsStale || Date.now()-prior.statsUpdatedAt>75*60000;
  })) return null;
  const jobs=[];
  for(const row of eligible) {
    const prior=previousById.get(campaignId(row)), first=campaignHistoryStart(row,prior);
    if(!first || first>=recentFrom || Number(prior?.historyArchiveAttempt?.retryAt||0)>Date.now()) continue;
    // Find actual missing days, including holes inside an already saved archive.
    // An old cursor or earliest stored day does not prove complete coverage.
    const saved=new Set((prior?.periodMetrics||[]).filter(x=>x?.complete!==false).map(x=>x.date));
    const unavailable=prior?.historyUnavailableRanges||[];
    const covered=day=>saved.has(day)||unavailable.some(r=>r.from<=day&&day<=r.to);
    let end=shiftHistoryDay(recentFrom,-1);
    while(end>=first&&covered(end))end=shiftHistoryDay(end,-1);
    if(end<first)continue;
    const lower=[first,shiftHistoryDay(end,-29)].sort().at(-1);
    let from=end;
    // Request only the missing interval: never overwrite old verified days or
    // retry a range previously confirmed unavailable merely to fill a hole.
    while(from>lower&&!covered(shiftHistoryDay(from,-1)))from=shiftHistoryDay(from,-1);
    jobs.push({id:campaignId(row),to:end,from});
  }
  if(!jobs.length) return null;
  jobs.sort((a,b)=>b.to.localeCompare(a.to)||a.id-b.id);
  const {from,to}=jobs[0];
  return {from,to,ids:jobs.filter(x=>x.to===to&&x.from===from).slice(0,50).map(x=>x.id)};
}

function monotonicDailyMetric(freshValue, priorValue, previousIsToday) {
  const fresh = Math.max(0, Number(freshValue) || 0);
  return previousIsToday ? Math.max(fresh, Math.max(0, Number(priorValue) || 0)) : fresh;
}

function campaignArticles(row) {
  if (!Array.isArray(row?.nm_settings)) return null;
  const ids = row.nm_settings.map(item => Number(item?.nm_id));
  return ids.every(id => Number.isSafeInteger(id) && id > 0) ? [...new Set(ids)] : null;
}

async function cardCatalog(marketName, token) {
  const cached = catalogCache.get(marketName);
  if (cached && Date.now() - cached.at < CATALOG_TTL_MS) return cached.cards;

  const cards = new Map();
  let cursor = { limit: 100 };
  for (let page = 0; page < 100; page += 1) {
    const data = await request(CONTENT_API + '/content/v2/get/cards/list', token, {
      method: 'POST',
      body: {
        settings: {
          sort: { ascending: true },
          cursor,
          filter: { withPhoto: -1 },
        },
      },
    });
    const rows = Array.isArray(data?.cards) ? data.cards : [];
    for (const row of rows) {
      const nmId = Number(row?.nmID ?? row?.nmId ?? row?.nm_id ?? 0);
      if (!nmId) continue;
      cards.set(nmId, {
        nmId,
        title: String(row?.title || '').trim(),
        vendorCode: String(row?.vendorCode || '').trim(),
      });
    }
    const next = data?.cursor || {};
    if (rows.length < 100 || !next.updatedAt || !next.nmID) break;
    cursor = { limit: 100, updatedAt: next.updatedAt, nmID: next.nmID };
  }
  catalogCache.set(marketName, { at: Date.now(), cards });
  return cards;
}

function campaignName(row, statRow, cards) {
  // Membership comes only from campaign settings, never attributed sales statistics.
  const allNmIds = campaignArticles(row) || [];
  const matched = allNmIds.map(id => cards.get(id)).filter(Boolean);
  const titles = [...new Set(matched.map(card => card.title).filter(Boolean))];
  const vendorCodes = [...new Set(matched.map(card => card.vendorCode).filter(Boolean))];
  const apiName = campaignApiName(row);
  const title = apiName || ('Кампания ' + campaignId(row));
  return { title, apiName, nmIds: allNmIds, productTitles: titles, vendorCodes,
    vendorCodesByNm: Object.fromEntries(matched.filter(card => card.vendorCode).map(card => [card.nmId, card.vendorCode])) };
}

function sameCampaignArticles(a,b) {
  return a && b && a.length===b.length && a.every(id=>b.includes(id));
}

const CAMPAIGN_LIST_URL = ADVERT_API + '/api/advert/v2/adverts?statuses=4,9,11';
const CAMPAIGN_STATS_URL = ADVERT_API + '/adv/v3/fullstats';

function adRefreshDelay(error) {
  return { retryAt: Number(error?.retryAt)||Date.now()+CHECK_MS,
    source: error?.limitSource || 'unknown', message: String(error?.message || error).slice(0,250) };
}

async function fetchCampaigns(marketName, previous) {
  if (!allowed(marketName)) throw new Error('Неверный кабинет WB');
  const token = await tokenFor(marketName);
  if (!token) throw new Error((marketName === 'WB2' ? 'WB_TOKEN_2' : 'WB_TOKEN') + ' не настроен');

  const previousRows = Array.isArray(previous?.campaigns) ? previous.campaigns : [];
  const previousById = new Map([...(previous?.archivedCampaignMetrics || []), ...previousRows].map(row => [Number(row.id),row]));
  let received = null, listAt = Number(previous?.listAt || 0), listDelay = null;
  const listNext = Math.max(Number(previous?.listDelay?.retryAt || 0),await readAdApiWindow(pool,CAMPAIGN_LIST_URL,token));
  if (listNext > Date.now()) {
    listDelay={...previous?.listDelay,retryAt:listNext};
  } else {
    try {
      const data=await request(CAMPAIGN_LIST_URL,token);
      if (!Array.isArray(data) && !Array.isArray(data?.adverts)) throw new Error('WB не подтвердил список кампаний');
      received=campaignRows(data).filter(row => MANAGEABLE_CAMPAIGN_STATUSES.has(Number(row?.status ?? row?.statusId ?? 0)));
      listAt=Date.now();
    } catch(error) {
      listDelay=adRefreshDelay(error);
      console.warn('WB ads campaign list unavailable',marketName,listDelay.source,listDelay.retryAt);
    }
  }
  if (!received && !previous?.updatedAt) {
    if (listDelay) throw Object.assign(new Error(listDelay.message || 'Ожидаем разрешённого времени загрузки списка кампаний WB'),listDelay);
    throw new Error('Нет сохранённого списка кампаний WB');
  }
  const campaignListFresh=received!==null;
  received ||= [];
  const byCampaign = new Map();
  for (const row of received) {
    const id=campaignId(row);
    if (!id) continue;
    if (!byCampaign.has(id)) byCampaign.set(id,[]);
    byCampaign.get(id).push(row);
  }
  const list=[];
  for (const rows of byCampaign.values()) {
    const items=campaignArticles(rows[0]);
    if (rows.length===1 || rows.every(row=>sameCampaignArticles(items,campaignArticles(row)))) list.push(rows[0]);
    // A conflicting association cannot authorize stock actions. Wait for the
    // next complete response rather than spending the same method's quota again.
    else list.push({...rows[0],nm_settings:null});
  }
  const unresolvedNames = list.filter(row => !campaignApiName(row));
  if (unresolvedNames.length) {
    console.warn('WB ads campaign names missing', marketName, unresolvedNames.map(row => ({
      id: campaignId(row),
      fields: Object.keys(row).sort(),
    })));
  }
  const day = localDate();
  const recentFrom = localDate(Date.now() - 29 * 86400000);
  const historyTo = day;
  const previousIsToday = String(previous?.day || '') === day;
  const statIds = [...new Set((campaignListFresh ? list : previousRows)
    .filter(row => STAT_CAMPAIGN_STATUSES.has(Number(row?.status ?? row?.statusId ?? 0)))
    .map(campaignId).filter(Boolean))]
    .sort((a,b)=>(Number(previousById.get(a)?.statsCheckedAt||0)-Number(previousById.get(b)?.statsCheckedAt||0))||a-b);
  const stats = [];
  let statsError = null, statsDelay = null, statsCheckedAt = 0, checkedIds = [], archiveCheckedIds=[], archiveConfirmedIds=[], archiveRequest=null;
  let archiveSinceStats=Boolean(previous?.archiveSinceStats);
  const statsNext=Math.max(Number(previous?.statsDelay?.retryAt||0),await readAdApiWindow(pool,CAMPAIGN_STATS_URL,token));
  if(statsNext>Date.now()) {
    statsDelay={...previous?.statsDelay,retryAt:statsNext};
  } else if (statIds.length) {
    try {
      archiveRequest=archiveSinceStats?null:archiveCampaignRequest(campaignListFresh?list:previousRows,previousById,recentFrom,day);
      const ids=archiveRequest?.ids||statIds.slice(0,50);
      if(archiveRequest)archiveSinceStats=true;
      const result=await request(
        CAMPAIGN_STATS_URL + '?ids=' + ids.join(',') + '&beginDate=' + (archiveRequest?.from||recentFrom) + '&endDate=' + (archiveRequest?.to||historyTo),token,
      );
      if(!Array.isArray(result)&&!Array.isArray(result?.adverts)&&!Array.isArray(result?.data)&&!Array.isArray(result?.items))throw new Error('WB не подтвердил статистику кампаний');
      stats.push(...campaignRows(result));
      if(archiveRequest)archiveCheckedIds=ids;
      else {checkedIds=ids; statsCheckedAt=Date.now();archiveSinceStats=false;}
    } catch(error) {
      statsError=error;
      statsDelay=adRefreshDelay(error);
      console.warn('WB ads statistics unavailable',marketName,statsDelay.source,statsDelay.retryAt);
    }
  }
  if (!campaignListFresh && !statsCheckedAt && !archiveCheckedIds.length && !listDelay?.message && !statsDelay?.message) {
    return { noChange:true, listDelay, statsDelay };
  }

  let cards = new Map();
  try {
    if (campaignListFresh) cards = await cardCatalog(marketName, token);
  } catch (error) {
    // Campaign limits and auto-stop must keep working even if WB Content is temporarily unavailable.
    console.warn('WB ads card catalog unavailable', marketName, String(error?.message || error));
  }

  const byId = new Map(stats.map(row => [campaignId(row), row]));
  const campaigns = (campaignListFresh ? list : previousRows).map(row => {
    const id = campaignId(row);
    const prior = previousById.get(id);
    const incoming = byId.get(id);
    const statRow = archiveRequest ? null : incoming;
    const status=Number(row?.status ?? row?.statusId ?? 0);
    const statsApplicable=STAT_CAMPAIGN_STATUSES.has(status);
    const historyStart=campaignHistoryStart(row,prior);
    const rawDaily=incoming?.stats??incoming?.dailyStats??incoming?.days;
    const daily=Array.isArray(rawDaily)&&rawDaily.every(x=>/^\d{4}-\d{2}-\d{2}$/.test(String(x?.date||'').slice(0,10))&&String(x.date).slice(0,10)>=(archiveRequest?.from||recentFrom)&&String(x.date).slice(0,10)<=(archiveRequest?.to||historyTo))&&new Set(rawDaily.map(x=>String(x.date).slice(0,10))).size===rawDaily.length;
    const periodMetrics=mergeCampaignHistory(prior?.periodMetrics,daily?campaignPeriodMetrics(incoming,archiveRequest?.from||recentFrom,archiveRequest?.to||historyTo):[]);
    let historyArchiveCursor=prior?.historyArchiveCursor||'', historyArchiveAttempt=prior?.historyArchiveAttempt||null;
    const historyUnavailableRanges=[...(prior?.historyUnavailableRanges||[])];
    if(archiveRequest?.ids.includes(id)) {
      if(daily) {historyArchiveCursor=archiveRequest.from; historyArchiveAttempt=null;archiveConfirmedIds.push(id);}
      else if(!statsError || Number(statsError.status)===400 || Number(statsError.status)===404) {
        // Missing campaign or rejected old range is not confirmed zero. Retry
        // on a later day; eventually mark this specific range unavailable and
        // allow collection to continue for other ranges/campaigns.
        const attempt=(historyArchiveAttempt?.from===archiveRequest.from?Number(historyArchiveAttempt.attempts)||0:0)+1;
        if(attempt<3)historyArchiveAttempt={from:archiveRequest.from,to:archiveRequest.to,attempts:attempt,retryAt:Date.now()+24*60*60000};
        else {historyArchiveCursor=archiveRequest.from;historyUnavailableRanges.push({from:archiveRequest.from,to:archiveRequest.to});historyArchiveAttempt=null;}
      }
    }
    const label = campaignListFresh ? campaignName(row, statRow, cards) : null;
    const hasFreshStats = Boolean(statRow);
    const priorName = prior?.nameSource === 'wb' ? String(prior.name || '').trim() : '';
    const preservedName = !isDefaultCampaignName(priorName) ? priorName : '';
    const customName = label?.apiName && !isDefaultCampaignName(label.apiName) ? label.apiName : preservedName;
    return {
      id,
      name: label ? (customName || label.title) : prior.name,
      nameSource: label ? (customName ? 'wb' : label.apiName ? 'default' : 'missing') : prior.nameSource,
      status,statsApplicable,historyStart,
      historyArchiveCursor,historyArchiveAttempt,historyUnavailableRanges,
      paymentType: String(row?.settings?.payment_type || row?.payment_type || row?.paymentType || ''),
      bidType: String(row?.bid_type || row?.settings?.bid_type || row?.bidType || ''),
      // Never carry yesterday's totals into a new day when WB statistics are
      // temporarily unavailable. Otherwise an auto-resumed campaign is paused
      // again immediately using yesterday's spend.
      // Show exactly the latest value reported by WB. Keep the non-decreasing
      // maximum separately so a delayed partial response cannot defeat auto-stop.
      statsStale: statsApplicable && !hasFreshStats && (!previousIsToday || Boolean(statsDelay?.message) || Boolean(prior?.statsStale) || !prior?.statsUpdatedAt || checkedIds.includes(id)),
      statsCheckedAt: checkedIds.includes(id) ? statsCheckedAt : Number(prior?.statsCheckedAt || 0),
      statsUpdatedAt: hasFreshStats ? Date.now() : Number(prior?.statsUpdatedAt || 0),
      todaySpend: hasFreshStats ? spend(statRow, day) : (previousIsToday ? Number(prior?.todaySpend || 0) : 0),
      maxTodaySpend: monotonicDailyMetric(
        hasFreshStats ? spend(statRow, day) : 0,
        prior?.maxTodaySpend ?? prior?.todaySpend,
        previousIsToday,
      ),
      orders: hasFreshStats ? statMetric(statRow, day, ['orders']) : (previousIsToday ? Number(prior?.orders || 0) : 0),
      orderedItems: hasFreshStats ? statMetric(statRow, day, ['shks', 'orders']) : (previousIsToday ? Number(prior?.orderedItems || 0) : 0),
      orderRevenue: hasFreshStats ? statMetric(statRow, day, ['sum_price', 'revenue']) : (previousIsToday ? Number(prior?.orderRevenue || 0) : 0),
      views: hasFreshStats ? statMetric(statRow, day, ['views']) : (previousIsToday ? Number(prior?.views || 0) : 0),
      clicks: hasFreshStats ? statMetric(statRow, day, ['clicks']) : (previousIsToday ? Number(prior?.clicks || 0) : 0),
      cartAdds: hasFreshStats ? statMetric(statRow, day, ['atbs', 'addToCart', 'add_to_cart']) : (previousIsToday ? Number(prior?.cartAdds || 0) : 0),
      periodMetrics,
      membershipSource: label ? 'wb-settings-v1' : prior.membershipSource,
      nmIds:label?.nmIds ?? prior?.nmIds ?? [], productTitles:label?.productTitles ?? prior?.productTitles ?? [],
      vendorCodes:label?.vendorCodes ?? prior?.vendorCodes ?? [], vendorCodesByNm:label?.vendorCodesByNm ?? prior?.vendorCodesByNm ?? {},
    };
  });
  const activeIds=new Set(campaigns.map(row=>row.id));
  // Campaigns removed from the manageable list must not erase their saved data.
  const archivedCampaignMetrics=[...previousById.values()].filter(row=>!activeIds.has(Number(row.id))).map(row=>({id:row.id,periodMetrics:row.periodMetrics||[],historyStart:row.historyStart||'',historyArchiveCursor:row.historyArchiveCursor||'',historyArchiveAttempt:row.historyArchiveAttempt||null,historyUnavailableRanges:row.historyUnavailableRanges||[]}));
  const dates=campaigns.flatMap(row=>[row.historyStart,row.periodMetrics[0]?.date]).filter(Boolean);
  const historyFrom=[recentFrom,...dates].sort()[0];
  const archiveProgress=archiveCheckedIds.length?{from:archiveRequest.from,to:archiveRequest.to,checked:archiveCheckedIds.length,confirmed:archiveConfirmedIds.length}:null;
  return { campaigns, archivedCampaignMetrics, archiveSinceStats, archiveProgress, statsError, historyFrom, historyTo, listAt, listDelay, statsDelay, statsAt:statsCheckedAt||Number(previous?.statsAt||0) };
}

async function inventoryFor(marketName, campaigns, configured) {
  // No inventory/ledger read is needed when there are no campaigns.
  if(!campaigns?.length)return new Map();
  // Use the same campaign-specific horizon for display and enforcement.
  configured??=await rules(marketName);
  const now=Date.now();
  const store=wbGuardStore(marketName,config.storeProfile);
  const source=await readWbGuardSource(pool,marketName,config.storeProfile) || (store==='WB1'||store==='WB2'?'fbs':'both');
  const from=demandWindow(now), end=from+30*86400000;
  const [warehouse, orders, stock, movements] = await Promise.all([
    pool.query('SELECT payload FROM warehouse_state WHERE id=1'),
    pool.query(`SELECT market,sku,status,state, FLOOR((creation_date+18000000)/86400000.0)*86400000-18000000 AS day,SUM(qty) AS qty FROM marketplace_order_lines
      WHERE creation_date >= $1 AND creation_date < $2 GROUP BY market,sku,status,state,day`,
      [from, end]),
    source==='fbs'?{rows:[]}:pool.query('SELECT payload, fetched_at, last_error FROM wb_stock_snapshots WHERE market=$1',[marketName]),
    source!=='fbs'?{rows:[]}:pool.query(`SELECT payload FROM warehouse_movements WHERE movement_date >= $1 AND COALESCE(payload->>'stockScope',payload->'stockBalance'->>'scope','sale')='sale'
      UNION ALL SELECT payload FROM (SELECT payload,DENSE_RANK() OVER(PARTITION BY product_id ORDER BY movement_date DESC) AS pos FROM warehouse_movements WHERE movement_date<$1 AND movement_date>0 AND COALESCE(payload->>'stockScope',payload->'stockBalance'->>'scope','sale')='sale') opening WHERE pos=1`,[from]),
  ]);
  const state = await hydrateWarehouseProducts(pool, await hydrateWarehouseReservations(pool, await hydrateWarehousePurchases(pool, parseAdWarehouse(warehouse.rows[0]?.payload))));
  state.movements=movements.rows.map(r=>r.payload);
  const fbo=stock.rows[0];
  const inventory=campaignInventory(state, orders.rows, marketName, campaigns.map(c=>{const r=configured.get(Number(c.id));return {...c,lowStockDays:Number(r?.lowStockDays)||5,stockHold:r?.stockHold,stockPauseAt:r?.stockPaused?Number(r.lastActionAt)||now:0}}), now, {
    items:fbo?.last_error||fbo?.payload?.staging?null:fbo?.payload?.items, sizes:fbo?.payload?.sizes, fetchedAt:Number(fbo?.fetched_at),
    fullCatalog:config.storeProfile==='WB3'&&Boolean(fbo?.payload?.sizes),
  },source,true);
  return inventory;
}


function actionErrorText(error) {
  const message = String(error?.message || error).slice(0, 250);
  const at = Date.now();
  // A missing campaign budget cannot be fixed by repeatedly sending start.
  // Keep scheduled recovery, but wait 30 minutes; explicit start remains available.
  const retryAt = Number(error?.retryAt) || (/advert has no budget|no budget/i.test(message) ? at + 30 * 60 * 1000 : 0);
  return JSON.stringify({message, at, retryAt, status:Number(error?.status)||0, endpoint:String(error?.endpoint||'')});
}
function actionErrorInfo(value) {
  try { const info=JSON.parse(String(value||''));return info&&typeof info==='object'?info:null; } catch {return null;}
}

async function rules(marketName) {
  const result = await pool.query(
    'SELECT low_stock_mode AS "lowStockMode",low_stock_days AS "lowStockDays",stock_paused AS "stockPaused",stock_hold AS "stockHold",week_paused AS "weekPaused",campaign_id AS "campaignId",daily_limit AS "dailyLimit",enabled,schedule_enabled AS "scheduleEnabled",start_time AS "startTime",last_scheduled_start_day AS "lastScheduledStartDay",last_checked_at AS "lastCheckedAt",last_action_at AS "lastActionAt",last_action_error AS "lastActionError",auto_paused AS "autoPaused",auto_paused_day AS "autoPausedDay",manual_paused AS "manualPaused",last_action_type AS "lastActionType" FROM wb_ad_limits WHERE market=$1',
    [marketName],
  );
  return new Map(result.rows.map(row => [Number(row.campaignId), row]));
}

async function storedSnapshot(marketName) {
  const result = await pool.query(
    'SELECT payload,updated_at AS "updatedAt",last_error AS "lastError",next_attempt_at AS "nextAttemptAt" FROM wb_ads_snapshots WHERE market=$1',
    [marketName],
  );
  const row = result.rows[0];
  if (!row) return null;
  const payload = row.payload && typeof row.payload === 'object' ? row.payload : {};
  return {
    market: marketName,
    day: String(payload.day || localDate()),
    // Legacy snapshots mixed statistics products into membership. Never use them
    // for displayed inventory or stock automation while waiting for a fresh sync.
    listAt:Number(payload.listAt||0), statsAt:Number(payload.statsAt||0),
    listDelay:payload.listDelay||null, statsDelay:payload.statsDelay||null,
    historyFrom: String(payload.historyFrom || ''),
    historyTo: String(payload.historyTo || ''),
    archiveSinceStats:Boolean(payload.archiveSinceStats),
    archivedCampaignMetrics:Array.isArray(payload.archivedCampaignMetrics)?payload.archivedCampaignMetrics:[],
    campaigns: (Array.isArray(payload.campaigns) ? payload.campaigns : []).map(row =>
      row.membershipSource === 'wb-settings-v1' ? row :
        { ...row, nmIds: [], productTitles: [], vendorCodes: [] }),
    updatedAt: Number(row.updatedAt || 0),
    lastError: String(row.lastError || ''),
    nextAttemptAt: Number(row.nextAttemptAt || 0),
  };
}

async function saveSnapshot(marketName, value) {
  const now = value.updatedAt ?? (Math.max(value.listAt||0,value.statsAt||0)||Date.now());
  await pool.query(
    `INSERT INTO wb_ads_snapshots(market,payload,updated_at,last_error,next_attempt_at)
     VALUES($1,$2,$3,'',0)
     ON CONFLICT(market) DO UPDATE
     SET payload=EXCLUDED.payload,updated_at=EXCLUDED.updated_at,last_error='',next_attempt_at=0`,
    [marketName, JSON.stringify(value), now],
  );
  return { ...value, updatedAt: now, lastError: '', nextAttemptAt: 0 };
}

async function nameOverrides(marketName) {
  const result = await pool.query(
    'SELECT campaign_id AS "campaignId",display_name AS "displayName" FROM wb_ad_name_overrides WHERE market=$1',
    [marketName],
  );
  return new Map(result.rows.map(row => [Number(row.campaignId), String(row.displayName || '').trim()]));
}

async function setStoredCampaignStatus(marketName, campaignIdValue, status) {
  // A status action is not a statistics refresh. Preserve timestamps and cooldown.
  await pool.query(
    `UPDATE wb_ads_snapshots SET payload=jsonb_set(payload,'{campaigns}',
       COALESCE((SELECT jsonb_agg(CASE WHEN (item->>'id')::bigint=$2
         THEN jsonb_set(item,'{status}',to_jsonb($3::int)) ELSE item END)
         FROM jsonb_array_elements(payload->'campaigns') item),'[]'::jsonb))
     WHERE market=$1 AND EXISTS(SELECT 1 FROM jsonb_array_elements(payload->'campaigns') item
       WHERE (item->>'id')::bigint=$2 AND (item->>'status')::int IS DISTINCT FROM $3::int)`,
    [marketName, campaignIdValue, status],
  );
}

async function saveRefreshError(marketName, error) {
  const message = String(error?.message || error || 'Не удалось обновить рекламу').slice(0, 500);
  const retryAt = Math.max(Number(error?.retryAt || 0), Date.now() + (/429|cooldown|too many requests/i.test(message) ? RATE_LIMIT_TTL_MS : CHECK_MS));
  await pool.query(
    `INSERT INTO wb_ads_snapshots(market,payload,updated_at,last_error,next_attempt_at)
     VALUES($1,'{}'::jsonb,0,$2,$3)
     ON CONFLICT(market) DO UPDATE SET last_error=EXCLUDED.last_error,next_attempt_at=EXCLUDED.next_attempt_at`,
    [marketName, message, retryAt],
  );
}

async function refreshMarket(marketName) {
  if (refreshInFlight.has(marketName)) return refreshInFlight.get(marketName);
  const work = (async () => {
    const previous = await storedSnapshot(marketName);
    if (previous?.nextAttemptAt > Date.now()) return previous;
    try {
      const { noChange, statsError: _statsError, archiveProgress, ...result } = await fetchCampaigns(marketName, previous);
      if (noChange) return {...previous,listDelay:result.listDelay,statsDelay:result.statsDelay};
      const saved = await saveSnapshot(marketName, { market: marketName, day: localDate(), ...result, updatedAt:Math.max(result.listAt||0,result.statsAt||0,previous?.updatedAt||0) });
      if(archiveProgress)console.info('WB ads archive saved',marketName,archiveProgress.from,archiveProgress.to,archiveProgress.confirmed+'/'+archiveProgress.checked);
      if(result.listAt&&result.listAt!==previous?.listAt)await refreshPendingSetup(pool,marketName);
      if(result.listAt&&result.listAt!==previous?.listAt)await syncSetupArticles(pool,marketName,saved.campaigns||[]).catch(e=>console.warn('WB setup articles',marketName,e.message));
      if (!verifiedSnapshots.has(marketName)) verifiedSnapshots.add(marketName);
      return saved;
    } catch (error) {
      await saveRefreshError(marketName, error);
      throw error;
    }
  })();
  refreshInFlight.set(marketName, work);
  try {
    return await work;
  } finally {
    refreshInFlight.delete(marketName);
  }
}

async function publicSnapshot(marketName) {
  const [snapshot, configured, overrides, priceStatuses] = await Promise.all([
    storedSnapshot(marketName),
    rules(marketName),
    nameOverrides(marketName),
    priceControl.displayStatuses(marketName),
  ]);
  const value = snapshot || {
    market: marketName,
    day: localDate(),
    campaigns: [],
    updatedAt: 0,
    lastError: '',
    nextAttemptAt: 0,
  };
  const inventory = await inventoryFor(marketName, value.campaigns, configured);
  const {archivedCampaignMetrics:_archive,archiveSinceStats:_archiveSinceStats,...publicValue}=value;
  return {
    ...publicValue,
    cached: true,
    groups: await wbCampaignGroups.list(marketName),
    waitingForFirstSync: !value.updatedAt,
    campaigns: value.campaigns
      .filter(row => MANAGEABLE_CAMPAIGN_STATUSES.has(Number(row.status)))
      .map(row => ({
        ...row,
        statsApplicable:STAT_CAMPAIGN_STATUSES.has(Number(row.status)),
        name: overrides.get(Number(row.id)) || row.name,
        nameSource: overrides.get(Number(row.id)) ? 'warehouse'
          : isDefaultCampaignName(row.name) ? 'default' : row.nameSource,
        inventory: inventory.get(Number(row.id)),
        priceRule: priceStatuses.get(Number(row.id)) || null,
        startBlocked: stockBlock(inventory.get(Number(row.id)), configured.get(Number(row.id))),
        rule: configured.has(Number(row.id)) ? (()=>{const rule={...configured.get(Number(row.id))},info=actionErrorInfo(rule.lastActionError);if(info){rule.lastActionError=(info.status===429?'WB ограничил запросы':info.message)+' · '+new Date(info.at).toLocaleString('ru-RU',{timeZone:'Asia/Almaty'})+(info.retryAt?' · повтор после '+new Date(info.retryAt).toLocaleTimeString('ru-RU',{timeZone:'Asia/Almaty'}):'');}return rule;})() : { dailyLimit: 0, enabled: false, scheduleEnabled: false, startTime: '09:00', manualPaused: false,lowStockMode:'warn',lowStockDays:5 },
      })),
  };
}

const priceControl=priceAds({
 db:pool,profile:config.storeProfile,
 // The same cabinet snapshot the Ads tab displays; no additional WB calls.
 states:async(m)=>new Map(((await storedSnapshot(m))?.campaigns||[]).map(row=>[Number(row.id),Number(row.status)])),
 absentBinding:async(m,id)=>absentFromManageableList(await storedSnapshot(m),id),
 status:async(m,id,status)=>{
   await setStoredCampaignStatus(m,id,status);
   if(status===9)await pool.query('UPDATE wb_ad_limits SET week_paused=false,stock_paused=false,stock_hold=NULL WHERE market=$1 AND campaign_id=$2 AND stock_paused AND NOT manual_paused',[m,id]);
 },
 choices:async(m,n)=>{
   const snap=await storedSnapshot(m);
   if(!snap?.listAt||Date.now()-snap.listAt>70*60000||!Array.isArray(snap.campaigns))
     throw Object.assign(Error('Дождитесь обновления списка рекламы WB'),{status:409});
   const candidates=snap.campaigns.filter(c=>[4,9,11].includes(Number(c.status))&&c.nmIds?.some(id=>Number(id)===n));
   if(!candidates.length)return [];
   const tests=new Set(Array.from(await wbCampaignGroups.experiments.managedIds(m),Number)),excluded=new Set();
   for(const r of await priceControl.records(m))if(r.cid)excluded.add(Number(r.cid));
   const limits=await rules(m);
   return candidates.map(c=>{
     const id=Number(c.id),rule=limits.get(id)||{};
     return {id,name:c.name,active:Number(c.status)===9,manual:c.bidType==='manual',
       blocked:tests.has(id)?'участвует в тесте':rule.manualPaused?'ручной стоп':rule.scheduleEnabled?'расписание':
         excluded.has(id)?'уже привязана':c.nmIds.length!==1?'несколько товаров':
         !['manual','unified'].includes(c.bidType)||c.paymentType!=='cpm'?'нужна CPM':''};
   });
 },
 api:async(m,path,method,body)=>{
   const token=await tokenFor(m);
   if(!token)throw Object.assign(Error('Нет ключа рекламы WB'),{status:400});
   return request(ADVERT_API+path,token,{method,body});
 },
 check:async(m,id,n,p)=>{
   if(!await campaignReady(pool,m,id))return 'Ожидаем настройки новой кампании';
   const snap=await storedSnapshot(m),row=snap?.campaigns?.find(c=>Number(c.id)===id);
   if(row)return experimentStartBlock(m,id,n,true,true);
   const rule=(await rules(m)).get(id)||{};
   if(rule.manualPaused||rule.stockPaused||rule.enabled||rule.scheduleEnabled)return 'Проверьте защиту кампании в «Рекламе»';
   const stock=await inventoryFor(m,[{id,nmIds:[n],vendorCodes:[p.sku]}]);
   return stockBlock(stock.get(id),rule);
 }
});
const pricePath='/promotion/price-rule/:market/:nm';
wbAdsRouter.get(pricePath,asyncRoute(priceControl.handle));
wbAdsRouter.put(pricePath,requireTrustedOrigin,requireWritesEnabled,asyncRoute(priceControl.handle));
wbAdsRouter.post('/promotion/price-rule/:market/bulk',requireTrustedOrigin,requireWritesEnabled,asyncRoute(priceControl.handleBulk));

function setupMarket(raw){
 const m=market(raw);
 if(!['WB','WB2'].includes(m)||config.storeProfile==='WB3'&&m!=='WB')throw Object.assign(Error('Неверный кабинет'),{status:400});
 return m;
}
wbAdsRouter.get('/promotion/setup/:market',requireTrustedOrigin,asyncRoute(async(req,res)=>{
 const m=setupMarket(req.params.market),prepared=(await pendingSetupSnapshot(pool,[m]))[0];
 if(!prepared)return res.status(503).json({ok:false,error:'Ожидаем сохранённый список кампаний'});
 res.set('Cache-Control','no-store').json({ok:true,items:prepared.items});
}));
wbAdsRouter.put('/promotion/setup/:market/:id',requireTrustedOrigin,requireWritesEnabled,asyncRoute(async(req,res)=>{
 const m=setupMarket(req.params.market),id=Number(req.params.id);
 const byPrice=(await priceControl.records(m)).some(r=>r.enabled&&Number(r.cid)===id);
 await configureCampaign(pool,m,id,req.body||{},byPrice);
 res.json({ok:true});
}));

wbAdsRouter.get('/promotion/campaigns', asyncRoute(async (req, res) => {
  // Important: this browser-facing route never calls WB. It only reads Railway/Postgres.
  res.json({ ok: true, ...await publicSnapshot(market(req.query.market)) });
}));

async function saveWbCampaignName(marketName, id, value) {
  const name = typeof value === 'string' ? value.trim() : '';
  if (!allowed(marketName) || !Number.isSafeInteger(id) || id <= 0 || !name || [...name].length > 100) {
    throw Object.assign(new Error('Укажите название кампании до 100 символов.'), {status: 400});
  }
  const snapshot = await storedSnapshot(marketName);
  if (!snapshot?.campaigns.some(row => Number(row.id) === id && MANAGEABLE_CAMPAIGN_STATUSES.has(Number(row.status)))) {
    throw Object.assign(new Error('Кампания не найдена в этом кабинете WB.'), {status: 409});
  }
  await pool.query(
    `INSERT INTO wb_ad_name_overrides(market,campaign_id,display_name,updated_at) VALUES($1,$2,$3,$4)
     ON CONFLICT (market,campaign_id) DO UPDATE SET display_name=EXCLUDED.display_name,updated_at=EXCLUDED.updated_at`,
    [marketName,id,name,Date.now()],
  );
  return {ok:true,name};
}

wbAdsRouter.put('/promotion/campaign-name/:market/:campaignId', requireTrustedOrigin, requireWritesEnabled, asyncRoute(async (req,res) => {
  res.json(await saveWbCampaignName(market(req.params.market),Number(req.params.campaignId),req.body?.name));
}));

wbAdsRouter.put('/promotion/limits/:market/:campaignId', asyncRoute(async (req, res) => {
  const marketName = market(req.params.market);
  const id = Math.max(0, Number(req.params.campaignId) || 0);
  const limit = Math.max(0, Number(req.body?.dailyLimit) || 0);
  const enabled = Boolean(req.body?.enabled);
  const lowStockMode = req.body?.lowStockMode === 'pause' ? 'pause' : 'warn';
  const lowStockDays=req.body?.lowStockDays??null;
  if(lowStockDays!==null&&(!Number.isSafeInteger(lowStockDays)||lowStockDays<1||lowStockDays>365))throw Object.assign(Error('Запас: целое число от 1 до 365 дней.'),{status:400});
  const scheduleEnabled = Boolean(req.body?.scheduleEnabled);
  const startTime = /^([01]\d|2[0-3]):[0-5]\d$/.test(String(req.body?.startTime || '')) ? String(req.body.startTime) : '09:00';
  if (!allowed(marketName) || !id) throw new Error('Неверная кампания');
  await pool.query(
    `INSERT INTO wb_ad_limits(market,campaign_id,daily_limit,enabled,schedule_enabled,start_time,updated_at,low_stock_mode,low_stock_days)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8,COALESCE($9::int,5))
     ON CONFLICT(market,campaign_id)
     DO UPDATE SET daily_limit=excluded.daily_limit,enabled=excluded.enabled,schedule_enabled=excluded.schedule_enabled,start_time=excluded.start_time,low_stock_mode=excluded.low_stock_mode,low_stock_days=COALESCE($9::int,wb_ad_limits.low_stock_days),updated_at=excluded.updated_at,
       auto_paused=CASE WHEN excluded.enabled THEN wb_ad_limits.auto_paused ELSE FALSE END,
       auto_paused_day=CASE WHEN excluded.enabled THEN wb_ad_limits.auto_paused_day ELSE '' END`,
    [marketName, id, limit, enabled, scheduleEnabled, startTime, Date.now(), lowStockMode,lowStockDays],
  );
  res.json({ ok: true, market: marketName, campaignId: id, dailyLimit: limit, enabled, scheduleEnabled, startTime });
}));

async function saveBulkAdsLimits(marketName, {campaignIds, dailyLimit = null, startTime = null, scheduleEnabled = null, lowStockMode = null,lowStockDays=null,queryPatch=null} = {}) {
  const reject = (message, status = 400) => Object.assign(new Error(message), {status});
  if (!allowed(marketName) || !Array.isArray(campaignIds) || !campaignIds.length
    || campaignIds.some(id => !Number.isSafeInteger(id) || id <= 0)) throw reject('Выберите кампании одного кабинета WB.');
  const limitsChanged=[dailyLimit,startTime,scheduleEnabled,lowStockMode,lowStockDays].some(value=>value!==null);
  if (!limitsChanged && queryPatch===null) throw reject('Выберите настройки для изменения.');
  if (scheduleEnabled !== null && typeof scheduleEnabled !== 'boolean') throw reject('Неверная настройка расписания.');
  if (lowStockMode !== null && !['warn', 'pause'].includes(lowStockMode)) throw reject('Неверная настройка защиты запаса.');
  if(lowStockDays!==null&&(!Number.isSafeInteger(lowStockDays)||lowStockDays<1||lowStockDays>365))throw reject('Запас: целое число от 1 до 365 дней.');
  const schedule = scheduleEnabled ?? (startTime === null ? null : true);
  if (dailyLimit !== null && (!Number.isSafeInteger(dailyLimit) || dailyLimit < 0)) throw reject('Дневной лимит должен быть целым числом от 0 ₸.');
  if (startTime !== null && (typeof startTime !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(startTime))) {
    throw reject('Укажите время запуска в формате ЧЧ:ММ.');
  }

  const ids = [...new Set(campaignIds)].sort((a, b) => a - b);
  const snapshot = await storedSnapshot(marketName);
  const available = new Set(snapshot?.campaigns.filter(row => MANAGEABLE_CAMPAIGN_STATUSES.has(Number(row.status))).map(row => Number(row.id)));
  if (ids.some(id => !available.has(id))) throw reject('Список кампаний изменился. Обновите рекламу и выберите кампании заново.', 409);

  // A limit-only edit keeps the existing single statement; query changes
  // and any accompanying limits commit together.
  const now=Date.now();
  const writeLimits=async db=>{if(!limitsChanged)return;await db.query(
    `INSERT INTO wb_ad_limits(market,campaign_id,daily_limit,enabled,schedule_enabled,start_time,updated_at,low_stock_mode,low_stock_days)
     SELECT $1,id,COALESCE($3::numeric,0),COALESCE($3::numeric>0,FALSE),COALESCE($6::boolean,FALSE),COALESCE($4::text,'09:00'),$5,COALESCE($7::text,'warn'),COALESCE($8::int,5)
     FROM unnest($2::bigint[]) AS picked(id) ORDER BY id
     ON CONFLICT(market,campaign_id) DO UPDATE SET
       daily_limit=COALESCE($3::numeric,wb_ad_limits.daily_limit),
       enabled=CASE WHEN $3::numeric IS NULL THEN wb_ad_limits.enabled ELSE EXCLUDED.enabled END,
       schedule_enabled=COALESCE($6::boolean,wb_ad_limits.schedule_enabled),
       start_time=COALESCE($4::text,wb_ad_limits.start_time),
       auto_paused=CASE WHEN $3::numeric=0 THEN FALSE ELSE wb_ad_limits.auto_paused END,
       auto_paused_day=CASE WHEN $3::numeric=0 THEN '' ELSE wb_ad_limits.auto_paused_day END,
       low_stock_mode=COALESCE($7::text,wb_ad_limits.low_stock_mode),
       low_stock_days=COALESCE($8::int,wb_ad_limits.low_stock_days),
       updated_at=EXCLUDED.updated_at`,
    [marketName, ids, dailyLimit, startTime, now, schedule, lowStockMode,lowStockDays],
  );};

  if(queryPatch===null)await writeLimits(pool);
  else{
    const db=await pool.connect();
    try{
      await db.query('BEGIN');
      await db.query(`INSERT INTO wb_query_rules(market,campaign_id,rule,updated_at)
        SELECT $1,id,$3::jsonb,$4 FROM unnest($2::bigint[]) AS picked(id) ORDER BY id
        ON CONFLICT(market,campaign_id) DO NOTHING`,[marketName,ids,JSON.stringify(queryRule()),now]);
      const rows=(await db.query('SELECT campaign_id,rule FROM wb_query_rules WHERE market=$1 AND campaign_id=ANY($2::bigint[]) ORDER BY campaign_id FOR UPDATE',[marketName,ids])).rows;
      if(rows.length!==ids.length)throw reject('Настройки кампаний изменились. Повторите действие.',409);
      const patched=rows.map(row=>({id:Number(row.campaign_id),rule:patchBulkQueryRule(row.rule,queryPatch)}));
      await writeLimits(db);
      for(const {id,rule} of patched){
        await db.query('UPDATE wb_query_rules SET rule=$3::jsonb,updated_at=$4 WHERE market=$1 AND campaign_id=$2',[marketName,id,JSON.stringify(rule),now]);
        if(queryPatch.autoExclude===false)await db.query("UPDATE wb_query_exclusions SET state='cancelled',updated_at=$3 WHERE market=$1 AND campaign_id=$2 AND source='auto' AND state='pending'",[marketName,id,now]);
      }
      await db.query('COMMIT');
    }catch(error){await db.query('ROLLBACK');throw error;}finally{db.release();}
  }
  return {ok: true, market: marketName, updated: ids.length};
}

wbAdsRouter.put('/promotion/limits-bulk/:market', requireTrustedOrigin, requireWritesEnabled, asyncRoute(async (req, res) => {
  res.json(await saveBulkAdsLimits(market(req.params.market), req.body || {}));
}));

wbAdsRouter.post('/promotion/actions/:market/:campaignId', asyncRoute(async (req, res) => {
  const marketName = market(req.params.market);
  const id = Math.max(0, Number(req.params.campaignId) || 0);
  const action = String(req.body?.action || '').toLowerCase();
  if (!allowed(marketName) || !id || !['pause', 'start', 'stop'].includes(action)) {
    const error = new Error('Неверная команда кампании');
    error.status = 400;
    throw error;
  }

  const snapshot = await storedSnapshot(marketName);
  const campaign = snapshot?.campaigns.find(row => Number(row.id) === id);
  const currentStatus = Number(campaign?.status || 0);
  const canPause = action === 'pause' && [4, 9, 11].includes(currentStatus);
  const canStart = action === 'start' && [4, 11].includes(currentStatus);
  const canStop = action === 'stop' && [4, 9, 11].includes(currentStatus);
  if (!canPause && !canStart && !canStop) {
    const error = new Error('Статус кампании уже изменился. Обновите раздел рекламы.');
    error.status = 409;
    throw error;
  }

  if(action==='start'&&!await campaignReady(pool,marketName,id))return res.status(409).json({error:'Сначала настройте кампанию'});
  if(await priceControl.managed(marketName,id)){
    if(action==='start'){
      const managed=(await priceControl.records(marketName)).find(r=>Number(r.cid)===id);
      if(!managed?.enabled)return res.status(409).json({error:'Сначала включите рекламу по цене в разделе «Цены»'});
      const released=await pool.query(`UPDATE wb_ad_limits SET manual_paused=false,updated_at=$3
        WHERE market=$1 AND campaign_id=$2 AND manual_paused RETURNING campaign_id`,[marketName,id,Date.now()]);
      return res.json({ok:true,action,market:marketName,campaignId:id,status:currentStatus,
        message:(released.rowCount?'Ручной стоп снят. ':'')+'Склад проверит диапазон цены, запас и лимиты перед запуском.'});
    }
    if(action==='stop')await pool.query('UPDATE wb_price_ads SET enabled=false WHERE market=$1 AND cid=$2',[marketName,id]);
  }
  await wbCampaignGroups.experiments.manualAction(marketName,id,action);
  if (action === 'start') {
    const [inventory, configured] = await Promise.all([inventoryFor(marketName, [campaign]), rules(marketName)]);
    const reason = stockBlock(inventory.get(id), configured.get(id));
    if (reason) { const error = new Error(reason); error.status = 409; throw error; }
  }
  // Persist the user's pause intent even if WB is temporarily unavailable.
  if (action === 'pause') await pool.query(
    `INSERT INTO wb_ad_limits(market,campaign_id,daily_limit,enabled,updated_at,manual_paused)
     VALUES($1,$2,0,FALSE,$3,TRUE) ON CONFLICT(market,campaign_id)
     DO UPDATE SET manual_paused=TRUE,updated_at=EXCLUDED.updated_at`, [marketName,id,Date.now()]);
  // Respect the persisted WB cooldown even after a deploy or repeated clicks.
  const configuredActions = await rules(marketName);
  const pendingAction = actionErrorInfo(configuredActions.get(id)?.lastActionError);
  if (pendingAction?.status === 429 && Number(pendingAction.retryAt) > Date.now()) {
    const error = new Error('WB ограничил запросы. Повтор после ' + new Date(pendingAction.retryAt).toLocaleTimeString('ru-RU', {timeZone:'Asia/Almaty'}));
    error.status = 429;
    error.retryAt = pendingAction.retryAt;
    throw error;
  }
  const token = await tokenFor(marketName);
  if (!token) throw new Error((marketName === 'WB2' ? 'WB_TOKEN_2' : 'WB_TOKEN') + ' не настроен');
  const actionPath = action === 'pause' ? '/adv/v0/pause' : action === 'start' ? '/adv/v0/start' : '/adv/v0/stop';
  try { if (action !== 'pause' || currentStatus === 9) await request(ADVERT_API + actionPath + '?id=' + encodeURIComponent(id), token); } catch(error) {
    await pool.query("UPDATE wb_ad_limits SET last_action_error=$3 WHERE market=$1 AND campaign_id=$2",[marketName,id,actionErrorText(error)]);
    throw error;
  }
  const status = action === 'pause' ? (currentStatus === 4 ? 4 : 11) : action === 'start' ? 9 : 7;
  const now = Date.now();
  await pool.query(
    `INSERT INTO wb_ad_limits(
       market,campaign_id,daily_limit,enabled,schedule_enabled,start_time,updated_at,
       auto_paused,auto_paused_day,manual_paused,last_action_type,last_action_at,last_action_error
     ) VALUES($1,$2,0,FALSE,FALSE,'09:00',$4,FALSE,'',$3,$5,$4,'')
     ON CONFLICT(market,campaign_id) DO UPDATE SET
       auto_paused=FALSE,
       auto_paused_day='',
       manual_paused=EXCLUDED.manual_paused,
       stock_paused=CASE WHEN EXCLUDED.manual_paused THEN wb_ad_limits.stock_paused ELSE FALSE END,stock_hold=CASE WHEN EXCLUDED.manual_paused THEN wb_ad_limits.stock_hold ELSE NULL END,week_paused=FALSE,
       last_action_type=EXCLUDED.last_action_type,
       last_action_at=EXCLUDED.last_action_at,
       last_action_error='',
       updated_at=EXCLUDED.updated_at`,
    [marketName, id, action === 'pause', now, action],
  );
  await setStoredCampaignStatus(marketName, id, status);
  if(status!==9)await priceControl.paused(marketName,id);
  res.json({ ok: true, market: marketName, campaignId: id, action, status });
}));

async function enforce(marketName, snapshot, { allowSchedule = true, allowStarts = true } = {}) {
  if(!snapshot?.campaigns?.length)return;
  const configured=await rules(marketName);
  const inventory=await inventoryFor(marketName,snapshot.campaigns,configured);
  // Zero-stock protection also applies to campaigns without saved budget rules.
  for (const campaign of snapshot?.campaigns || []) if (!configured.has(Number(campaign.id)))
    configured.set(Number(campaign.id), { campaignId: Number(campaign.id), lowStockMode: 'warn' });
  const testManaged = new Set(await wbCampaignGroups.experiments.managedIds(marketName));
  const priceIds=new Set((await priceControl.records(marketName)).filter(r=>r.cid).map(r=>Number(r.cid)));
  for(const id of priceIds)testManaged.add(id);
  const enabled = [...configured.values()];
  if (!enabled.length) return;
  const byId = new Map((snapshot?.campaigns || []).map(row => [Number(row.id), row]));
  const token = await tokenFor(marketName);
  const day = localDate();
  const localClock = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Qyzylorda', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date());
  const snapshotIsToday = snapshot?.day === day;
  const overLimit = rule => {
    const row = byId.get(Number(rule.campaignId));
    return snapshotIsToday && rule.enabled && Number(rule.dailyLimit) > 0 && Boolean(row)
      && Math.max(Number(row?.todaySpend) || 0, Number(row?.maxTodaySpend) || 0) >= Number(rule.dailyLimit);
  };
  // Spend protection runs before starts, even when a later campaign cannot start.
  enabled.sort((a, b) => Number(overLimit(b) || inventory.get(Number(b.campaignId))?.allEmpty) - Number(overLimit(a) || inventory.get(Number(a.campaignId))?.allEmpty));
  for (const rule of enabled) {
    const row = byId.get(Number(rule.campaignId));
    const now = Date.now();
    const pendingError=actionErrorInfo(rule.lastActionError);
    if(Number(pendingError?.retryAt)>now)continue;
    await pool.query(
      'UPDATE wb_ad_limits SET last_checked_at=$3 WHERE market=$1 AND campaign_id=$2',
      [marketName, rule.campaignId, now],
    );
    if (!row) continue;

    // A manual pause is a hard opt-out from every automatic start. It is
    // cleared only by the explicit "Возобновить" action in the app.
    const stock = inventory.get(Number(row.id));
    // Existing paused campaigns acquire a durable hold before any new start.
    if(rule.stockPaused&&!rule.stockHold&&stock?.stockHold&&stock.known){
      await pool.query('UPDATE wb_ad_limits SET stock_hold=$3 WHERE market=$1 AND campaign_id=$2 AND stock_paused AND stock_hold IS NULL',[marketName,row.id,stock.stockHold]);
    }
    const stockReason = stockBlock(stock, rule);
    const mustPause = rule.manualPaused || (stock?.known && (stock.allEmpty || (rule.lowStockMode === 'pause' && stock.allRisky))) || (rule.stockPaused && !stock?.recoveryReady);
    if (mustPause && active(row)) {
      // Save pause intent before the external request so schedules cannot undo it.
      if (!rule.manualPaused) await pool.query(
        `INSERT INTO wb_ad_limits(market,campaign_id,daily_limit,enabled,updated_at,stock_paused,stock_hold)
         VALUES($1,$2,0,FALSE,$3,TRUE,$4) ON CONFLICT(market,campaign_id)
         DO UPDATE SET stock_paused=TRUE,stock_hold=COALESCE(wb_ad_limits.stock_hold,EXCLUDED.stock_hold)`, [marketName,row.id,Date.now(),stock?.stockHold||null]);
      try {
        await request(ADVERT_API + '/adv/v0/pause?id=' + encodeURIComponent(row.id), token);
        await setStoredCampaignStatus(marketName, row.id, 11);if(priceIds.has(Number(row.id)))await priceControl.paused(marketName,row.id);
        await pool.query(`UPDATE wb_ad_limits SET last_action_type=$3,last_action_at=$4,last_action_error=''
          WHERE market=$1 AND campaign_id=$2`,[marketName,row.id,rule.manualPaused?'pause':'stock_pause',Date.now()]);
      } catch (error) {
        await pool.query('UPDATE wb_ad_limits SET last_action_error=$3 WHERE market=$1 AND campaign_id=$2',
          [marketName,row.id,actionErrorText(error)]);
        
      }
      continue;
    }
    if (rule.manualPaused) continue;
    if (mustPause) continue;
    if(rule.stockPaused && !testManaged.has(Number(row.id))){
      // Only confirmed receipt + present reserve can release a shortage pause.
      if(!allowStarts||stockReason||overLimit(rule)||!stock?.recoveryReady||
        (rule.autoPaused&&String(rule.autoPausedDay||'')===day)||
        (rule.scheduleEnabled&&(!allowSchedule||localClock<String(rule.startTime||'09:00'))))continue;
      if(![4,9,11].includes(Number(row.status)))continue;
      try{
        if(!await campaignReady(pool,marketName,row.id)||(await rules(marketName)).get(Number(row.id))?.manualPaused)continue;
        if(!active(row))await request(ADVERT_API+'/adv/v0/start?id='+encodeURIComponent(row.id),token);
        await pool.query("UPDATE wb_ad_limits SET stock_paused=FALSE,stock_hold=NULL,week_paused=FALSE,auto_paused=FALSE,auto_paused_day='',last_action_type='stock_resume',last_action_at=$3,last_action_error='' WHERE market=$1 AND campaign_id=$2 AND NOT manual_paused",[marketName,row.id,Date.now()]);
        await setStoredCampaignStatus(marketName,row.id,9);
      }catch(error){await pool.query('UPDATE wb_ad_limits SET last_action_error=$3 WHERE market=$1 AND campaign_id=$2',[marketName,row.id,actionErrorText(error)]);}
      continue;
    }

    // Rotation owns automatic starts; stock/manual/budget stops retain priority.
    if (testManaged.has(Number(row.id))) {
      if (active(row) && overLimit(rule)) {
        try {await request(ADVERT_API+'/adv/v0/pause?id='+encodeURIComponent(row.id),token);await setStoredCampaignStatus(marketName,row.id,11);if(priceIds.has(Number(row.id)))await priceControl.paused(marketName,row.id);await pool.query("UPDATE wb_ad_limits SET auto_paused=TRUE,auto_paused_day=$3,last_action_type='auto_pause',last_action_at=$4 WHERE market=$1 AND campaign_id=$2",[marketName,row.id,day,Date.now()]);}
        catch(error){await pool.query('UPDATE wb_ad_limits SET last_action_error=$3 WHERE market=$1 AND campaign_id=$2',[marketName,row.id,actionErrorText(error)]);}
      }
      continue;
    }

    // Resume only campaigns paused by this limiter. A campaign paused manually
    // in WB or in the app must remain paused.
    if (allowStarts && !stockReason && !overLimit(rule) && rule.autoPaused && String(rule.autoPausedDay || '') !== day && !rule.scheduleEnabled) {
      if ([4, 11].includes(Number(row.status))) {
        try {
          if(!await campaignReady(pool,marketName,row.id))continue;
          if((await rules(marketName)).get(Number(row.id))?.manualPaused)continue;
          await request(ADVERT_API + '/adv/v0/start?id=' + encodeURIComponent(row.id), token);
          await pool.query(
            "UPDATE wb_ad_limits SET auto_paused=FALSE,auto_paused_day='',last_action_at=$3,last_action_type='auto_start',last_action_error='' WHERE market=$1 AND campaign_id=$2",
            [marketName, row.id, Date.now()],
          );
          await setStoredCampaignStatus(marketName, row.id, 9);
          console.info('WB ads auto-resumed', marketName, row.id, day);
        } catch (error) {
          await pool.query(
            'UPDATE wb_ad_limits SET last_action_error=$3 WHERE market=$1 AND campaign_id=$2',
            [marketName, row.id, actionErrorText(error)],
          );
          
          continue;
        }
        continue;
      }
      if (active(row)) {
        await pool.query(
          "UPDATE wb_ad_limits SET auto_paused=FALSE,auto_paused_day='',last_action_type='already_started',last_action_error='' WHERE market=$1 AND campaign_id=$2",
          [marketName, row.id],
        );
      }
    }

    const scheduledToday = String(rule.lastScheduledStartDay || '') === day;
    const scheduleDue = allowStarts && !stockReason && allowSchedule && !overLimit(rule) && rule.scheduleEnabled && localClock >= String(rule.startTime || '09:00') && !scheduledToday;
    if (scheduleDue) {
      // Never undo today's limiter pause. A completed campaign (status 7) is not restartable.
      if (rule.autoPaused && String(rule.autoPausedDay || '') === day) continue;
      try {
        if ([4, 11].includes(Number(row.status))) {
          if(!await campaignReady(pool,marketName,row.id))continue;
          if((await rules(marketName)).get(Number(row.id))?.manualPaused)continue;
          await request(ADVERT_API + '/adv/v0/start?id=' + encodeURIComponent(row.id), token);
          await setStoredCampaignStatus(marketName, row.id, 9);
        }
        if (active(row) || [4, 11].includes(Number(row.status))) {
          await pool.query(
            "UPDATE wb_ad_limits SET last_scheduled_start_day=$3,auto_paused=FALSE,auto_paused_day='',last_action_at=$4,last_action_type='scheduled_start',last_action_error='' WHERE market=$1 AND campaign_id=$2",
            [marketName, row.id, day, Date.now()],
          );
          console.info('WB ads scheduled start', marketName, row.id, day, rule.startTime);
        }
      } catch (error) {
        await pool.query(
          'UPDATE wb_ad_limits SET last_action_error=$3 WHERE market=$1 AND campaign_id=$2',
          [marketName, row.id, actionErrorText(error)],
        );
        
        continue;
      }
    }

    if (!active(row) || !overLimit(rule)) continue;
    const enforcementSpend = Math.max(Number(row.todaySpend) || 0, Number(row.maxTodaySpend) || 0);
    try {
      await request(ADVERT_API + '/adv/v0/pause?id=' + encodeURIComponent(row.id), token);
      await pool.query(
        "UPDATE wb_ad_limits SET last_checked_at=$3,last_action_at=$3,last_action_error='',auto_paused=TRUE,auto_paused_day=$4,last_action_type='auto_pause' WHERE market=$1 AND campaign_id=$2",
        [marketName, row.id, Date.now(), day],
      );
      await setStoredCampaignStatus(marketName, row.id, 11);if(priceIds.has(Number(row.id)))await priceControl.paused(marketName,row.id);
      console.info('WB ads auto-paused', marketName, row.id, enforcementSpend, Number(rule.dailyLimit));
    } catch (error) {
      await pool.query(
        'UPDATE wb_ad_limits SET last_checked_at=$3,last_action_error=$4 WHERE market=$1 AND campaign_id=$2',
        [marketName, row.id, Date.now(), actionErrorText(error)],
      );
    }
  }
}

async function experimentStartBlock(m,id,expectedNmId,autoPrepare=false,byPrice=false){
 const snap=await storedSnapshot(m),row=snap?.campaigns?.find(r=>Number(r.id)===id),rule=(await rules(m)).get(id)||{};
 if(expectedNmId&&(!Array.isArray(row?.nmIds)||row.nmIds.length!==1||String(row.nmIds[0])!==String(expectedNmId)))return 'Состав кампании изменился. Остановите тест и проверьте артикул.';
 if(rule.manualPaused)return 'Ручная пауза: возобновите кампанию вручную и снова поставьте на паузу в WB перед тестом.';
 // Price-controlled campaigns may resume only after a confirmed receipt
 // and the retained stock reserve. Manual stop always wins.
 if(!byPrice&&rule.weekPaused)return 'Защита запаса: возобновите кампанию вручную.';
 if(rule.stockPaused&&!autoPrepare)return 'Автозапуск заблокирован защитой остатков.';
 const capped=rule.enabled&&Number(rule.dailyLimit)>0;
 if(autoPrepare&&!capped){if(!(snap?.listAt||snap?.updatedAt)||Date.now()-Number(snap.listAt||snap.updatedAt)>70*60*1000)return 'Ожидаем актуального состава кампании WB.';}
 else {
  // WB fullstats can only refresh once an hour. A fresh per-campaign
  // observation is authoritative even if an unrelated endpoint is cooling down.
  const observed=Number(row?.statsUpdatedAt||0);
  const maxAge=autoPrepare&&observed?70*60000:20*60000;
  const fresh=observed&&Date.now()-observed<=maxAge&&localDate(observed)===localDate()&&!row.statsStale;
  const fallback=!observed&&((!snap?.listAt&&!row?.statsStale)||Number(row?.status)===4)&&
   !snap?.lastError&&!snap?.listDelay?.message&&!snap?.statsDelay?.message&&snap?.updatedAt&&Date.now()-snap.updatedAt<=20*60000;
  if(snap?.day!==localDate()||!(fresh||fallback))return 'Для проверки лимита нужны свежие данные расхода WB за сегодня. Повтор автоматически.';
 }
 const stock=(await inventoryFor(m,row?[row]:[])).get(id),reason=stockBlock(stock,rule);if(reason)return reason;
 if(rule.stockPaused&&(!stock?.known||!(stock.available>0)||(rule.lowStockMode==='pause'&&stock.allRisky)))return 'Автозапуск заблокирован защитой остатков.';
 if(!autoPrepare&&(!rule.enabled||Number(rule.dailyLimit)<=0))return 'Задайте каждой кампании дневной лимит и включите остановку по лимиту.';
 if(rule.scheduleEnabled)return 'Отключите отдельный ежедневный запуск кампании: расписанием управляет тест.';
 if(rule.autoPausedDay===localDate()&&rule.autoPaused)return 'Дневной лимит уже достигнут.';
 if(rule.enabled&&Number(rule.dailyLimit)>0&&Math.max(Number(row?.todaySpend)||0,Number(row?.maxTodaySpend)||0)>=Number(rule.dailyLimit))return 'Дневной лимит уже достигнут.';
 return '';
}
const statusReads=new Map();
async function experimentStatuses(m,ids){
 const token=await tokenFor(m),key=adTokenHash(token);
 if(!statusReads.has(key))statusReads.set(key,(async()=>{
  let cached=await readAdStatusCache(pool,token);
  if(!cached?.payload||Number(cached.next_allowed_at)<=Date.now()){
   const data=await request(ADVERT_API+STATUS_ENDPOINT,token),rows=campaignRows(data).map(r=>({id:campaignId(r),status:Number(r.status??r.statusId)}));
   if(!rows.length)throw Error('WB вернул пустой список статусов кампаний.');
   await saveAdStatusCache(pool,token,rows);cached=await readAdStatusCache(pool,token);
  }
  return cached;
 })().finally(()=>statusReads.delete(key)));
 const cache=await statusReads.get(key),rows=(cache.payload||[]).filter(r=>ids.includes(Number(r.id)));
 for(const row of rows)await setStoredCampaignStatus(m,Number(row.id),Number(row.status));
 return {rows,observedAt:Number(cache.observed_at),nextAt:Number(cache.next_allowed_at)};
}
const wbCampaignGroups=createWbAdGroups({db:pool,snapshot:storedSnapshot,experimentIO:{
 validate:async(m,ids,plan)=>{if((await priceControl.records(m)).some(r=>r.cid&&ids.map(Number).includes(Number(r.cid))))throw Object.assign(Error('Кампанией управляет диапазон цены'),{status:409});const snap=await storedSnapshot(m),rows=ids.map(id=>snap?.campaigns?.find(r=>Number(r.id)===id)),nms=rows.map(r=>r?.nmIds);if(nms.some(n=>!Array.isArray(n)||n.length!==1)||new Set(nms.map(n=>String(n[0]))).size!==1){const e=new Error('Для теста выберите кампании одного и того же артикула WB, по одному товару в каждой.');e.status=409;throw e;}for(const id of plan?.autoPrepare?[]:ids){const reason=await experimentStartBlock(m,id);if(reason){const e=new Error(reason);e.status=409;throw e;}}return {nmId:nms[0][0]};},
 prepare:async(c,m,ids)=>{for(const id of ids)await c.query(`INSERT INTO wb_ad_limits(market,campaign_id,updated_at) VALUES($1,$2,$3) ON CONFLICT(market,campaign_id) DO UPDATE SET schedule_enabled=FALSE,updated_at=$3`,[m,id,Date.now()]);},
 finish:async(m,ids)=>{for(const id of ids)await pool.query("UPDATE wb_ad_limits SET manual_paused=TRUE,auto_paused=FALSE,auto_paused_day='',updated_at=$3 WHERE market=$1 AND campaign_id=$2",[m,id,Date.now()]);},
 forMarket:(m,plan)=>({
  protocol:'count-v1',
  read:ids=>experimentStatuses(m,ids),
  gate:async id=>await campaignReady(pool,m,id)?experimentStartBlock(m,id,plan.nmId,plan.autoPrepare===true):'Сначала настройте кампанию',
  action:async(id,action)=>{if(action==='start'&&(await rules(m)).get(Number(id))?.manualPaused)throw Error('Ручной стоп');await request(ADVERT_API+'/adv/v0/'+action+'?id='+encodeURIComponent(id),await tokenFor(m));}
 })
}});
wbAdsRouter.use('/promotion/groups',wbCampaignGroups.router);

const adMarkets=()=>config.storeProfile==='WB3'?['WB']:['WB','WB2'];
const wbQueryHistory=createWbQueryHistory({db:pool,tokenFor,request,snapshot:storedSnapshot,markets:adMarkets()});
wbAdsRouter.use('/promotion/queries',wbQueryHistory.router);

export function startWbAdsLimitLoop() {
  wbQueryHistory.start();
  let priceRunning=false;
  const runPrices=async()=>{
    if(priceRunning)return;
    priceRunning=true;
    try{
      for(const m of adMarkets())
        await priceControl.run(m).catch(e=>console.warn('WB price ads',m,e.message));
    }finally{priceRunning=false}
  };
  setTimeout(runPrices,15000).unref();
  setInterval(runPrices,60000).unref();
  const running = new Set();
  const scheduleRetry = (marketName, retryAt) => {
    const at = Number(retryAt || 0);
    if (at <= Date.now()) return;
    const current = retryTimers.get(marketName);
    if (current?.at === at) return;
    if (current?.timer) clearTimeout(current.timer);
    const timer = setTimeout(async () => {
      retryTimers.delete(marketName);
      await runMarket(marketName);
    }, Math.max(1000, at - Date.now() + 1000));
    timer.unref();
    retryTimers.set(marketName, { at, timer });
    console.info('WB ads retry scheduled', marketName, new Date(at).toISOString());
  };
  const runMarket = async marketName => {
    if (running.has(marketName)) return;
    running.add(marketName);
    try {
      // Scheduled starts use the persisted campaign ID and stock snapshot before
      // refreshing the campaign list. WB applies limits per endpoint, so a 429
      // from the list endpoint must not suppress a due start action.
      const previous = await storedSnapshot(marketName);
      await enforce(marketName, previous, { allowSchedule: true, allowStarts: true });
      const snapshot = await refreshMarket(marketName);
      // Reconcile again only when WB actually supplied new list/stat data.
      // The independent one-minute rotation worker owns test transitions.
      if(snapshot && (!previous || snapshot.listAt!==previous.listAt || snapshot.statsAt!==previous.statsAt || snapshot.day!==previous.day))
        await enforce(marketName, snapshot, { allowStarts: !snapshot?.lastError && !snapshot?.listDelay?.message && !snapshot?.statsDelay?.message });
      const pendingRules=await rules(marketName);
      const retries=[Number(snapshot?.nextAttemptAt||0),Number(snapshot?.listDelay?.retryAt||0),Number(snapshot?.statsDelay?.retryAt||0),...[...pendingRules.values()].map(r=>Number(actionErrorInfo(r.lastActionError)?.retryAt)||0)].filter(at=>at>Date.now());
      if(retries.length){scheduleRetry(marketName,Math.min(...retries));return;}
      if (Number(snapshot?.nextAttemptAt || 0) > Date.now()) {
        scheduleRetry(marketName, snapshot.nextAttemptAt);
        return;
      }

    } catch (error) {
      if (Number(error?.status) === 429) {
        console.warn('WB ads rate limited', marketName, error?.endpoint || '', error?.limitSource || 'unknown', error?.retryAt ? new Date(Number(error.retryAt)).toISOString() : '');
      } else {
        console.error('WB ads refresh', marketName, error);
      }
      scheduleRetry(marketName, error?.retryAt);
    } finally {
      running.delete(marketName);
    }
  };
  const run = async () => {
    // Cabinets run sequentially. If one is throttled, it cannot cause a burst on the other one.
    for (const marketName of adMarkets()) {
      await runMarket(marketName);
    }
  };
  const startupTimer = setTimeout(() => void run(), STARTUP_DELAY_MS);
  startupTimer.unref();
  // Rotation is independent of a throttled statistics refresh. Persisted retryAt
  // and row locks prevent duplicate actions and survive process restarts.
  const experimentTimer=setInterval(()=>{void (async()=>{for(const m of adMarkets())await wbCampaignGroups.experiments.run(m);})().catch(e=>console.error('WB ad test worker',e));},60000);
  experimentTimer.unref();
  const timer = setInterval(() => void run(), CHECK_MS);
  timer.unref();
  return timer;
}
