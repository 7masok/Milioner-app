import express from 'express';
import crypto from 'node:crypto';
import {AsyncLocalStorage} from 'node:async_hooks';
import {pool} from './db.js';
import {createPerformanceCache} from './ozon-performance-cache.js';
import {createPerformanceJobs} from './ozon-performance-jobs.js';
import {createPerformanceDaily} from './ozon-performance-daily.js';
import { asyncRoute, requireTrustedOrigin } from './http.js';

const HOST = 'https://api-performance.ozon.ru';
const CACHE_MS = 15 * 60 * 1000;
let statsChain = Promise.resolve();
let access = { value: '', exp: 0 };
let performanceCooldown = { until: 0, error: '' };

export const ozonPerformanceRouter = express.Router();

function credentials() {
  const clientId = String(process.env.OZON_PERFORMANCE_CLIENT_ID || '').trim();
  const clientSecret = String(process.env.OZON_PERFORMANCE_CLIENT_SECRET || '').trim();
  if (!clientId || !clientSecret) return null;
  return { clientId, clientSecret };
}

export function parseOzonMoney(value) {
  const n = Number(String(value ?? '').replace(/\s/g, '').replace(',', '.'));
  return Number.isFinite(n) ? n : 0;
}

function addSkuSpend(bySku, row, spentValue) {
  const sku = String(row?.sku || row?.SKU || row?.productSku || row?.product_sku || '').trim();
  const spent = parseOzonMoney(spentValue);
  if (!sku || spent <= 0) return;
  const prev = bySku.get(sku) || { sku, title: '', spent: 0, orders: 0 };
  prev.spent += spent;
  prev.orders += parseOzonMoney(row?.orders ?? row?.modelOrders ?? row?.cpcOrders);
  if (!prev.title && (row?.title || row?.name)) prev.title = String(row.title || row.name);
  bySku.set(sku, prev);
}

export function skuSpendFromReport(payload) {
  const bySku = new Map();
  if (!payload || typeof payload !== 'object') return [];
  for (const block of Object.values(payload)) {
    const list = Array.isArray(block?.report?.rows) ? block.report.rows : [];
    for (const row of list) addSkuSpend(bySku, row, row?.moneySpent ?? row?.expense ?? row?.MoneySpent ?? row?.cost);
  }
  return [...bySku.values()];
}

export function skuSpendFromSkuStats(payload) {
  const bySku = new Map();
  for (const row of Array.isArray(payload?.rows) ? payload.rows : []) addSkuSpend(bySku, row, row?.expense);
  return [...bySku.values()];
}

function reportCandidateRows(payload) {
  const rows = [];
  const seen = new Set();
  const walk = value => {
    if (!value || typeof value !== 'object' || seen.has(value)) return;
    seen.add(value);
    if (Array.isArray(value)) {
      for (const item of value) {
        if (item && typeof item === 'object' && ('sku' in item || 'SKU' in item || 'productSku' in item || 'product_sku' in item)) rows.push(item);
        else walk(item);
      }
      return;
    }
    for (const child of Object.values(value)) walk(child);
  };
  walk(payload);
  return rows;
}

export function skuSpendFromCsv(text) {
  const lines = String(text || '').split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const headerAt = lines.findIndex(line => /(^|[;,])sku([;,]|$)/i.test(line));
  if (headerAt < 0) return [];
  const delimiter = lines[headerAt].includes(';') ? ';' : ',';
  const header = lines[headerAt].split(delimiter).map(cell => cell.trim().toLowerCase());
  const skuIndex = header.findIndex(cell => cell === 'sku' || cell.startsWith('sku'));
  const spentIndex = header.findIndex(cell => /расход|списан|moneyspent|expense|затрат/.test(cell) && !/выруч|продаж|стоим/.test(cell));
  const ordersIndex = header.findIndex(cell => cell === 'orders' || cell === 'заказы' || cell.startsWith('заказы'));
  const titleIndex = header.findIndex(cell => /название|title|^name$/.test(cell));
  if (skuIndex < 0 || spentIndex < 0) return [];
  const bySku = new Map();
  for (const line of lines.slice(headerAt + 1)) {
    const cells = line.split(delimiter).map(cell => cell.trim().replace(/^"|"$/g, ''));
    const sku = String(cells[skuIndex] || '').trim();
    if (!/^\d{4,}$/.test(sku)) continue;
    addSkuSpend(bySku, {
      sku,
      title: titleIndex >= 0 ? cells[titleIndex] : '',
      orders: ordersIndex >= 0 ? cells[ordersIndex] : 0
    }, cells[spentIndex]);
  }
  return [...bySku.values()];
}

function spendFromPayload(payload) {
  if (typeof payload?.csv === 'string') return skuSpendFromCsv(payload.csv);
  const parsed = skuSpendFromReport(payload);
  return parsed.length ? parsed : skuSpendFromProductReport(payload);
}

export function skuSpendFromProductReport(payload) {
  const bySku = new Map();
  for (const row of reportCandidateRows(payload)) {
    const candidates = [
      row?.expense,
      row?.moneySpent,
      row?.cpcExpense,
      row?.cpc_expense,
      row?.expenseCpc,
      row?.searchPromoExpense,
      row?.cpoExpense,
      row?.cpo_expense,
      row?.promotionExpense,
      row?.['Расход']
    ];
    let spent = 0;
    for (const value of candidates) {
      const amount = parseOzonMoney(value);
      if (amount > 0) { spent = amount; break; }
    }
    addSkuSpend(bySku, row, spent);
  }
  return [...bySku.values()];
}

function validDay(value) {
  return /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(value + 'T00:00:00Z'));
}

function enqueue(task) {
  const run = statsChain.then(task, task);
  statsChain = run.then(() => {}, () => {});
  return run;
}

function nextMoscowReset() {
  const shifted = new Date(Date.now() + 3 * 60 * 60 * 1000);
  return Date.UTC(shifted.getUTCFullYear(), shifted.getUTCMonth(), shifted.getUTCDate() + 1) - 3 * 60 * 60 * 1000 + 5 * 60 * 1000;
}

function performanceError(path, status, text) {
  const reason = String(text || '').replace(/client_secret\":\"[^\"]+/g, 'client_secret\":\"[hidden]').slice(0, 240);
  const error = new Error('Ozon Performance ' + path + ': HTTP ' + status + (reason ? ' · ' + reason : ''));
  error.status = status;
  if (status === 429 && /дневн.*лимит|daily limit|максимум\s*720|превышен дневной лимит/i.test(reason)) {
    error.code = 'DAILY_LIMIT';
    error.retryAt = nextMoscowReset();
    error.userMessage = 'Дневной лимит Ozon Performance исчерпан';
  } else if (status === 429) {
    error.code = 'RATE_LIMIT';
    error.retryAt = Date.now() + 60_000;
    error.userMessage = 'Ozon Performance временно ограничил запросы';
  } else if (status === 400 && /today or yesterday|только.*сегодня|только.*вчера/i.test(reason)) {
    error.code = 'TODAY_YESTERDAY_ONLY';
    error.userMessage = 'Этот метод Ozon доступен только за сегодня или вчера';
  }
  return error;
}

async function api(token, path, body, attempt = 0) {
  if(performanceCooldown.until>Date.now())throw Object.assign(new Error(performanceCooldown.error),{code:'COOLDOWN',retryAt:performanceCooldown.until,userMessage:performanceCooldown.error});
  const response = await fetch(HOST + path, {
    method: body ? 'POST' : 'GET',
    headers: {
      Accept: 'application/json',
      Authorization: 'Bearer ' + token,
      ...(body ? { 'Content-Type': 'application/json' } : {})
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(40000)
  });
  const text = await response.text();
  if (response.status === 429) {
    const error = performanceError(path, response.status, text);
    const raw=response.headers.get('Retry-After'),seconds=Number(raw),headerAt=raw?(Number.isFinite(seconds)?Date.now()+seconds*1000:Date.parse(raw)):0;
    error.retryAt=Math.max(Number(error.retryAt)||0,Number(headerAt)||0);
    performanceCooldown={until:error.retryAt||Date.now()+60000,error:error.userMessage||error.message};
    if (error.code === 'DAILY_LIMIT') throw error;
    throw error;
  }
  if (!response.ok) throw performanceError(path, response.status, text);
  return text ? JSON.parse(text) : {};
}

async function tokenFor() {
  const creds = credentials();
  if (!creds) return '';
  if (access.value && Date.now() < access.exp - 30_000) return access.value;
  const response = await fetch(HOST + '/api/client/token', {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify({ client_id: creds.clientId, client_secret: creds.clientSecret, grant_type: 'client_credentials' }),
    signal: AbortSignal.timeout(25000)
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok || !body.access_token) {
    const error = new Error('Ozon Performance: не удалось войти');
    error.status = 502;
    throw error;
  }
  access = { value: body.access_token, exp: Date.now() + (Number(body.expires_in) || 1800) * 1000 };
  return access.value;
}

const CAMPAIGN_BATCH = 10;
let campaignGroupsCache = { at: 0, groups: null };

function campaignBatches(ids) {
  const batches = [];
  for (let index = 0; index < ids.length; index += CAMPAIGN_BATCH) batches.push(ids.slice(index, index + CAMPAIGN_BATCH));
  return batches;
}

async function campaignGroups(token) {
  if (campaignGroupsCache.groups && Date.now() - campaignGroupsCache.at < CACHE_MS) return campaignGroupsCache.groups;
  const groups = { SKU: [], SEARCH_PROMO: [], skuByPayment: {} };
  for (let page = 1; page <= 5; page++) {
    const body = await api(token, '/api/client/campaign?page=' + page + '&pageSize=200');
    const list = Array.isArray(body.list) ? body.list : [];
    for (const row of list) {
      const type = String(row?.advObjectType || '');
      const id = String(row?.id || '').trim();
      if (!id || (type !== 'SKU' && type !== 'SEARCH_PROMO')) continue;
      groups[type].push(id);
      if (type === 'SKU') {
        const payment = String(row?.paymentType || 'UNKNOWN');
        groups.skuByPayment[payment] = groups.skuByPayment[payment] || [];
        groups.skuByPayment[payment].push(id);
      }
    }
    if (list.length < 200) break;
  }
  groups.SKU = [...new Set(groups.SKU)];
  groups.SEARCH_PROMO = [...new Set(groups.SEARCH_PROMO)];
  for (const payment of Object.keys(groups.skuByPayment)) groups.skuByPayment[payment] = [...new Set(groups.skuByPayment[payment])];
  campaignGroupsCache = { at: Date.now(), groups };
  return groups;
}

function mergeSkuRows(bySku, rows) {
  for (const row of rows || []) {
    const prev = bySku.get(row.sku) || { sku: row.sku, title: '', spent: 0, orders: 0 };
    prev.spent += Number(row.spent) || 0;
    prev.orders += Number(row.orders) || 0;
    if (!prev.title && row.title) prev.title = row.title;
    bySku.set(row.sku, prev);
  }
}

function moscowRange(from, to) {
  return {
    from: from + 'T00:00:00+03:00',
    to: to + 'T23:59:59+03:00'
  };
}

async function directSkuRows(token, from, to) {
  const groups = await campaignGroups(token);
  const paymentGroups = Object.values(groups.skuByPayment || {}).filter(ids => ids.length);
  if (!paymentGroups.length) {
    const error = new Error('Ozon Performance /api/client/statistics/products/sku: empty campaigns');
    error.code = 'EMPTY_CAMPAIGNS';
    throw error;
  }
  const rows = [];
  for (const ids of paymentGroups) for (const batch of campaignBatches(ids)) {
    const body = await api(token, '/api/client/statistics/products/sku', {
      campaignIds: batch,
      dateFrom: from,
      dateTo: to
    });
    if (!Array.isArray(body?.rows)) throw new Error('Ozon Performance: неизвестный формат статистики по SKU');
    rows.push(...skuSpendFromSkuStats(body));
  }
  return rows;
}

async function pollReport(token, uuid, label) {
  const started = Date.now();
  let link = '';
  await new Promise(resolve => setTimeout(resolve, 4000));
  while (Date.now() - started < 100_000) {
    const status = await api(token, '/api/client/statistics/' + encodeURIComponent(uuid));
    const state = String(status.state || '');
    if (state === 'OK' && status.link) { link = String(status.link); break; }
    if (state === 'ERROR' || state === 'FAILED') {
      const error = new Error('Ozon Performance: ' + label + ' не собрался' + (status.error ? ' · ' + String(status.error).slice(0,180) : ''));
      error.code = 'REPORT_FAILED';
      throw error;
    }
    await new Promise(resolve => setTimeout(resolve, 7000));
  }
  if (!link) {
    const error = new Error('Ozon Performance: ' + label + ' не готов');
    error.code = 'REPORT_TIMEOUT';
    throw error;
  }
  return link;
}

async function downloadReport(token, link) {
  const path = link.startsWith('http') ? link.slice(HOST.length) : link;
  const reportPath = path.startsWith('/') ? path : '/' + path;
  const response = await fetch(HOST + reportPath, {
    headers: { Accept: 'application/json, text/csv, */*', Authorization: 'Bearer ' + token },
    signal: AbortSignal.timeout(40000)
  });
  const text = await response.text();
  if (!response.ok) throw performanceError(reportPath, response.status, text);
  const trimmed = text.trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) return JSON.parse(trimmed);
  return { csv: text };
}

async function productReportRows(token, from, to) {
  return componentReport(token, from, to, '/api/client/statistic/products/generate/json', moscowRange(from, to), 'товарный отчёт');
}

async function promoReportRows(token, from, to, kind) {
  const range = moscowRange(from, to);
  const query = new URLSearchParams();
  query.set('timeBounds.from', range.from);
  query.set('timeBounds.to', range.to);
  const label = kind === 'orders' ? 'отчёт заказов оплаты за заказ' : 'отчёт оплаты за заказ';
  const rows = await componentReport(token, from, to, '/api/client/statistics/all_sku_promo/' + kind + '/generate?' + query.toString(), undefined, label);
  return { rows, hint: rows.length ? '' : 'report-without-sku-spend' };
}

async function allSkuPromoRows(token, from, to, notes) {
  let products = { rows: [], hint: '' };
  try {
    products = await promoReportRows(token, from, to, 'products');
    if (products.rows.length) return products.rows;
  } catch (error) {
    if (error.code === 'DAILY_LIMIT' || error.code === 'COOLDOWN') throw error;
    notes.push(String(error.message || error).slice(0, 180));
  }
  const orders = await promoReportRows(token, from, to, 'orders');
  if (!orders.rows.length) notes.push('оплата за заказ без SKU: ' + [products.hint, orders.hint].filter(Boolean).join(' | ').slice(0, 220));
  return orders.rows;
}

async function statisticsReportRows(token, from, to, campaigns) {
  return componentReport(token, from, to, '/api/client/statistics/json', {
    campaigns,
    dateFrom: from,
    dateTo: to,
    groupBy: 'DATE'
  }, 'отчёт по кампаниям');
}

function reportListRejected(error) {
  return error?.status === 400 && /forbidden for the transferred list|invalidargument|empty campaigns/i.test(String(error?.message || ''));
}

async function campaignStatisticsRows(token, from, to, notes) {
  const groups = await campaignGroups(token);
  const rows = [];
  for (const ids of Object.values(groups.skuByPayment || {})) {
    for (const batch of campaignBatches(ids)) {
      if (performanceCooldown.until > Date.now()) {
        const error = new Error(performanceCooldown.error || 'Ozon Performance временно недоступен');
        error.code = 'COOLDOWN';
        error.retryAt = performanceCooldown.until;
        error.userMessage = performanceCooldown.error;
        throw error;
      }
      try {
        rows.push(...await statisticsReportRows(token, from, to, batch));
      } catch (error) {
        if (error.code === 'DAILY_LIMIT' || error.code === 'COOLDOWN') throw error;
        if (!reportListRejected(error)) throw error;
        notes.push(String(error.message || error).slice(0, 240));
      }
    }
  }
  return rows;
}

function directRangeAllowed(from, to) {
  if (from !== to) return false;
  const shifted = new Date(Date.now() + 3 * 60 * 60 * 1000);
  const today = shifted.toISOString().slice(0, 10);
  const yesterday = new Date(shifted.getTime() - 86400000).toISOString().slice(0, 10);
  return from === today || from === yesterday;
}

const componentContext = new AsyncLocalStorage();
export async function build(from, to) {
  return componentContext.run(new Set(), async () => {
    const result = await buildReport(from, to);
    if (!result.error) await componentJobs.complete(componentContext.getStore());
    return result;
  });
}
async function buildReport(from, to) {
  const token = await tokenFor();
  const bySku = new Map();
  let source = '';
  let fallbackError = '';
  const ensureCooldown = () => {
    if (performanceCooldown.until <= Date.now()) return;
    const error = new Error(performanceCooldown.error || 'Ozon Performance временно недоступен');
    error.code = 'COOLDOWN';
    error.retryAt = performanceCooldown.until;
    error.userMessage = performanceCooldown.error;
    throw error;
  };
  const useCampaignReport = async (label, skipSkuCampaigns = false) => {
    ensureCooldown();
    const groups = await campaignGroups(token);
    const notes = [];
    if (!skipSkuCampaigns && Object.values(groups.skuByPayment || {}).some(ids => ids.length)) {
      source = label;
      mergeSkuRows(bySku, await enqueue(() => campaignStatisticsRows(token, from, to, notes)));
    }
    try {
      ensureCooldown();
      if (!source) source = 'all-sku-promo';
      mergeSkuRows(bySku, await enqueue(() => allSkuPromoRows(token, from, to, notes)));
    } catch (error) {
      if (error.code === 'DAILY_LIMIT' || error.code === 'COOLDOWN') throw error;
      notes.push(String(error.message || error).slice(0, 240));
    }
    if (bySku.size === 0 && !groups.SKU.length && !groups.SEARCH_PROMO.length) {
      source = 'product-report-fallback';
      mergeSkuRows(bySku, await enqueue(() => productReportRows(token, from, to)));
    }
    if (notes.length) fallbackError = notes.join(' | ').slice(0, 500);
  };

  if (directRangeAllowed(from, to)) {
    source = 'products-sku';
    let directSucceeded = false;
    try {
      mergeSkuRows(bySku, await directSkuRows(token, from, to));
      directSucceeded = true;
    } catch (error) {
      fallbackError = String(error?.message || error);
      if (error.code === 'DAILY_LIMIT') throw error;
      if (performanceCooldown.until > Date.now()) throw error;
    }
    if (!directSucceeded) await useCampaignReport('campaign-report-fallback');
    else await useCampaignReport('products-sku+all-sku-promo', true);
  } else {
    await useCampaignReport('campaign-report');
  }

  const rows = [...bySku.values()];
  return {
    from,
    to,
    rows,
    totalSpent: rows.reduce((sum, row) => sum + (Number(row.spent) || 0), 0),
    source,
    fallbackError,
    error: rows.length || !fallbackError ? '' : fallbackError,
    updatedAt: Date.now()
  };
}

let cacheTableReady;
function ensurePerformanceCache(){return cacheTableReady||=(pool.query(`CREATE TABLE IF NOT EXISTS ozon_performance_cache (cache_key TEXT PRIMARY KEY,payload JSONB NOT NULL,updated_at BIGINT NOT NULL)`)).catch(error=>{cacheTableReady=null;throw error})}
async function readPerformanceEntry(key) {
  await ensurePerformanceCache();
  return (await pool.query('SELECT payload FROM ozon_performance_cache WHERE cache_key=$1', [key])).rows[0]?.payload;
}
async function writePerformanceEntry(key, value) {
  await ensurePerformanceCache();
  await pool.query('INSERT INTO ozon_performance_cache(cache_key,payload,updated_at) VALUES($1,$2::jsonb,$3) ON CONFLICT(cache_key) DO UPDATE SET payload=excluded.payload,updated_at=excluded.updated_at', [key, JSON.stringify(value), Date.now()]);
}
const componentJobs = createPerformanceJobs({read: readPerformanceEntry, write: writePerformanceEntry});
async function componentReport(token, from, to, path, body, label) {
  const signature = JSON.stringify([credentials()?.clientId, path, body]);
  const key = 'job:' + crypto.createHash('sha256').update(signature).digest('hex');
  componentContext.getStore()?.add(key);
  const historical = to < new Date(Date.now() - 2 * 86400000).toISOString().slice(0, 10);
  return componentJobs.get(key, {
    retainUntilComplete: true,
    ttl: historical ? 6 * 60 * 60 * 1000 : CACHE_MS,
    submit: async () => {
      const created = await api(token, path, body);
      return String(created.UUID || created.uuid || '');
    },
    collect: async uuid => spendFromPayload(await downloadReport(token, await pollReport(token, uuid, label)))
  });
}
const reportCache=createPerformanceCache({
 automaticRetry:false, // The daily worker alone owns priorities and retries.
 scope:()=>crypto.createHash('sha256').update(credentials()?.clientId||'unconfigured').digest('hex'),
 read:async key=>{await ensurePerformanceCache();const row=(await pool.query('SELECT payload FROM ozon_performance_cache WHERE cache_key=$1',[key])).rows[0];const value=row?.payload;if(key.endsWith(':cooldown')&&Number(value?.retryAt)>Date.now())performanceCooldown={until:Number(value.retryAt),error:String(value.error||'')};return value},
 write:async(key,value)=>{await ensurePerformanceCache();await pool.query('INSERT INTO ozon_performance_cache(cache_key,payload,updated_at) VALUES($1,$2::jsonb,$3) ON CONFLICT(cache_key) DO UPDATE SET payload=excluded.payload,updated_at=excluded.updated_at',[key,JSON.stringify(value),Date.now()])},
 build:async(from,to)=>{try{return await build(from,to)}catch(error){const retryAt=Number(error?.retryAt)||(Date.now()+5*60*1000),message=String(error?.userMessage||error?.message||error),limited=['DAILY_LIMIT','RATE_LIMIT','COOLDOWN'].includes(error?.code);if(limited)performanceCooldown = { until: retryAt, error: message };console.warn('[ozon-performance]',JSON.stringify({from,to,code:String(error?.code||''),limited,message:message.slice(0,260)}));throw error}}
});
const dailyReports=createPerformanceDaily({
 enabled:()=>Boolean(credentials()),
 onProgress:progress=>console.info('Ozon advertising daily progress',JSON.stringify(progress)),
 scope:()=>crypto.createHash('sha256').update(credentials()?.clientId||'unconfigured').digest('hex'),
 read:readPerformanceEntry,write:writePerformanceEntry,
 readDays:async(from,to)=>{await ensurePerformanceCache();const prefix=crypto.createHash('sha256').update(credentials()?.clientId||'unconfigured').digest('hex')+':',keys=[];for(let t=Date.parse(from+'T00:00:00Z');t<=Date.parse(to+'T00:00:00Z');t+=86400000){const day=new Date(t).toISOString().slice(0,10);keys.push(prefix+day+':'+day)}const rows=(await pool.query('SELECT cache_key,payload FROM ozon_performance_cache WHERE cache_key=ANY($1::text[])',[keys])).rows;return new Map(rows.map(r=>[r.cache_key.slice(prefix.length).split(':')[0],r.payload]))},
 loadDay:(day,options)=>reportCache.get(day,day,options),settled:()=>reportCache.settled()
});
export async function readPreparedOzonAdDays({from,to},client=pool){
 const token=credentials(),out={};
 if(!token)return out;
 const prefix=crypto.createHash('sha256').update(token.clientId).digest('hex')+':',keys=[];
 for(let t=Date.parse(from+'T00:00:00Z');t<=Date.parse(to+'T00:00:00Z');t+=86400000){const day=new Date(t).toISOString().slice(0,10);keys.push(prefix+day+':'+day);out[day]={configured:true,pending:true,rows:[]}}
 // The business worker may start before the performance worker creates its table.
 const exists=(await client.query("SELECT to_regclass('ozon_performance_cache') AS present")).rows[0]?.present;
 if(!exists||!keys.length)return out;
 const {rows}=await client.query('SELECT cache_key,payload FROM ozon_performance_cache WHERE cache_key=ANY($1::text[])',[keys]);
 for(const row of rows){const day=row.cache_key.slice(prefix.length).split(':')[0],entry=row.payload;if(Array.isArray(entry?.data?.rows)&&!entry.data.error)out[day]={...entry.data,configured:true,pending:false,stale:Boolean(entry.error),updatedAt:Number(entry.at)||0}}
 return out;
}
export async function ozonSkuSpend(from,to){return dailyReports.get(from,to)}
export async function resumeOzonPerformanceRetries(){
  if(!credentials())return;
  await dailyReports.start();
  await ensurePerformanceCache();
  const prefix=crypto.createHash('sha256').update(credentials().clientId).digest('hex')+':';
  const rows=(await pool.query("SELECT cache_key FROM ozon_performance_cache WHERE cache_key LIKE $1 AND payload ? 'error' AND updated_at >= $2 ORDER BY updated_at DESC LIMIT 8",[prefix+'%',Date.now()-7*86400000])).rows;
  for(const row of rows){
    const [from,to]=String(row.cache_key).slice(prefix.length).split(':');
    if(!validDay(from)||!validDay(to))continue;
    const result=await ozonSkuSpend(from,to);
    console.info('[ozon-performance-resume]',JSON.stringify({from,to,pending:Boolean(result.pending),cached:Boolean(result.cached),rows:result.rows?.length||0,limited:Boolean(result.limited),retryAt:result.retryAt||0,error:result.error||''}));
  }
}

ozonPerformanceRouter.use(requireTrustedOrigin);
ozonPerformanceRouter.get('/ozon-ads', asyncRoute(async (req, res) => {
  const from = String(req.query.from || '');
  const to = String(req.query.to || '');
  if (!validDay(from) || !validDay(to) || from > to) {
    return res.status(400).json({ ok: false, error: 'Нужны даты from и to' });
  }
  const span = (Date.parse(to + 'T00:00:00Z') - Date.parse(from + 'T00:00:00Z')) / 86400000;
  if (span > 62) return res.status(400).json({ ok: false, error: 'Период рекламы не длиннее 62 дней' });
  if (!credentials()) return res.json({ ok: true, configured: false, from, to, rows: [] });
  const data = await ozonSkuSpend(from, to);
  res.json({ ok: true, configured: true, ...data });
}));
