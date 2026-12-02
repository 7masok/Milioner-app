import { ensureCache } from './business-dashboard-cache.js';
import { pool } from './db.js';

const PREFIX = 'kaspi-ads-week:';
const PRICE_PREFIX = 'kaspi-ads-price:';

export function hasKaspiPriceLink(product) {
  const aliases = Array.isArray(product?.kaspiAliases) ? product.kaspiAliases : [];
  return [product?.kaspi,...aliases].some(sku => String(sku || '').trim());
}

export function changedKaspiPrices(previous, products) {
  const priceOf = product => {
    const price = Number(product.kaspiPrice);
    return Number.isFinite(price) && price > 0 ? price : null;
  };
  const before = new Map(previous.map(product => [String(product.id), priceOf(product)]));
  return products.flatMap(product => {
    const productId = String(product.id);
    if (!before.has(productId) || !hasKaspiPriceLink(product)) return [];
    const price = priceOf(product), oldPrice = before.get(productId);
    return price !== oldPrice ? [{productId,before:oldPrice,price}] : [];
  });
}

export async function archiveKaspiPrices(client, changes, revision, at) {
  if (!changes.length) return;
  await client.query(`INSERT INTO business_dashboard_cache(cache_key,version,source_revision,payload,generated_at)
    VALUES($1,'kaspi-ads-price-v1','',$2::jsonb,$3) ON CONFLICT(cache_key) DO NOTHING`,
  [PRICE_PREFIX+revision,JSON.stringify(changes),at]);
}

export async function readKaspiWeekPriceChanges(db,from,to) {
  await ensureCache();
  const {rows}=await db.query(`SELECT payload,generated_at FROM business_dashboard_cache
    WHERE cache_key LIKE $1 AND generated_at >= $2 AND generated_at < $3 ORDER BY generated_at`,
    [PRICE_PREFIX+'%',from,to]);
  return rows.flatMap(row=>row.payload.map(change=>({...change,at:Number(row.generated_at)})));
}

export async function archiveKaspiWeeks(client, weeks) {
  if (!weeks.length) return;
  await client.query(`INSERT INTO business_dashboard_cache(cache_key,version,source_revision,payload,generated_at)
    SELECT $2 || (report->>'week'),'kaspi-ads-v1','',report,COALESCE((report->>'updatedAt')::bigint,0)
    FROM jsonb_array_elements($1::jsonb) AS report
    ON CONFLICT(cache_key) DO UPDATE SET payload=EXCLUDED.payload,generated_at=EXCLUDED.generated_at
    WHERE business_dashboard_cache.generated_at <= EXCLUDED.generated_at`,
  [JSON.stringify(weeks), PREFIX]);
}

export function kaspiProductWeeks(reports, productId, activeTest) {
  const matches = row => String(row?.productId ?? '') === productId;
  const weeks = new Map(), changes = new Map(), tests = new Map();
  function addWeek(report, totals, preliminary, primary) {
    if (!report?.from || !report.to) return;
    const row = totals?.products?.find(matches);
    if (!row) return;
    const existing = weeks.get(report.from);
    if (existing) {
      const fromOrders=totals.basis==='orders', existingFromOrders=existing.basis==='orders';
      if (fromOrders!==existingFromOrders ? existingFromOrders : !primary||existing.primary) return;
    }
    const {profit, qty, orderCount, spend, views, clicks, orders, bids} = row;
    weeks.set(report.from, {from:report.from,to:report.to,basis:totals.basis,profit,qty,orderCount,spend,views,clicks,orders,bids,
      preliminary:!!preliminary,primary});
  }
  const prices = [];
  for (const report of reports) {
    addWeek(report, report.totals, report.preliminary, true);
    addWeek(report.comparison, report.comparison?.totals, report.comparison?.preliminary, false);
    const price = Object.hasOwn(report.prices || {},productId) ? Number(report.prices[productId]) : null;
    if (price > 0) prices.push({price,at:report.pricesCapturedAt || report.week, dateKnown:!!report.pricesCapturedAt});
    for (const event of [...(report.actions || []),...(report.observed || []),...(report.weekBidChanges || [])]) {
      if (!matches(event) || (event.status && event.status !== 'applied') || !(event.bid >= 3)) continue;
      const at = event.at || report.week;
      const key = JSON.stringify([at,event.campaignId || event.campaign,event.sku,event.bid]);
      const previous = changes.get(key);
      if (previous?.before != null && event.before == null) continue;
      changes.set(key,{at,before:event.before,bid:event.bid,campaign:event.campaign,reason:event.reason});
    }
    for(const test of [report.priceTest,...(report.priceTests||[])])if(matches(test))tests.set(test.startedAt,test);
  }
  if (matches(activeTest)) tests.set(activeTest.startedAt,{...tests.get(activeTest.startedAt),...activeTest});
  return {
    weeks:[...weeks.values()].map(({primary,...week})=>week).sort((a,b)=>b.from.localeCompare(a.from)),
    bids:[...changes.values()].sort((a,b)=>b.at-a.at),
    prices:prices.sort((a,b)=>b.at-a.at),
    tests:[...tests.values()].sort((a,b)=>b.startedAt-a.startedAt)
  };
}

export async function readKaspiProductWeeks(productId, db = pool) {
  if (db === pool) await ensureCache();
  const {rows} = await db.query(`SELECT payload FROM business_dashboard_cache WHERE cache_key LIKE $1
    UNION ALL
    SELECT report FROM warehouse_state, jsonb_each(coalesce(payload::jsonb->'settings'->'kaspiWeeklyReports','{}'::jsonb)) AS recent(key,report)
    WHERE id=1`, [PREFIX+'%']);
  const [{rows:[current]},{rows:priceChanges}] = await Promise.all([
    db.query(`SELECT payload::jsonb->'settings'->'kaspiPriceTests'->$1::text AS test,
      payload::jsonb->'settings'->'kaspiCapBidTests'->$1::text AS bid_tests
      FROM warehouse_state WHERE id=1`, [productId]),
    db.query(`SELECT item->'before' AS before,item->'price' AS price,generated_at AS at
      FROM business_dashboard_cache, jsonb_array_elements(
        CASE WHEN cache_key LIKE $2 THEN payload ELSE '[]'::jsonb END) AS item
      WHERE cache_key LIKE $2 AND item->>'productId'=$1 ORDER BY generated_at DESC`,[productId,PRICE_PREFIX+'%'])
  ]);
  const reports = new Map();
  for (const {payload} of rows) {
    const previous = reports.get(payload.week);
    if (!previous || (payload.updatedAt || 0) >= (previous.updatedAt || 0)) reports.set(payload.week,payload);
  }
  return {...kaspiProductWeeks(reports.values(),productId,current?.test),priceChanges,bidTests:current?.bid_tests||[]};
}
