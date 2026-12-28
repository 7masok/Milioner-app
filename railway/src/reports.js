import {reconcileWbPrices,reconcileOzonPrices,wbFinanceIdentity} from './report-price-reconciliation.js';
import {kaspiHistoryStatus,kaspiHistoryHasGap,requestKaspiHistoryRepair} from './kaspi-order-history.js';
import { financeHistoryStatus } from './wb-finance-history.js';
import { configuredWbConnectionIds } from './connections.js';
import { registerBusinessDashboardCache } from './business-dashboard-cache.js';
import { registerProductOrderSeries } from './product-sales-series.js';
import {registerProductReportCache} from './product-report-cache.js';
import express from 'express';
import { pool } from './db.js';
import { asyncRoute,requireTrustedOrigin } from './http.js';
import { advertisingWithoutProvisionalDuplicates, buildWbOperationAudit, wbAuditProductCandidates } from './wb-operation-audit.js';
import { wbFinancePeriodSql } from './wb-finance-period.js';
import { wbOrderDay } from './wb-order-advertising.js';
import { reconcileWbReportProducts } from './wb-report-reconciliation.js';
import { config } from './config.js';
import { credentialFor } from './connections.js';
import { purchaseSaleResult } from './purchase-sale-results.js';

export const reportsRouter = express.Router();
registerProductOrderSeries(reportsRouter);
registerProductReportCache(reportsRouter);
registerBusinessDashboardCache(reportsRouter);
const ALMATY_OFFSET = 5 * 60 * 60 * 1000;

function market(value) {
  const normalized = String(value || '').trim().toUpperCase();
  if (normalized === 'WB1') return 'WB';
  if (normalized === 'KASPI') return 'Kaspi';
  return normalized;
}

function periodBounds(days = 1) {
  const local = new Date(Date.now() + ALMATY_OFFSET);
  const today = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate()) - ALMATY_OFFSET;
  if (Number(days) === -1) return { since: today - 86_400_000, until: today };
  const count = Math.max(1, Math.min(365, Number(days) || 1));
  return { since: today - (count - 1) * 86_400_000, until: today + 86_400_000 };
}

function requestPeriodBounds(req) {
  if (Number(req.query.days) === 0) {
    const since = Number(req.query.from);
    const until = Number(req.query.to);
    if (Number.isFinite(since) && Number.isFinite(until) && since > 0 && until > since && until - since <= 366 * 86_400_000) return { since, until };
  }
  return periodBounds(Number(req.query.days || 1));
}

function dateKey(timestamp) {
  return new Date(timestamp + ALMATY_OFFSET).toISOString().slice(0, 10);
}

// Cached placed orders include cancellations. Finance orderDt supplies orders from
// WB stock; exact cached rid / finance srid prevents counting their later sale twice.
async function readWbOrderAdvertisingInputs(selected, financeRows, requestedDays=[]) {
  const days=new Set(requestedDays),srids=new Set();
  for (const row of financeRows) {
    let raw={};try{raw=typeof row.raw_json==='string'?JSON.parse(row.raw_json):row.raw_json||{}}catch{}
    const day=wbOrderDay(raw.orderDt||raw.order_dt||raw.orderDate);if(day)days.add(day);
    const srid=String(raw.srid||raw.orderUid||raw.order_uid||'').trim();if(srid)srids.add(srid);
  }
  if (!days.size&&!srids.size) return {orderRows:[],orderFinanceRows:[],allocationAdRows:[]};
  const sorted=[...days].sort(),start=sorted.length?Date.parse(sorted[0]+'T00:00:00+03:00'):0,
    end=sorted.length?Date.parse(sorted.at(-1)+'T00:00:00+03:00')+86400000:0;
  const cached=await pool.query(`SELECT o.market,o.order_id,o.entry_id,o.creation_date,o.sku,o.qty,o.raw_json
    FROM marketplace_order_lines o WHERE o.market=$1 AND
    ((o.creation_date >= $2 AND o.creation_date < $3 AND to_char(to_timestamp(o.creation_date/1000.0) AT TIME ZONE 'Europe/Moscow','YYYY-MM-DD')=ANY($4::text[]))
    OR COALESCE(NULLIF(o.raw_json::jsonb->'order'->>'rid',''),NULLIF(o.raw_json::jsonb->'order'->>'srid',''),NULLIF(o.raw_json::jsonb->>'rid',''),NULLIF(o.raw_json::jsonb->>'srid',''),NULLIF(o.raw_json::jsonb->'order'->>'orderUid',''),o.raw_json::jsonb->>'orderUid')=ANY($5::text[]) OR o.order_id=ANY($5::text[]))
    ORDER BY o.creation_date,o.order_id,o.entry_id LIMIT 50001`,[selected,start,end,[...days],[...srids]]);
  if(cached.rows.length>50000)return {error:'Больше 50 000 заказов для распределения рекламы. Сократите период.'};
  for(const row of cached.rows){const day=wbOrderDay(row.creation_date);if(day)days.add(day)}
  if(!days.size)return {orderRows:cached.rows,orderFinanceRows:[],allocationAdRows:[]};
  const orderDays = [...days].sort(), lastDay = orderDays.at(-1);
  const ads = await pool.query(`SELECT day,advert_id AS "advertId",campaign,amount,nm_ids AS "nmIds",raw_json
    FROM wb_ad_costs WHERE market=$1 AND day <= $2 ORDER BY day,advert_id,upd_num LIMIT 50001`, [selected,lastDay]);
  if (ads.rows.length > 50000) return {error:'Больше 50 000 строк истории рекламы для распределения.'};

  // Include every intervening order day from the earliest saved spend. A day
  // with orders resets the carry even if it had no advertising of its own.
  const firstDay = [orderDays[0], ads.rows[0]?.day].filter(Boolean).sort()[0];
  const carryStart = Date.parse(firstDay+'T00:00:00+03:00');
  const carryEnd = Date.parse(lastDay+'T00:00:00+03:00')+86400000;
  const prefixStart = new Date(carryStart).toISOString().slice(0,10);
  const prefixEnd = new Date(carryEnd+86400000).toISOString().slice(0,10);
  const [orders, carryOrders] = await Promise.all([
    pool.query(`SELECT f.* FROM wb_finance_rows f WHERE f.market=$1
      AND substring(COALESCE(NULLIF(f.raw_json::jsonb->>'orderDt',''),NULLIF(f.raw_json::jsonb->>'order_dt',''),f.raw_json::jsonb->>'orderDate'),1,10)
        BETWEEN $2 AND $3
      ORDER BY f.rr_date,f.rrd_id LIMIT 50001`, [selected,prefixStart,prefixEnd]),
    ads.rows.length && carryEnd-carryStart > orderDays.length*86400000
      ? pool.query(`SELECT o.market,o.order_id,o.entry_id,o.creation_date,o.sku,o.qty,o.raw_json
        FROM marketplace_order_lines o WHERE o.market=$1 AND o.creation_date >= $2 AND o.creation_date < $3
        ORDER BY o.creation_date,o.order_id,o.entry_id LIMIT 50001`, [selected,carryStart,carryEnd])
      : {rows:[]}
  ]);
  if(orders.rows.length>50000||carryOrders.rows.length>50000)return {error:'Слишком много строк истории для распределения рекламы.'};
  const orderRows = new Map([...cached.rows,...carryOrders.rows].map(row=>[JSON.stringify([row.order_id,row.entry_id]),row]));
  return {orderRows:[...orderRows.values()],orderFinanceRows:orders.rows,allocationAdRows:ads.rows,allocationThrough:lastDay};
}

function kaspiBounds(days, from, to) {
  if (Number(days) === 0 && Number(from) > 0 && Number(to) > Number(from)) return { start: Number(from), end: Number(to) };
  const { since, until } = periodBounds(days);
  return { start: since, end: until };
}

function timestamp(value, fallback = 0) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric <= 0) return Number(fallback) || 0;
  return numeric < 1e12 ? numeric * 1000 : numeric;
}

function kaspiRawAttributes(value) {
  try {
    const parsed = JSON.parse(String(value || ''));
    return parsed?.attributes && typeof parsed.attributes === 'object' ? parsed.attributes : parsed || {};
  } catch {
    return {};
  }
}

function groupLiveKaspiOrders(rows) {
  const byOrder = new Map();
  for (const row of rows) {
    const id = String(row.orderId || '');
    if (!id) continue;
    let order = byOrder.get(id);
    if (!order) {
      const attributes = kaspiRawAttributes(row.rawJson);
      const creationDate = Number(row.creationDate || 0);
      order = {
        id, code: String(row.code || ''), status: String(row.status || ''), state: String(row.state || ''),
        creationDate,
        // Kaspi Pay groups sales by the settlement/completion date. An archived
        // order can therefore be created days earlier than the sale shown in Pay.
        completionDate: timestamp(attributes.completionDate, creationDate),
        approvedByBankDate: timestamp(attributes.approvedByBankDate, 0) || null,
        totalPrice: 0, deliveryCostForSeller: 0, entryCount: 0, lines: []
      };
      byOrder.set(id, order);
    }
    const qty = Math.max(0, Number(row.qty || 0));
    const total = Math.max(0, Number(row.totalPrice || 0));
    order.totalPrice += total;
    order.deliveryCostForSeller += Math.max(0, Number(row.sellerDeliveryCost || 0));
    order.entryCount += row.entryId === '__pending__' ? 0 : 1;
    if (row.entryId !== '__pending__') {
      order.lines.push({
        entryId: String(row.entryId || ''), merchantCode: String(row.sku || ''),
        productName: String(row.productName || ''), quantity: qty,
        basePrice: qty ? total / qty : 0, totalPrice: total
      });
    }
  }
  return [...byOrder.values()];
}

function parseCachedKaspiOrders(rows) {
  return rows.map(row => {
    let lines = [], entryCount = 0;
    try { const parsed = JSON.parse(row.linesJson || '[]'); if (Array.isArray(parsed)) lines = parsed; } catch {}
    try { entryCount = Math.max(0, Number(JSON.parse(row.rawJson || '{}')?.entryCount) || 0); } catch {}
    const { linesJson, rawJson, ...order } = row;
    return { ...order, entryCount, lines };
  });
}

reportsRouter.get('/orders', asyncRoute(async (req, res) => {
  const selected = market(req.query.market);
  const limit = Math.max(1, Math.min(5000, Number(req.query.limit || 1000) || 1000));
  const params = [];
  const where = selected ? `WHERE o.market=$${params.push(selected)}` : '';
  params.push(limit);
  const rows = await pool.query(`SELECT o.market,o.order_id AS "orderId",o.code,o.entry_id AS "entryId",o.status,o.state,
    o.creation_date AS "creationDate",o.sku,o.product_name AS "productName",o.qty,o.unit_price AS "unitPrice",
    o.total_price AS "totalPrice",o.seller_delivery_cost AS "sellerDeliveryCost",o.marketplace_fee AS "marketplaceFee",
    o.fee_source AS "feeSource",l.product_id AS "productId"
    FROM marketplace_order_lines o LEFT JOIN product_links l ON l.market=o.market AND l.sku=o.sku
    ${where} ORDER BY o.creation_date DESC LIMIT $${params.length}`, params);
  res.json({ ok: true, orders: rows.rows });
}));

reportsRouter.get('/products', asyncRoute(async (_req, res) => {
  const rows = await pool.query(`SELECT p.id,p.name,p.category,p.photo,p.min_stock AS min,p.stock,p.cost,p.total_profit AS "totalProfit",
    MAX(CASE WHEN l.market='Kaspi' THEN l.sku END) AS kaspi,
    MAX(CASE WHEN l.market='WB' THEN l.sku END) AS wb,
    MAX(CASE WHEN l.market='WB2' THEN l.sku END) AS wb2,
    MAX(CASE WHEN l.market='Ozon' THEN l.sku END) AS ozon
    FROM products p LEFT JOIN product_links l ON l.product_id=p.id GROUP BY p.id ORDER BY p.name`);
  res.json({ ok: true, products: rows.rows });
}));

reportsRouter.get('/market-status', asyncRoute(async (_req, res) => {
  const result = [];
  for (const selected of (config.storeProfile==='WB3'?['WB']:['Kaspi', 'WB', 'WB2', 'Ozon'])) {
    const [latest, success, count] = await Promise.all([
      pool.query('SELECT * FROM sync_runs WHERE market=$1 ORDER BY id DESC LIMIT 1', [selected]),
      pool.query('SELECT MAX(finished_at) AS "lastSuccessAt" FROM sync_runs WHERE market=$1 AND ok=1', [selected]),
      pool.query('SELECT COUNT(*)::bigint AS n FROM marketplace_order_lines WHERE market=$1', [selected])
    ]);
    const configured = config.storeProfile==='WB3'?Boolean(await credentialFor('WB')):selected === 'Kaspi' ? true : selected === 'WB' ? Boolean(process.env.WB_TOKEN) : selected === 'WB2' ? Boolean(process.env.WB_TOKEN_2) : false;
    const lastAttempt = Number(latest.rows[0]?.started_at || 0);
    result.push({ market: selected, configured, latest: latest.rows[0] || null,
      lastSuccessAt: Number(success.rows[0]?.lastSuccessAt || 0) || null, orderLines: Number(count.rows[0]?.n || 0),
      nextSyncAt: (selected === 'WB' || selected === 'WB2') && lastAttempt ? lastAttempt + 10 * 60 * 1000 : null });
  }
  res.json({ ok: true, serverTime: Date.now(), markets: result });
}));

reportsRouter.get('/wb-sync-status', asyncRoute(async (_req, res) => {
  const latest = await Promise.all(['WB', 'WB2'].map(async market => {
    const result = await pool.query('SELECT * FROM sync_runs WHERE market=$1 ORDER BY id DESC LIMIT 1', [market]);
    return { market, ...(result.rows[0] || { ok: 0, error: `${market === 'WB2' ? 'WB_TOKEN_2' : 'WB_TOKEN'} is not configured` }) };
  }));
  const newestOrders = await Promise.all(['WB', 'WB2'].map(async market => {
    const result = await pool.query('SELECT MAX(creation_date) AS newest_order_at FROM marketplace_order_lines WHERE market=$1', [market]);
    return { market, newest_order_at: Number(result.rows[0]?.newest_order_at || 0) || null };
  }));
  res.json({ ok: true, latest, newestOrders });
}));

reportsRouter.get('/kaspi-order-history',asyncRoute(async(_req,res)=>{
 const row=(await pool.query('SELECT payload FROM kaspi_order_history_state WHERE id=1')).rows[0];res.json({ok:true,...kaspiHistoryStatus(row?.payload)});
}));
reportsRouter.post('/kaspi-order-history/recheck',requireTrustedOrigin,asyncRoute(async(req,res)=>{
 const from=Number(req.body?.from),to=Number(req.body?.to),now=Date.now();
 if(!Number.isSafeInteger(from)||!Number.isSafeInteger(to)||from<Date.parse('2025-01-01T00:00:00+05:00')||to<=from||to>now||to-from>64*86400000)return res.status(400).json({ok:false,error:'Некорректный диапазон сверки'});
 const state=await requestKaspiHistoryRepair(pool,from,to,now);res.status(state?202:409).json(state?{ok:true,...state}:{ok:false,error:'Сверка занята, повторите запрос'});
}));

reportsRouter.get('/kaspi-report-orders', asyncRoute(async (req, res) => {
  const bounds = kaspiBounds(Number(req.query.days || 1), req.query.from, req.query.to);
  const [liveResult, cachedResult, returnsResult, latestSyncResult, coverageResult, archiveResult, archiveStateResult, missingDatesResult] = await Promise.all([
    pool.query(`SELECT order_id AS "orderId",code,entry_id AS "entryId",status,state,creation_date AS "creationDate",
      sku,product_name AS "productName",qty,total_price AS "totalPrice",seller_delivery_cost AS "sellerDeliveryCost",
      raw_json AS "rawJson"
      FROM marketplace_order_lines
      WHERE market='Kaspi' AND UPPER(status)='COMPLETED'
      ORDER BY creation_date,order_id,entry_id`),
    pool.query(`SELECT order_id AS id,code,status,state,creation_date AS "creationDate",completion_date AS "completionDate",
      approved_by_bank_date AS "approvedByBankDate",total_price AS "totalPrice",delivery_cost_for_seller AS "deliveryCostForSeller",
      lines_json AS "linesJson",raw_json AS "rawJson" FROM kaspi_report_orders
      WHERE completion_date >= $1 AND completion_date < $2 ORDER BY completion_date`, [bounds.start, bounds.end]),
    pool.query(`SELECT order_id AS id,code,amount,return_date AS "returnDate",original_completion_date AS "originalCompletionDate",
      detected_at AS "detectedAt",date_source AS "dateSource" FROM kaspi_report_returns
      WHERE return_date >= $1 AND return_date < $2 ORDER BY return_date`, [bounds.start, bounds.end]),
    pool.query(`SELECT finished_at AS "lastRefreshAt",items AS "lastItems",error AS "lastError",
      (SELECT MAX(finished_at) FROM sync_runs WHERE market='Kaspi' AND ok=1 AND finished_at>0) AS "lastSuccessAt"
      FROM sync_runs WHERE market='Kaspi' ORDER BY id DESC LIMIT 1`),
    pool.query(`SELECT MIN(creation_date) AS "coverageFrom",MAX(creation_date) AS "coverageTo"
      FROM marketplace_order_lines WHERE market='Kaspi' AND creation_date>0`),
    pool.query("SELECT payload->'order' AS payload FROM kaspi_order_history WHERE completion_date >= $1 AND completion_date < $2 AND payload->'order'->>'status'='COMPLETED'",[bounds.start,bounds.end]),
    pool.query('SELECT payload FROM kaspi_order_history_state WHERE id=1'),
    pool.query(`SELECT DISTINCT to_char(to_timestamp(creation_date/1000.0) AT TIME ZONE 'Asia/Almaty','YYYY-MM-DD') AS day
      FROM kaspi_order_history WHERE completion_date=0 AND creation_date >= $1 AND creation_date < $2 AND payload->'order'->>'status'='COMPLETED'`,[bounds.start,bounds.end])
  ]);
  // PostgreSQL marketplace lines are the live source. The older report cache
  // remains only as a history fallback and is overridden order-by-order by
  // current synchronized data.
  const ordersById = new Map(archiveResult.rows.map(row=>[String(row.payload.id),row.payload]));
  for(const order of parseCachedKaspiOrders(cachedResult.rows))ordersById.set(String(order.id),order);
  for (const order of groupLiveKaspiOrders(liveResult.rows)) {
    // Replace older dates before applying the requested range. Otherwise a
    // cached completion survives when the live completion moved to another day.
    ordersById.set(String(order.id), order);
  }
  const orders = [...ordersById.values()].filter(order =>
    Number(order.completionDate) >= bounds.start && Number(order.completionDate) < bounds.end
  ).sort((a, b) => Number(a.completionDate || a.creationDate) - Number(b.completionDate || b.creationDate));
  const cache = latestSyncResult.rows[0] || {};
  const coverage = coverageResult.rows[0] || {};
  const archiveStatus=kaspiHistoryStatus(archiveStateResult.rows[0]?.payload);
  const coverageFrom=archiveStatus.from||Infinity;
  const undated=new Set(missingDatesResult.rows.map(row=>row.day));
  const archiveState=archiveStateResult.rows[0]?.payload, dayMs=86_400_000;
  const historyIncompleteDays=bounds.end-bounds.start<=366*dayMs ? [] : null;
  if(historyIncompleteDays){
    for(let midnight=Math.floor((bounds.start+ALMATY_OFFSET)/dayMs)*dayMs-ALMATY_OFFSET;midnight<bounds.end;midnight+=dayMs){
      const from=Math.max(midnight,bounds.start),to=Math.min(midnight+dayMs,bounds.end),label=dateKey(midnight);
      if(from<coverageFrom||undated.has(label)||kaspiHistoryHasGap(archiveState,from,to))historyIncompleteDays.push(label);
    }
  }
  const historyIncomplete=historyIncompleteDays ? historyIncompleteDays.length>0
    : bounds.start<coverageFrom||undated.size>0||kaspiHistoryHasGap(archiveState,bounds.start,bounds.end);
  res.json({ ok: true, days: Number(req.query.days || 1), from: req.query.from ? Number(req.query.from) : null,
    to: req.query.to ? Number(req.query.to) : null, fetchedAt: Date.now(), source: 'PostgreSQL completed Kaspi orders by completion date',
    historyComplete: !historyIncomplete, historyIncomplete, historyIncompleteDays, coverageFrom: Number.isFinite(coverageFrom)?coverageFrom:null,
    coverageTo: Number(coverage.coverageTo || 0) || null, lastRefreshAt: Number(cache.lastRefreshAt || 0) || null,
    lastSuccessAt: Number(cache.lastSuccessAt || 0) || null,
    warnings: cache.lastError ? [String(cache.lastError)] : [], orders, returns: returnsResult.rows });
}));

reportsRouter.get('/wb-finance-history', asyncRoute(async (_req, res) => {
  const markets = await configuredWbConnectionIds();
  const result = await pool.query('SELECT market,state FROM wb_finance_history WHERE market=ANY($1::text[])', [markets]);
  const states = new Map(result.rows.map(row => [row.market, row.state]));
  res.json({ ok: true, markets: markets.map(market => ({ market, ...financeHistoryStatus(states.get(market)) })) });
}));

reportsRouter.get('/wb-finance-summary', asyncRoute(async (req, res) => {
  const selected = market(req.query.market);
  if (!['WB', 'WB2'].includes(selected)) return res.status(400).json({ ok: false, error: 'market must be WB or WB2' });
  const days = Number(req.query.days || 1);
  const { since, until } = requestPeriodBounds(req);
  const [finance, sync, lastSuccess, history] = await Promise.all([pool.query(`SELECT COUNT(*) AS "financeRowCount",COALESCE(SUM(CASE WHEN lower(COALESCE(NULLIF(btrim(operation),''),btrim(doc_type))) IN ('продажа','возврат') THEN
      CASE WHEN lower(COALESCE(NULLIF(btrim(operation),''),btrim(doc_type)))='возврат' THEN -1 ELSE 1 END *
      COALESCE(ABS(qty)*ABS(COALESCE(NULLIF(raw_json::jsonb->>'retailPriceWithDisc','')::double precision,NULLIF(raw_json::jsonb->>'retail_price_withdisc_rub','')::double precision)),ABS(retail_amount)) ELSE 0 END),0) AS "retailAmount",
    COALESCE(SUM(retail_amount),0) AS "buyerAmount",COALESCE(SUM(CASE WHEN lower(COALESCE(NULLIF(btrim(operation),''),btrim(doc_type)))='возврат' THEN -ABS(for_pay) ELSE for_pay END),0) AS "forPay",
    COALESCE(SUM(CASE WHEN lower(COALESCE(NULLIF(btrim(operation),''),btrim(doc_type)))='возврат' THEN -ABS(acquiring_fee) ELSE acquiring_fee END),0) AS acquiring,COALESCE(SUM(delivery_service),0) AS delivery,
    COALESCE(SUM(paid_storage),0) AS storage,COALESCE(SUM(paid_acceptance),0) AS acceptance,
    COALESCE(SUM(CASE WHEN lower(COALESCE(NULLIF(raw_json::jsonb->>'bonusTypeName',''),NULLIF(raw_json::jsonb->>'bonus_type_name',''),'')) LIKE '%wb продвижение%' THEN 0 ELSE deduction END),0) AS deduction,
    COALESCE(SUM(CASE WHEN lower(COALESCE(NULLIF(raw_json::jsonb->>'bonusTypeName',''),NULLIF(raw_json::jsonb->>'bonus_type_name',''),'')) LIKE '%wb продвижение%' THEN deduction ELSE 0 END),0) AS "promotionDeduction",
    COALESCE(SUM(penalty),0) AS penalty,
    COALESCE(SUM(additional_payment),0) AS "additionalPayment",COALESCE(SUM(rebill_logistic_cost),0) AS rebill
    FROM wb_finance_rows WHERE market=$1 AND (${wbFinancePeriodSql()}) >= $2 AND (${wbFinancePeriodSql()}) < $3`, [selected, since, until]),
    pool.query('SELECT finished_at AS "finishedAt",finance_ok AS "financeOk",promotion_ok AS "promotionOk",finance_items AS "financeItems",ad_items AS "adItems",retry_at AS "retryAt",error FROM wb_finance_sync_runs WHERE market=$1 ORDER BY id DESC LIMIT 1',[selected]),
    pool.query('SELECT finished_at AS "lastSuccessAt",finance_items AS "lastSuccessItems" FROM wb_finance_sync_runs WHERE market=$1 AND finance_ok=1 AND finance_items>0 ORDER BY id DESC LIMIT 1',[selected]),
    pool.query('SELECT MAX(rr_date) AS "lastOperationAt" FROM wb_finance_rows WHERE market=$1',[selected])]);
  const daysList = [];
  for (let time = since; time < until; time += 86_400_000) daysList.push(dateKey(time));
  const ads = daysList.length ? await pool.query(`SELECT day,advert_id,upd_num,amount,payment_type,nm_ids,raw_json
    FROM wb_ad_costs WHERE market=$1 AND day = ANY($2::text[])`, [selected, daysList]) : { rows: [] };
  let advertising = 0, accountAdvertising = 0;
  for (const charge of advertisingWithoutProvisionalDuplicates(ads.rows)) {
    const amount = Number(charge.amount) || 0;
    advertising += amount;
    if (/счет|account/i.test(charge.payment_type)) accountAdvertising += amount;
  }
  const row = { ...finance.rows[0], advertising, accountAdvertising };
  const wbCharges = Number(row.delivery) + Number(row.storage) + Number(row.acceptance) + Number(row.deduction) + Number(row.penalty) + Number(row.rebill);
  res.json({ ok: true, market: selected, days, range: { since, until, timezone: 'Asia/Almaty', businessTimezone: 'Europe/Moscow' }, sync: sync.rows[0] || null,
    lastSuccess: lastSuccess.rows[0] || null, history: history.rows[0] || null, financeAvailable: Number(row.financeRowCount || 0) > 0, ...row,
    wbCharges, netBeforeCost: Number(row.forPay) - wbCharges + Number(row.additionalPayment) - Number(row.accountAdvertising) });
}));

function wbAdNmIds(value) {
  if (Array.isArray(value)) return [...new Set(value.map(String).map(x => x.trim()).filter(Boolean))];
  try {
    const parsed = JSON.parse(String(value || '[]'));
    return Array.isArray(parsed) ? [...new Set(parsed.map(String).map(x => x.trim()).filter(Boolean))] : [];
  } catch { return []; }
}

async function resolveWbAdvertising(selected, adRows = []) {
  const entries = advertisingWithoutProvisionalDuplicates(adRows).map(row => ({
    day: String(row.day || ''), advertId: String(row.advertId || ''), campaign: String(row.campaign || ''),
    paymentType: String(row.paymentType || ''), amount: Math.max(0, Number(row.amount) || 0),
    nmIds: wbAdNmIds(row.nmIds)
  })).filter(row => row.amount > 0);
  const allNmIds = [...new Set(entries.flatMap(row => row.nmIds))];
  const directMap = new Map(), identityByNmId = new Map(), fallbackLinkMap = new Map();

  if (allNmIds.length) {
    const direct = await pool.query('SELECT sku,product_id AS "productId" FROM product_links WHERE market=$1 AND sku=ANY($2::text[])', [selected, allNmIds]);
    for (const row of direct.rows) directMap.set(String(row.sku), String(row.productId));

    const identities = await pool.query(`SELECT DISTINCT ON (nm_id) nm_id AS "nmId",vendor_code AS "vendorCode",barcode
      FROM wb_sales_live_rows WHERE market=$1 AND nm_id=ANY($2::text[])
      ORDER BY nm_id,last_change_date DESC,updated_at DESC`, [selected, allNmIds]);
    const fallbackSkus = [];
    for (const row of identities.rows) {
      const nmId = String(row.nmId || ''), vendorCode = String(row.vendorCode || '').trim(), barcode = String(row.barcode || '').trim();
      identityByNmId.set(nmId, { vendorCode, barcode });
      if (vendorCode) fallbackSkus.push(vendorCode);
      if (barcode) fallbackSkus.push(barcode);
    }
    const uniqueFallbackSkus = [...new Set(fallbackSkus)];
    if (uniqueFallbackSkus.length) {
      const linked = await pool.query('SELECT sku,product_id AS "productId" FROM product_links WHERE market=$1 AND sku=ANY($2::text[])', [selected, uniqueFallbackSkus]);
      for (const row of linked.rows) fallbackLinkMap.set(String(row.sku), String(row.productId));
    }
  }

  const resolveNmId = nmId => {
    const direct = directMap.get(String(nmId));
    if (direct) return { nmId: String(nmId), productId: direct, source: 'nmId' };
    const identity = identityByNmId.get(String(nmId)) || {};
    if (identity.vendorCode && fallbackLinkMap.has(identity.vendorCode)) return { nmId: String(nmId), productId: fallbackLinkMap.get(identity.vendorCode), source: 'vendorCode', vendorCode: identity.vendorCode };
    if (identity.barcode && fallbackLinkMap.has(identity.barcode)) return { nmId: String(nmId), productId: fallbackLinkMap.get(identity.barcode), source: 'barcode', barcode: identity.barcode };
    return { nmId: String(nmId), productId: '', source: 'none', vendorCode: identity.vendorCode || '', barcode: identity.barcode || '' };
  };

  let total = 0, unmatched = 0, autoRecovered = 0;
  const byProduct = new Map();
  const audited = entries.map(row => {
    total += row.amount;
    const resolved = row.nmIds.map(resolveNmId), linked = resolved.filter(x => x.productId), missing = resolved.filter(x => !x.productId);
    const productIds = [...new Set(linked.map(x => x.productId))];
    let productId = '', status = 'unmatched', reason = '', reasonText = '';
    if (!row.nmIds.length) {
      reason = 'no_nm_ids'; reasonText = 'WB не передал товары кампании (nmId отсутствуют)';
    } else if (!missing.length && productIds.length === 1) {
      productId = productIds[0]; status = 'linked';
      const recovered = row.nmIds.length > 1 || resolved.some(x => x.source !== 'nmId');
      if (recovered) autoRecovered += row.amount;
      byProduct.set(productId, (byProduct.get(productId) || 0) + row.amount);
      reason = recovered ? 'auto_recovered' : 'exact';
      reasonText = row.nmIds.length > 1 ? 'Все nmId кампании относятся к одному товару' : resolved[0]?.source === 'vendorCode' ? 'Связано через артикул продавца' : resolved[0]?.source === 'barcode' ? 'Связано через штрихкод' : 'Точная связь по nmId';
    } else if (productIds.length > 1) {
      reason = 'multiple_products'; reasonText = 'Одна рекламная сумма относится к нескольким разным товарам — WB не дал разбивку суммы';
    } else if (missing.length && linked.length) {
      reason = 'partial_unlinked'; reasonText = 'Часть nmId распознана, часть не связана с товарами';
    } else {
      reason = 'unlinked_nmids'; reasonText = 'nmId кампании не найдены среди связей товара, артикула продавца или штрихкода';
    }
    if (status !== 'linked') unmatched += row.amount;
    return { ...row, productId, status, reason, reasonText, resolved };
  });

  const productIds = [...byProduct.keys()];
  const productNames = new Map();
  if (productIds.length) {
    const names = await pool.query('SELECT id,name FROM products WHERE id=ANY($1::text[])', [productIds]);
    for (const row of names.rows) productNames.set(String(row.id), String(row.name || ''));
  }
  for (const row of audited) if (row.productId) row.productName = productNames.get(row.productId) || '';

  return { rows: audited, byProduct, total, unmatched, autoRecovered };
}

// A separate, read-only report: existing warehouse/product analytics remain on their current model.
// One financial entry supplies both price bases. Matching never joins by month,
// article, amount or a cart ID; only individual RID/SRID or posting + SKU.
reportsRouter.get('/report-price-reconciliation',asyncRoute(async(req,res)=>{
 const since=Number(req.query.from),until=Number(req.query.to),selected=market(req.query.market);
 if(!['WB','WB2','OZON'].includes(selected)||!Number.isSafeInteger(since)||!Number.isSafeInteger(until)||since<1||until<=since||until-since>366*86400000)return res.status(400).json({ok:false,error:'Проверьте магазин и период не более года'});
 if(selected==='OZON'){
  const accounts=(await pool.query("SELECT c.payload FROM ozon_fbo_cache c JOIN marketplace_credentials m ON m.id=c.account WHERE m.provider='OZON' AND m.enabled=1")).rows.map(x=>x.payload);
  return res.json({ok:true,...reconcileOzonPrices(accounts,since,until)});
 }
 const finance=(await pool.query(`SELECT market,rrd_id,operation,doc_type,qty,retail_amount,vendor_code,raw_json FROM wb_finance_rows WHERE market=$1 AND (${wbFinancePeriodSql()}) >= $2 AND (${wbFinancePeriodSql()}) < $3 AND lower(COALESCE(NULLIF(btrim(operation),''),btrim(doc_type))) IN ('продажа','возврат') ORDER BY rrd_id LIMIT 30001`,[selected,since,until])).rows;
 if(finance.length>30000)return res.status(422).json({ok:false,error:'Слишком много продаж. Выберите более короткий период'});
 const ids=[...new Set(finance.map(wbFinanceIdentity).filter(Boolean))];
 const orders=ids.length?(await pool.query(`SELECT market,order_id,qty,total_price,raw_json FROM marketplace_order_lines WHERE market=$1 AND COALESCE(NULLIF(raw_json::jsonb->'order'->>'rid',''),NULLIF(raw_json::jsonb->'order'->>'srid',''),NULLIF(raw_json::jsonb->>'srid',''))=ANY($2::text[]) LIMIT 30001`,[selected,ids])).rows:[];
 if(orders.length>30000)return res.status(422).json({ok:false,error:'Слишком много связанных заказов'});
 res.json({ok:true,...reconcileWbPrices(selected,finance,orders)});
}));

reportsRouter.get('/purchase-sale-results', asyncRoute(async (_req, res) => {
  const { rows } = await pool.query(`SELECT s.id,s.qty,s.product_id,o.market,o.status,o.state,
    COALESCE(NULLIF(o.raw_json::jsonb->'order'->>'rid',''),NULLIF(o.raw_json::jsonb->'order'->>'srid',''),
      NULLIF(o.raw_json::jsonb->>'rid',''),NULLIF(o.raw_json::jsonb->>'srid',''),
      NULLIF(o.raw_json::jsonb->'order'->>'orderUid',''),o.raw_json::jsonb->>'orderUid') AS srid
    FROM warehouse_sales s JOIN marketplace_order_lines o
      ON o.market=s.channel AND s.external_key=o.market||':'||o.order_id||':'||o.entry_id
    WHERE s.payload->>'purchaseRealizationTracked'='true' AND s.channel=ANY($1::text[])`, [['Kaspi', 'WB', 'WB2']]);
  const results = Object.fromEntries(rows.map(row => [row.id, purchaseSaleResult(row)]));
  for (const selected of ['WB', 'WB2']) {
    const orders = rows.filter(row => row.market === selected && row.srid);
    if (!orders.length) continue;
    const ids = [...new Set(orders.map(row => row.srid))];
    const financeId = `COALESCE(NULLIF(raw_json::jsonb->>'srid',''),NULLIF(raw_json::jsonb->>'orderUid',''),raw_json::jsonb->>'order_uid')`;
    const sticker = `COALESCE(NULLIF(raw_json::jsonb->>'shkId',''),NULLIF(raw_json::jsonb->>'shk_id',''))`;
    const [finance, links, products, sync] = await Promise.all([
      pool.query(`WITH stickers AS (
          SELECT DISTINCT ${sticker} AS id FROM wb_finance_rows WHERE market=$1 AND ${financeId}=ANY($2::text[])
        ) SELECT f.* FROM wb_finance_rows f WHERE market=$1 AND
          (${financeId}=ANY($2::text[]) OR ${sticker} IN (SELECT id FROM stickers WHERE id IS NOT NULL AND id<>'0'))
        ORDER BY rr_date,rrd_id LIMIT 50001`, [selected, ids]),
      pool.query('SELECT market,sku,product_id AS "productId" FROM product_links WHERE market=$1', [selected]),
      pool.query('SELECT id,name,payload FROM warehouse_products'),
      pool.query('SELECT finance_ok,promotion_ok FROM wb_finance_sync_runs WHERE market=$1 ORDER BY id DESC LIMIT 1', [selected])
    ]);
    if (finance.rows.length > 50000 || !finance.rows.length) continue;
    const inputs = await readWbOrderAdvertisingInputs(selected, finance.rows);
    if (inputs.error) continue;
    const audit = buildWbOperationAudit({
      market: selected, rows: finance.rows, links: links.rows, products: products.rows,
      adRows: inputs.allocationAdRows, allDates: true, ...inputs
    });
    const byOrder = new Map(audit.orders.map(row => [row.key, row]));
    const byId = new Map(audit.operations.map(row => [row.rrdId, row]));
    const byUnit = new Map(audit.units.map(row => [row.key, row]));
    const ready = Number(sync.rows[0]?.finance_ok) === 1 && Number(sync.rows[0]?.promotion_ok) === 1;
    for (const order of orders) {
      const orderKey = 'order:' + JSON.stringify(['p:' + order.product_id, order.srid]);
      const matched = (byOrder.get(orderKey)?.rows || []).map(id => byId.get(id));
      const extra = matched.flatMap(row => {
        const unit = byUnit.get(row.unitKey);
        if (!unit) return [];
        const peers = unit.rows.map(id => byId.get(id));
        if (peers.some(peer => (peer.saleQty || peer.returnQty) && peer.srid !== order.srid)) {
          row.adUnknown = true;
          return [];
        }
        return peers.filter(peer => peer.kind === 'other' || peer.kind === 'logistics');
      });
      const cards = new Set(matched.map(row => row.nmId).filter(Boolean));
      const lastOrderDay = matched.reduce((day, row) => row.orderDay > day ? row.orderDay : day, '');
      const uncertainAds = audit.advertising.some(row =>
        !row.productId && row.amount !== 0 && row.day <= lastOrderDay
        && (!row.nmIds.length || row.nmIds.some(id => cards.has(id))));
      results[order.id] = purchaseSaleResult(order, [...new Set([...matched, ...extra])], ready && !uncertainAds);
    }
  }
  res.json({ ok: true, results });
}));

// Keep shared card, exact order and sticker peers until definitive linking.
// This preserves logistics/returns with missing item identity and prevents
// claiming a different size's expenses when a card or key is shared.
export const wbProductAuditFinanceSql = `WITH period_rows AS MATERIALIZED (
  SELECT f.*,
    btrim(COALESCE(NULLIF(btrim(raw_json::jsonb->>'nmId'),''),NULLIF(btrim(raw_json::jsonb->>'nm_id'),''),nm_id::text,'')) AS audit_nm,
    btrim(COALESCE(NULLIF(btrim(raw_json::jsonb->>'sku'),''),NULLIF(btrim(raw_json::jsonb->>'barcode'),''),'')) AS audit_barcode,
    lower(btrim(COALESCE(NULLIF(btrim(raw_json::jsonb->>'vendorCode'),''),NULLIF(btrim(raw_json::jsonb->>'saName'),''),NULLIF(btrim(raw_json::jsonb->>'sa_name'),''),vendor_code,''))) AS audit_article,
    btrim(COALESCE(NULLIF(btrim(raw_json::jsonb->>'srid'),''),NULLIF(btrim(raw_json::jsonb->>'orderUid'),''),NULLIF(btrim(raw_json::jsonb->>'order_uid'),''),'')) AS audit_order,
    btrim(COALESCE(NULLIF(btrim(raw_json::jsonb->>'shkId'),''),NULLIF(btrim(raw_json::jsonb->>'shk_id'),''),'')) AS audit_sticker
  FROM wb_finance_rows f WHERE f.market=$1 AND (${wbFinancePeriodSql('f')}) >= $2 AND (${wbFinancePeriodSql('f')}) < $3
), seeds AS (
  SELECT * FROM period_rows WHERE audit_nm=ANY($4::text[]) OR audit_barcode=ANY($4::text[]) OR audit_article=ANY($5::text[]) OR audit_nm=ANY($6::text[])
), card_rows AS MATERIALIZED (
  SELECT * FROM period_rows WHERE rrd_id IN (SELECT rrd_id FROM seeds)
    OR audit_nm IN (SELECT audit_nm FROM seeds WHERE audit_nm NOT IN ('','0'))
)
SELECT * FROM period_rows WHERE rrd_id IN (SELECT rrd_id FROM card_rows)
  OR audit_order IN (SELECT audit_order FROM card_rows WHERE audit_order NOT IN ('','0'))
  OR audit_sticker IN (SELECT audit_sticker FROM card_rows WHERE audit_sticker NOT IN ('','0'))
ORDER BY rr_date,rrd_id LIMIT 50001`;

function scopedWbAudit(audit, productId, incompleteAdvertising) {
  const products = audit.products.filter(row => row.productId === productId);
  const ids = new Set(products.flatMap(row => row.rows));
  const operations = audit.operations.filter(row => ids.has(row.rrdId));
  if (incompleteAdvertising) for (const row of operations) row.adUnknown = true;
  const key = 'p:' + productId;
  return {
    scope: 'product', market: audit.market, range: audit.range, rowCount: operations.length, products, operations,
    orders: audit.orders.filter(row => row.productKey === key), units: audit.units.filter(row => row.productKey === key),
    advertising: audit.advertising.filter(row => row.productId === productId),
    advertisingAllocation: audit.advertisingAllocation.filter(row => row.productId === productId),
    allocationThrough: audit.allocationThrough, incompleteAdvertising
  };
}

reportsRouter.get('/wb-operation-audit', asyncRoute(async (req, res) => {
  const selected = market(req.query.market);
  if (!['WB', 'WB2'].includes(selected)) return res.status(400).json({ ok: false, error: 'market must be WB or WB2' });
  const productId = String(req.query.productId || '').trim(),allTime=req.query.allTime==='1';
  if (productId.length > 150 || allTime&&!productId) return res.status(400).json({ok:false,error:'Проверьте товар'});
  if (!allTime&&Number(req.query.days) === 0 && (!(Number(req.query.from) > 0 && Number(req.query.to) > Number(req.query.from))||Number(req.query.to)-Number(req.query.from)>366*86_400_000)) {
    return res.status(400).json({ ok: false, error: 'Проверьте даты периода: не более года' });
  }
  let { since, until } = requestPeriodBounds(req);const daysList = [];
  if(allTime){
    const first=await pool.query('SELECT MIN(NULLIF(('+wbFinancePeriodSql()+'),0)) AS "firstDate" FROM wb_finance_rows WHERE market=$1',[selected]);
    until=periodBounds(1).until;
    const stamp=Number(first.rows[0]?.firstDate);
    since=stamp>0&&stamp<until?Math.floor((stamp+ALMATY_OFFSET)/86_400_000)*86_400_000-ALMATY_OFFSET:until-86_400_000;
  }
  if (!allTime&&until - since > 366 * 86_400_000) return res.status(400).json({ ok: false, error: 'Выберите период не более года' });
  for (let time = since; time < until; time += 86_400_000) daysList.push(dateKey(time));
  const storeFinance = productId ? null : pool.query(`SELECT * FROM wb_finance_rows WHERE market=$1 AND (${wbFinancePeriodSql()}) >= $2 AND (${wbFinancePeriodSql()}) < $3 ORDER BY rr_date,rrd_id LIMIT 50001`, [selected, since, until]);
  const linksJob = pool.query('SELECT market,sku,product_id AS "productId" FROM product_links WHERE market=$1', [selected]);
  const productsJob = pool.query('SELECT id,name,payload FROM warehouse_products');
  const empty = { rows: [] };
  const financeJob = storeFinance || Promise.all([linksJob, productsJob]).then(([links, products]) => {
    const {skus, articles, cards} = wbAuditProductCandidates(selected, links.rows, products.rows, productId);
    return skus.length || cards.length ? pool.query(wbProductAuditFinanceSql, [selected,since,until,skus,articles,cards]) : empty;
  });
  const sridSql = "COALESCE(NULLIF(o.raw_json::jsonb->'order'->>'rid',''),NULLIF(o.raw_json::jsonb->'order'->>'srid',''),NULLIF(o.raw_json::jsonb->>'rid',''),NULLIF(o.raw_json::jsonb->>'srid',''),NULLIF(o.raw_json::jsonb->'order'->>'orderUid',''),o.raw_json::jsonb->>'orderUid')";
  const [finance, links, products, ads, history, sync] = await Promise.all([
    financeJob, linksJob, productsJob,
    pool.query('SELECT day,advert_id AS "advertId",campaign,amount,nm_ids AS "nmIds",raw_json FROM wb_ad_costs WHERE market=$1 AND day=ANY($2::text[]) ORDER BY day,advert_id,upd_num', [selected, daysList]),
    productId ? empty : pool.query('SELECT MIN(rr_date) AS "firstDate",MAX(rr_date) AS "lastDate",MAX(updated_at) AS "updatedAt" FROM wb_finance_rows WHERE market=$1', [selected]),
    productId ? empty : pool.query('SELECT finished_at AS "finishedAt",finance_ok AS "financeOk",promotion_ok AS "promotionOk",error FROM wb_finance_sync_runs WHERE market=$1 ORDER BY id DESC LIMIT 1', [selected])
  ]);
  if (finance.rows.length > 50000) return res.status(422).json({ ok: false, error: 'Больше 50 000 операций. Выберите более короткий период.' });
  const financeSrids = productId ? [...new Set(finance.rows.map(row => {
    const raw = typeof row.raw_json === 'string' ? JSON.parse(row.raw_json) : row.raw_json || {};
    return [raw.srid,raw.orderUid,raw.order_uid].map(x=>String(x??'').trim()).find(Boolean);
  }).filter(x=>x&&x!=='0'))] : [];
  const [purchases, costs] = await Promise.all([
    pool.query('SELECT product_id,qty,status,payload FROM warehouse_purchases WHERE status=ANY($1::text[]) LIMIT 50001', [['received', 'at_warehouse']]),
    productId && !financeSrids.length ? empty : pool.query(`SELECT o.market,COALESCE(NULLIF(o.raw_json::jsonb->'order'->>'rid',''),NULLIF(o.raw_json::jsonb->'order'->>'srid',''),NULLIF(o.raw_json::jsonb->>'rid',''),NULLIF(o.raw_json::jsonb->>'srid',''),NULLIF(o.raw_json::jsonb->'order'->>'orderUid',''),o.raw_json::jsonb->>'orderUid') AS srid,
      s.product_id AS "productId",s.qty,s.payload->>'cost' AS cost,s.payload->>'stockShortage' AS "stockShortage"
      FROM warehouse_sales s JOIN marketplace_order_lines o ON o.market=s.channel AND s.external_key=o.market||':'||o.order_id||':'||o.entry_id
      WHERE s.channel=$1 AND ${sridSql} ${productId ? '=ANY($2::text[])' : `IN
      (SELECT COALESCE(raw_json::jsonb->>'srid',raw_json::jsonb->>'orderUid',raw_json::jsonb->>'order_uid') FROM wb_finance_rows WHERE market=$1 AND (${wbFinancePeriodSql()}) >= $2 AND (${wbFinancePeriodSql()}) < $3)`}
      LIMIT 50001`, productId ? [selected,financeSrids] : [selected,since,until])
  ]);
  if (purchases.rows.length > 50000 || costs.rows.length > 50000) return res.status(422).json({ ok: false, error: 'Слишком много записей себестоимости. Выберите более короткий период.' });
  const allocationInputs=await readWbOrderAdvertisingInputs(selected,finance.rows,daysList);
  if(allocationInputs.error&&!productId)return res.status(422).json({ok:false,error:allocationInputs.error});
  const audit = buildWbOperationAudit({ market: selected, rows: finance.rows, links: links.rows, products: products.rows, adRows: ads.rows, purchaseRows: purchases.rows, saleCosts: costs.rows, since, until,...(allocationInputs.error?{allocationAdRows:[]}:allocationInputs),allocationDays:daysList });
  if (productId) return res.json({ok:true,...scopedWbAudit(audit,productId,Boolean(allocationInputs.error))});
  res.json({ ok: true, ...audit, history: history.rows[0] || null, sync: sync.rows[0] || null });
}));

// Periods select sold stickers; both folded and expanded cards use their same cached lifetime history.
function unitHistoryRequest(value={}){
 value=value&&typeof value==='object'&&!Array.isArray(value)?value:{};
 return {shkId:String(value.shkId||'').trim(),nmId:String(value.nmId||'').trim(),productId:String(value.productId||'').trim()};
}
function validUnitHistoryRequest({shkId,nmId,productId}){
 return /^\d{1,20}$/.test(shkId)&&(!nmId||/^\d{1,20}$/.test(nmId))&&(nmId||productId)&&productId.length<=150;
}
async function readWbUnitHistoryBatch(selected,requests){
  // Read unknown-nm expense rows too; the pure audit recovers them only through an unambiguous unit.
  const shkIds=[...new Set(requests.map(r=>r.shkId))];
  const finance = requests.length===1 ? await pool.query(`SELECT * FROM wb_finance_rows WHERE market=$1
    AND COALESCE(NULLIF(raw_json::jsonb->>'shkId',''),NULLIF(raw_json::jsonb->>'shk_id',''))=$2
    ORDER BY rr_date,rrd_id LIMIT 5001`, [selected, requests[0].shkId]) : await pool.query(`SELECT * FROM wb_finance_rows WHERE market=$1
    AND COALESCE(NULLIF(raw_json::jsonb->>'shkId',''),NULLIF(raw_json::jsonb->>'shk_id',''))=ANY($2::text[])
    ORDER BY rr_date,rrd_id LIMIT 50001`, [selected, shkIds]);
  if (finance.rows.length > (requests.length===1?5000:50000)) return {status:422,ok:false,error:requests.length===1?'Больше 5 000 операций одного ШК. История не усечена.':'Больше 50 000 операций. История не усечена.'};
  const srids = [...new Set(finance.rows.map(x => {
    const raw = typeof x.raw_json === 'string' ? JSON.parse(x.raw_json) : x.raw_json || {};
    return String(raw.srid || raw.orderUid || raw.order_uid || '').trim();
  }).filter(Boolean))];
  const [links, products, purchases, costs] = await Promise.all([
    pool.query('SELECT market,sku,product_id AS "productId" FROM product_links WHERE market=$1', [selected]),
    pool.query('SELECT id,name,payload FROM warehouse_products'),
    pool.query('SELECT product_id,qty,status,payload FROM warehouse_purchases WHERE status=ANY($1::text[]) LIMIT 50001', [['received', 'at_warehouse']]),
    srids.length ? pool.query(`SELECT o.market,COALESCE(NULLIF(o.raw_json::jsonb->'order'->>'rid',''),NULLIF(o.raw_json::jsonb->'order'->>'srid',''),NULLIF(o.raw_json::jsonb->>'rid',''),NULLIF(o.raw_json::jsonb->>'srid',''),NULLIF(o.raw_json::jsonb->'order'->>'orderUid',''),o.raw_json::jsonb->>'orderUid') AS srid,
      s.product_id AS "productId",s.qty,s.payload->>'cost' AS cost,s.payload->>'stockShortage' AS "stockShortage"
      FROM warehouse_sales s JOIN marketplace_order_lines o ON o.market=s.channel AND s.external_key=o.market||':'||o.order_id||':'||o.entry_id
      WHERE s.channel=$1 AND COALESCE(NULLIF(o.raw_json::jsonb->'order'->>'rid',''),NULLIF(o.raw_json::jsonb->'order'->>'srid',''),NULLIF(o.raw_json::jsonb->>'rid',''),NULLIF(o.raw_json::jsonb->>'srid',''),NULLIF(o.raw_json::jsonb->'order'->>'orderUid',''),o.raw_json::jsonb->>'orderUid')=ANY($2::text[])
      LIMIT 50001`, [selected, srids]) : Promise.resolve({ rows: [] })
  ]);
  if (purchases.rows.length > 50000 || costs.rows.length > 50000) return {status:422,ok:false,error:'Слишком много записей себестоимости.'};
  const dates = finance.rows.map(x => Number(x.rr_date)).filter(x => Number.isFinite(x) && x > 0);
  const since = dates.length ? Math.min(...dates) : 0, until = dates.length ? Math.max(...dates) + 1 : 1;
  const allocationInputs=await readWbOrderAdvertisingInputs(selected,finance.rows);
  if(allocationInputs.error)return {status:422,ok:false,error:allocationInputs.error};
  const audit = buildWbOperationAudit({ market: selected, rows: finance.rows, links: links.rows, products: products.rows,
    purchaseRows: purchases.rows, saleCosts: costs.rows, since, until, allDates: true,...allocationInputs });
  const byId = new Map(audit.operations.map(x => [x.rrdId, x]));
  const histories=requests.map(({shkId,nmId,productId})=>{
    const count=finance.rows.filter(row=>{const raw=typeof row.raw_json==='string'?JSON.parse(row.raw_json):row.raw_json||{};return String(raw.shkId||raw.shk_id||'')===shkId}).length;
    if(count>5000)return {ok:false,shkId,nmId,productId,error:'Больше 5 000 операций одного ШК. История не усечена.',status:422};
    const units = audit.units.filter(u => u.shkId === shkId && (!productId || u.productKey === 'p:' + productId)
      && (!nmId || u.rows.some(id => byId.get(id)?.nmId === nmId)));
    if (units.length > 1) return {ok:false,shkId,nmId,productId,error:'Неоднозначная привязка истории ШК. Нельзя объединить разные товары.',status:409};
    const operations = units.length ? units[0].rows.map(id => byId.get(id)) : [];
    const resolvedNmId = nmId || operations.find(x => x.nmId)?.nmId || '';
    return {ok:true,scope:'unit-history',market:selected,shkId,nmId:resolvedNmId,productId,operations,
      range:{since:operations.length?Math.min(...operations.map(x=>x.date)):0,until:operations.length?Math.max(...operations.map(x=>x.date))+1:1,timezone:'Asia/Almaty'}};
  });
  return {ok:true,histories};
}
reportsRouter.get('/wb-unit-history',asyncRoute(async(req,res)=>{
 const selected=market(req.query.market),request=unitHistoryRequest(req.query);
 if(!['WB','WB2'].includes(selected)||!validUnitHistoryRequest(request))return res.status(400).json({ok:false,error:'Проверьте кабинет, ШК и товар'});
 const result=await readWbUnitHistoryBatch(selected,[request]);
 if(!result.ok)return res.status(result.status).json({ok:false,error:result.error});
 const history=result.histories[0];return res.status(history.status||200).json(history);
}));
reportsRouter.get('/wb-unit-histories',asyncRoute(async(req,res)=>{
 const selected=market(req.query.market);let values;try{values=JSON.parse(String(req.query.units||''))}catch{}
 if(!['WB','WB2'].includes(selected)||!Array.isArray(values)||!values.length||values.length>20)return res.status(400).json({ok:false,error:'Выберите от 1 до 20 ШК'});
 const requests=values.map(unitHistoryRequest);
 if(!requests.every(validUnitHistoryRequest))return res.status(400).json({ok:false,error:'Проверьте кабинет, ШК и товар'});
 const result=await readWbUnitHistoryBatch(selected,requests);
 if(!result.ok)return res.status(result.status).json({ok:false,error:result.error});
 res.json({ok:true,scope:'unit-histories',market:selected,histories:result.histories});
}));

async function readWbReportReconciliation(selected,since,until,reportRows,daily=false){
 const finance=await pool.query(`SELECT f.* FROM wb_finance_rows f WHERE f.market=$1 AND (${wbFinancePeriodSql('f')}) >= $2 AND (${wbFinancePeriodSql('f')}) < $3 ORDER BY rr_date,rrd_id LIMIT 50001`,[selected,since,until]);
 if(finance.rows.length>50000)return {error:'Больше 50 000 операций. Выберите более короткий период.'};
  const srids = [...new Set(finance.rows.map(x => {
    const raw = typeof x.raw_json === 'string' ? JSON.parse(x.raw_json) : x.raw_json || {};
    return String(raw.srid || raw.orderUid || raw.order_uid || '').trim();
  }).filter(Boolean))];
  const [links, products, purchases, costs] = await Promise.all([
    pool.query('SELECT market,sku,product_id AS "productId" FROM product_links WHERE market=$1', [selected]),
    pool.query('SELECT id,name,payload FROM warehouse_products'),
    pool.query('SELECT product_id,qty,status,payload FROM warehouse_purchases WHERE status=ANY($1::text[]) LIMIT 50001', [['received', 'at_warehouse']]),
    srids.length ? pool.query(`SELECT o.market,COALESCE(NULLIF(o.raw_json::jsonb->'order'->>'rid',''),NULLIF(o.raw_json::jsonb->'order'->>'srid',''),NULLIF(o.raw_json::jsonb->>'rid',''),NULLIF(o.raw_json::jsonb->>'srid',''),NULLIF(o.raw_json::jsonb->'order'->>'orderUid',''),o.raw_json::jsonb->>'orderUid') AS srid,
      s.product_id AS "productId",s.qty,s.payload->>'cost' AS cost,s.payload->>'stockShortage' AS "stockShortage"
      FROM warehouse_sales s JOIN marketplace_order_lines o ON o.market=s.channel AND s.external_key=o.market||':'||o.order_id||':'||o.entry_id
      WHERE s.channel=$1 AND COALESCE(NULLIF(o.raw_json::jsonb->'order'->>'rid',''),NULLIF(o.raw_json::jsonb->'order'->>'srid',''),NULLIF(o.raw_json::jsonb->>'rid',''),NULLIF(o.raw_json::jsonb->>'srid',''),NULLIF(o.raw_json::jsonb->'order'->>'orderUid',''),o.raw_json::jsonb->>'orderUid')=ANY($2::text[])
      LIMIT 50001`, [selected, srids]) : Promise.resolve({ rows: [] })
  ]);
  if (purchases.rows.length > 50000 || costs.rows.length > 50000) return {error:'Слишком много записей себестоимости.'};
 return {products:reconcileWbReportProducts({market:selected,reportRows,financeRows:finance.rows,links:links.rows,products:products.rows,purchaseRows:purchases.rows,saleCosts:costs.rows,daily})};
}

// A WB logistics/fee row may have doc_type=Продажа and qty=1.
// The actual operation (same precedence as the detailed audit) decides whether it is a buyout.
export const wbReportOperationSql = "lower(COALESCE(NULLIF(btrim(f.raw_json::jsonb->>'sellerOperName'),''),NULLIF(btrim(f.raw_json::jsonb->>'supplierOperName'),''),NULLIF(btrim(f.raw_json::jsonb->>'supplier_oper_name'),''),NULLIF(btrim(f.operation),''),NULLIF(btrim(f.raw_json::jsonb->>'docTypeName'),''),NULLIF(btrim(f.raw_json::jsonb->>'doc_type_name'),''),btrim(f.doc_type)))";
reportsRouter.get('/wb-finance-products', asyncRoute(async (req, res) => {
  const selected = market(req.query.market);
  if (!['WB', 'WB2'].includes(selected)) return res.status(400).json({ ok: false, error: 'market must be WB or WB2' });
  const days = Number(req.query.days || 1);
  const { since, until } = requestPeriodBounds(req),daily=req.query.daily==='1',daySql="to_char(to_timestamp(("+wbFinancePeriodSql('f')+")/1000.0) AT TIME ZONE 'Asia/Almaty','YYYY-MM-DD')";
  if(daily&&until-since>64*86400000)return res.status(400).json({ok:false,error:'Дневной диапазон не более 64 дней'});
  const daysList = [];
  for (let time = since; time < until; time += 86_400_000) daysList.push(dateKey(time));
  const [result, adResult] = await Promise.all([pool.query(`SELECT ${daily?daySql+' AS day,COUNT(*) AS "financeRowCount",':''}f.vendor_code AS "vendorCode",f.nm_id AS "nmId",MAX(f.title) AS title,l.product_id AS "productId",
    SUM(CASE WHEN ${wbReportOperationSql}='продажа' THEN ABS(f.qty) WHEN ${wbReportOperationSql}='возврат' THEN -ABS(f.qty) ELSE 0 END) AS qty,
    SUM(CASE WHEN ${wbReportOperationSql}='продажа' THEN ABS(f.qty) ELSE 0 END) AS "saleQty",
    SUM(CASE WHEN ${wbReportOperationSql}='возврат' THEN ABS(f.qty) ELSE 0 END) AS "returnQty",
    SUM(CASE WHEN ${wbReportOperationSql}='продажа' THEN ABS(f.retail_amount) * COALESCE(
      NULLIF(f.raw_json::jsonb->>'commissionPercent','')::double precision,
      NULLIF(f.raw_json::jsonb->>'commission_percent','')::double precision,0) ELSE 0 END) AS "commissionPctWeighted",
    SUM(CASE WHEN ${wbReportOperationSql}='продажа' AND COALESCE(
      NULLIF(f.raw_json::jsonb->>'commissionPercent',''),
      NULLIF(f.raw_json::jsonb->>'commission_percent','')) IS NOT NULL
      THEN ABS(f.retail_amount) ELSE 0 END) AS "commissionPctWeight",
    SUM(CASE WHEN ${wbReportOperationSql} IN ('продажа','возврат') THEN
      CASE WHEN ${wbReportOperationSql}='возврат' THEN -1 ELSE 1 END *
      COALESCE(ABS(f.qty)*ABS(COALESCE(NULLIF(f.raw_json::jsonb->>'retailPriceWithDisc','')::double precision,NULLIF(f.raw_json::jsonb->>'retail_price_withdisc_rub','')::double precision)),ABS(f.retail_amount)) ELSE 0 END) AS "retailAmount",
    SUM(f.retail_amount) AS "buyerAmount",SUM(CASE WHEN ${wbReportOperationSql}='возврат' THEN -ABS(f.for_pay) ELSE f.for_pay END) AS "forPay",SUM(CASE WHEN ${wbReportOperationSql}='возврат' THEN -ABS(f.acquiring_fee) ELSE f.acquiring_fee END) AS acquiring,
    SUM(f.delivery_service) AS delivery,SUM(f.paid_storage) AS storage,SUM(f.paid_acceptance) AS acceptance,
    SUM(CASE WHEN lower(COALESCE(NULLIF(f.raw_json::jsonb->>'bonusTypeName',''),NULLIF(f.raw_json::jsonb->>'bonus_type_name',''),'')) LIKE '%wb продвижение%' THEN 0 ELSE f.deduction END) AS deduction,
    SUM(CASE WHEN lower(COALESCE(NULLIF(f.raw_json::jsonb->>'bonusTypeName',''),NULLIF(f.raw_json::jsonb->>'bonus_type_name',''),'')) LIKE '%wb продвижение%' THEN f.deduction ELSE 0 END) AS "promotionDeduction",
    SUM(f.penalty) AS penalty,SUM(f.additional_payment) AS "additionalPayment",
    SUM(f.rebill_logistic_cost) AS rebill FROM wb_finance_rows f
    LEFT JOIN LATERAL (
      -- Finance lowercases articles and may append spaces; live sales and saved links preserve their case.
      -- Resolve a unique stored identity, never an arbitrary first row or the warehouse display name.
      SELECT MIN(pl.product_id) AS product_id FROM product_links pl
      WHERE pl.market=f.market AND ((f.nm_id<>'' AND pl.sku=f.nm_id)
        OR (btrim(f.vendor_code)<>'' AND lower(btrim(pl.sku))=lower(btrim(f.vendor_code))))
      HAVING COUNT(DISTINCT pl.product_id)=1
    ) l ON TRUE
    WHERE f.market=$1 AND (${wbFinancePeriodSql("f")}) >= $2 AND (${wbFinancePeriodSql("f")}) < $3
    GROUP BY ${daily?daySql+',':''}f.vendor_code,f.nm_id,l.product_id ORDER BY SUM(f.for_pay) DESC`, [selected, since, until]),
    daysList.length
      ? pool.query('SELECT day,advert_id AS "advertId",campaign,payment_type AS "paymentType",amount,nm_ids AS "nmIds",upd_num,raw_json FROM wb_ad_costs WHERE market=$1 AND day=ANY($2::text[])', [selected, daysList])
      : Promise.resolve({ rows: [] })]);
  const attribution = await resolveWbAdvertising(selected, adResult.rows);
  const rows = [...result.rows];
  const dayAds=new Map();for(const ad of attribution.rows){if(!ad.productId)continue;const key=ad.day+':'+ad.productId;dayAds.set(key,(dayAds.get(key)||0)+Number(ad.amount||0))}
  for (const [productId] of (daily?[]:attribution.byProduct)) {
    if (rows.some(row => String(row.productId || '') === String(productId))) continue;
    const linkedAd = attribution.rows.find(row => row.productId === String(productId));
    rows.push({ productId: String(productId), nmId: linkedAd?.nmIds?.[0] || '', vendorCode: '', title: linkedAd?.productName || '',
      qty: 0, saleQty: 0, returnQty: 0, commissionPctWeighted: 0, commissionPctWeight: 0, retailAmount: 0, forPay: 0,
      acquiring: 0, delivery: 0, storage: 0, acceptance: 0, deduction: 0, promotionDeduction: 0, penalty: 0,
      additionalPayment: 0, rebill: 0 });
  }
  const consumedAdvertising = new Set();
  const products = rows.map(row => {
    const wbCharges = Number(row.delivery || 0) + Number(row.storage || 0) + Number(row.acceptance || 0) + Number(row.deduction || 0) + Number(row.penalty || 0) + Number(row.rebill || 0);
    const productId = String(row.productId || ''), key = (daily?row.day+':':'')+(productId ? 'p:' + productId : 'nm:' + String(row.nmId || ''));
    const productAdvertising = productId && !consumedAdvertising.has(key) ? (daily?dayAds.get(row.day+':'+productId):attribution.byProduct.get(productId)) || 0 : 0;
    consumedAdvertising.add(key);
    const wbExpenses = Number(row.retailAmount || 0) - Number(row.forPay || 0) + wbCharges;
    const saleQty = Math.max(0, Number(row.saleQty || 0));
    const avgDelivery = saleQty > 0 ? Math.max(0, Number(row.delivery || 0) + Number(row.rebill || 0)) / saleQty : null;
    const commissionPctWeight = Math.max(0, Number(row.commissionPctWeight || 0));
    const avgCommissionPct = commissionPctWeight > 0 ? Number(row.commissionPctWeighted || 0) / commissionPctWeight : null;
    return { ...row, wbCharges, wbExpenses, advertising: productAdvertising, avgDelivery, avgCommissionPct,
      netBeforeCost: Number(row.forPay || 0) - wbCharges + Number(row.additionalPayment || 0) - productAdvertising };
  });
  const reconciled=await readWbReportReconciliation(selected,since,until,products,daily);
  if(reconciled.error)return res.status(422).json({ok:false,error:reconciled.error});
  if(daily){
    const fields=['retailAmount','forPay','acquiring','delivery','storage','acceptance','deduction','promotionDeduction','penalty','additionalPayment','rebill'];
    const dailyRows=daysList.map(day=>{const products=reconciled.products.filter(p=>p.day===day),summary={financeRowCount:products.reduce((n,p)=>n+Number(p.financeRowCount||0),0),advertising:adResult.rows.filter(a=>a.day===day).reduce((n,a)=>n+Number(a.amount||0),0)};for(const field of fields)summary[field]=products.reduce((n,p)=>n+Number(p[field]||0),0);summary.financeAvailable=summary.financeRowCount>0;return{day,summary,products}});
    return res.json({ok:true,market:selected,daily:dailyRows,range:{since,until}});
  }
  res.json({ ok: true, market: selected, days, range: { since, until, timezone: 'Asia/Almaty', businessTimezone: 'Europe/Moscow' }, products:reconciled.products,
    advertising: attribution.total, unmatchedAdvertising: attribution.unmatched, autoRecoveredAdvertising: attribution.autoRecovered });
}));

reportsRouter.get('/wb-ad-link-audit', asyncRoute(async (req, res) => {
  const selected = market(req.query.market);
  if (!['WB', 'WB2'].includes(selected)) return res.status(400).json({ ok: false, error: 'market must be WB or WB2' });
  const raw = req.query.days;
  const requested = raw === undefined || raw === '' ? 180 : Number(raw);
  let since, until, days;
  if (requested === 0) {
    ({ since, until } = requestPeriodBounds(req));
    days = 0;
  } else if (requested === -1) {
    ({ since, until } = periodBounds(-1));
    days = -1;
  } else {
    days = Math.max(1, Math.min(365, Number.isFinite(requested) ? requested : 180));
    ({ since, until } = periodBounds(days));
  }
  const daysList = [];
  for (let time = since; time < until; time += 86_400_000) daysList.push(dateKey(time));
  const adResult = daysList.length
    ? await pool.query('SELECT day,advert_id AS "advertId",campaign,payment_type AS "paymentType",amount,nm_ids AS "nmIds",upd_num,raw_json FROM wb_ad_costs WHERE market=$1 AND day=ANY($2::text[]) ORDER BY day DESC,advert_id', [selected, daysList])
    : { rows: [] };
  const attribution = await resolveWbAdvertising(selected, adResult.rows);
  res.json({ ok: true, market: selected, days, range: { since, until, timezone: 'Asia/Almaty' },
    totalAdvertising: attribution.total, linkedAdvertising: attribution.total - attribution.unmatched,
    unmatchedAdvertising: attribution.unmatched, autoRecoveredAdvertising: attribution.autoRecovered,
    linkedRows: attribution.rows.filter(row => row.status === 'linked').length,
    unmatchedRows: attribution.rows.filter(row => row.status !== 'linked').length,
    rows: attribution.rows });
}));

reportsRouter.get('/wb-dashboard-buyouts', asyncRoute(async (req, res) => {
  const selected = market(req.query.market);
  const days = Number(req.query.days || 1);
  const cached = await pool.query('SELECT payload,updated_at AS "updatedAt",last_error AS "lastError" FROM wb_buyout_cache WHERE market=$1 AND period_key=$2', [selected, String(days)]);
  if (cached.rowCount && cached.rows[0].payload) {
    try { return res.json({ ...JSON.parse(cached.rows[0].payload), ok: true, cached: true, updatedAt: cached.rows[0].updatedAt, lastError: cached.rows[0].lastError }); } catch {}
  }
  const { since, until } = periodBounds(days);
  const result = await pool.query('SELECT COALESCE(SUM(buyout_count),0)::bigint AS "buyoutCount",COALESCE(SUM(buyout_sum),0) AS "buyoutSum" FROM wb_dashboard_daily WHERE market=$1 AND day >= $2 AND day <= $3', [selected, dateKey(since), dateKey(until - 1)]);
  res.json({ ok: true, available: true, market: selected, days, ...result.rows[0], products: [], currency: 'KZT', source: 'PostgreSQL WB daily cache' });
}));

reportsRouter.get('/wb-sales-live', asyncRoute(async (req, res) => {
  const selected = market(req.query.market);
  const days = Number(req.query.days || 1);
  const { since, until } = periodBounds(days);
  const result = await pool.query(`SELECT r.vendor_code AS "vendorCode",r.nm_id AS "nmId",l.product_id AS "productId",
    SUM(CASE WHEN r.is_return=1 THEN -1 ELSE 1 END) AS qty,
    SUM(CASE WHEN r.is_return=1 THEN -r.finished_price ELSE r.finished_price END) AS "buyoutSum",
    SUM(CASE WHEN r.is_return=1 THEN -r.for_pay ELSE r.for_pay END) AS "forPay"
    FROM wb_sales_live_rows r LEFT JOIN LATERAL (
      SELECT pl.product_id FROM product_links pl
      WHERE pl.market=r.market AND pl.sku IN (r.barcode,r.vendor_code,r.nm_id)
      ORDER BY CASE WHEN pl.sku=r.barcode THEN 0 WHEN pl.sku=r.vendor_code THEN 1 ELSE 2 END LIMIT 1
    ) l ON TRUE
    WHERE r.market=$1 AND r.sale_date >= $2 AND r.sale_date < $3 GROUP BY r.vendor_code,r.nm_id,l.product_id`, [selected, since, until]);
  const products = result.rows.map(row => ({ ...row, title: row.vendorCode || row.nmId, priceLinked: Number(row.buyoutSum || 0) !== 0 }));
  res.json({ ok: true, available: true, market: selected, days, range: { since, until, timezone: 'Asia/Almaty' },
    buyoutCount: products.reduce((sum, row) => sum + Number(row.qty || 0), 0), buyoutSum: products.reduce((sum, row) => sum + Number(row.buyoutSum || 0), 0),
    forPay: products.reduce((sum, row) => sum + Number(row.forPay || 0), 0), products, currency: 'KZT', source: 'PostgreSQL WB sales cache' });
}));

reportsRouter.get('/wb-realized-status', asyncRoute(async (req, res) => {
  const selected = market(req.query.market);
  const days = Number(req.query.days || 1);
  const { since, until } = periodBounds(days);
  const [rows, state] = await Promise.all([
    pool.query(`SELECT * FROM wb_realized_status_tracker WHERE market=$1 AND ((sold_at >= $2 AND sold_at < $3) OR (returned_at >= $2 AND returned_at < $3))`, [selected, since, until]),
    pool.query('SELECT * FROM wb_realized_tracker_state WHERE market=$1', [selected])
  ]);
  const products = new Map(); let sales = 0, returns = 0, buyoutSum = 0;
  for (const row of rows.rows) {
    const key = row.sku || row.nm_id || row.order_id;
    const item = products.get(key) || { vendorCode: row.sku, nmId: row.nm_id, title: row.sku || row.nm_id, qty: 0, buyoutSum: 0, priceLinked: true };
    if (Number(row.sold_at) >= since && Number(row.sold_at) < until) { item.qty++; item.buyoutSum += Number(row.unit_price); sales++; buyoutSum += Number(row.unit_price); }
    if (Number(row.returned_at) >= since && Number(row.returned_at) < until) { item.qty--; item.buyoutSum -= Number(row.unit_price); returns++; buyoutSum -= Number(row.unit_price); }
    products.set(key, item);
  }
  const status = state.rows[0] || {};
  res.json({ ok: true, available: true, market: selected, days, range: { since, until, timezone: 'Asia/Almaty' }, sales, returns,
    netQty: sales - returns, buyoutCount: sales - returns, buyoutSum, forPay: 0, products: [...products.values()].filter(row => row.qty),
    currency: 'KZT', priceComplete: true, payoutEstimated: true, statusTracked: true, coverageComplete: true,
    initializedAt: Number(status.initialized_at || 0), lastSyncAt: Number(status.last_sync_at || 0), recoveryTag: String(status.recovery_tag || ''), source: 'PostgreSQL WB status tracker' });
}));
