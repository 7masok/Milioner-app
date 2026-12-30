import {wb3OrderProduct} from './wb3-order-model.js';
import {createWbOrderProductResolver} from './wb-order-product.js';
import {config} from './config.js';
import {captureMovementBalance} from './movement-stock-balance.js';
import {effectiveKaspiRow} from './kaspi-order-content.js';
import crypto from 'node:crypto';
import { transaction } from './db.js';
import { pruneWarehouseBackups } from './warehouse-backups.js';
import { kaspiOrderIsCollected } from './kaspi-status.js';
import { wbOrderIsActive, wbOrderIsCollected } from './wb-status.js';
import {
  hydrateWarehouseMovements,
  legacyCompatibleWarehousePayload,
  parseWarehousePayload,
  persistWarehouseMovements
} from './warehouse-movements.js';
import { hydrateWarehouseSales, replaceWarehouseSales } from './warehouse-sales.js';
import { hydrateWarehouseReservations, replaceWarehouseReservations } from './warehouse-reservations.js';
import { hydrateWarehouseProducts, persistWarehouseProducts } from './warehouse-products.js';
import { warehousePayloadForStorage } from './warehouse-document.js';
import { hydrateWarehousePurchases, persistWarehousePurchases } from './warehouse-purchases.js';
import { consumeTrackedPurchaseLots, restoreTrackedPurchaseLots } from './purchase-sale-lots.js';

// The server became authoritative for marketplace orders on 24 August 2026.
// Never backfill older rows: some of them were already written by the former
// browser-side reconciler and do not all have a stable external key.
const SERVER_SALE_CUTOVER = Date.UTC(2026, 7, 24, 0, 0, 0);

function upper(value) { return String(value || '').trim().toUpperCase(); }

function isCancelled(market, status, state) {
  const s = upper(status), w = upper(state);
  if (market === 'Kaspi') return ['CANCELLED', 'CANCELLING', 'RETURNED', 'KASPI_DELIVERY_RETURN_REQUESTED'].includes(s);
  return s === 'CANCEL' || ['CANCELED', 'CANCELLED', 'CANCELED_BY_CLIENT', 'CANCELLED_BY_CLIENT', 'DECLINED_BY_CLIENT', 'DEFECT'].includes(w);
}

function isCollected(market, status, state) {
  if (isCancelled(market, status, state)) return false;
  const s = upper(status), w = upper(state);
  if (market === 'Kaspi') return kaspiOrderIsCollected(s, w);
  return wbOrderIsCollected(s, w);
}

function externalKey(market, row) {
  return `${market}:${String(row.order_id)}:${String(row.entry_id)}`;
}

function uid(prefix, key, now) {
  return `${prefix}-${crypto.createHash('sha1').update(`${key}:${now}`).digest('hex').slice(0, 20)}`;
}

function components(product) {
  if (String(product?.kind || 'simple') !== 'bundle' || !Array.isArray(product?.components)) return [];
  return product.components.map(row => ({ productId: String(row?.productId || ''), qty: Math.max(1, Number(row?.qty) || 1) })).filter(row => row.productId);
}

function consumeProduct(state, products, product, qty, label, now, orderKey, changedLots) {
  const targets = components(product).length
    ? components(product).map(row => ({ product: products.get(row.productId), qty: qty * row.qty, bundle: product.name }))
    : [{ product, qty, bundle: '' }];
  let totalCost = 0, shortage = 0;
  const fifoLots = [];
  for (const target of targets) {
    if (!target.product) continue;
    const before = Math.max(0, Number(target.product.stock) || 0);
    const taken = Math.min(before, target.qty);
    const used = target.bundle ? [] : consumeTrackedPurchaseLots(state.purchases, target.product.id, before, target.qty);
    for (const part of used) changedLots.add(part.purchaseId);
    fifoLots.push(...used);
    target.product.stock = Math.max(0, before - target.qty);
    totalCost += target.qty * Math.max(0, Number(target.product.cost) || 0);
    shortage += Math.max(0, target.qty - before);
    state.movements.unshift(captureMovementBalance({
      id: uid('market-sale-movement', `${label}:${target.product.id}`, now),
      date: now,
      type: 'продажа',
      externalKey: orderKey,
      productId: String(target.product.id),
      qty: -taken,
      ...(used.length ? { fifoLots: used } : {}),
      extra: `${label} · собрано на маркетплейсе${target.bundle ? ` · набор «${target.bundle}»` : ''}${target.qty > before ? ` · нехватка ${target.qty - before} шт.` : ''}`
    },target.product.stock));
  }
  return { unitCost: qty ? totalCost / qty : 0, shortage, fifoLots };
}

function restorePrematureWbSale(state, products, row, market, changedLots) {
  if (market === 'Kaspi' || !wbOrderIsActive(row.status, row.state)) return 0;
  const key = externalKey(market, row);
  const matches = state.sales.filter(sale => sale?.serverReconciled === true && String(sale?.externalKey || '') === key);
  if (!matches.length) return 0;
  const qty = matches.reduce((sum, sale) => sum + Math.max(0, Number(sale?.qty) || 0), 0);
  if (!qty) return 0;
  const label = `${market} ${String(row.code || row.order_id)}`;
  const manualReceipt=state.settings?.wbReturnReceipts?.[key];
  const now = Date.now();
  const debits = state.movements.filter(movement =>
    movement.type === 'продажа' && !movement.stockRestoredAt &&
    (movement.externalKey ? movement.externalKey === key :
      String(movement.extra || '').startsWith(`${label} · собрано на маркетплейсе`))
  );
  for (const movement of debits) {
    const productId = String(movement.productId || '');
    const product = products.get(productId);
    const taken = Math.max(0, -(Number(movement.qty) || 0));
    const recounted = state.movements.some(other =>
      String(other.productId || '') === productId &&
      String(other.type || '').toLowerCase() === 'инвентаризация' &&
      Number(other.updatedAt || other.date) >= Number(movement.date)
    );
    const restoredQty = product && !recounted && !manualReceipt ? taken : 0;
    if (restoredQty) {
      product.stock = Math.max(0, Number(product.stock) || 0) + restoredQty;
      for (const lot of restoreTrackedPurchaseLots(state.purchases, movement.fifoLots || [])) changedLots.add(String(lot.id));
    }
    movement.stockRestoredAt = now;
    state.movements.unshift(captureMovementBalance({
      id: uid('market-sale-restore', `${key}:${movement.id}`, now),
      date: now, type: 'возврат', productId, qty: restoredQty,
      externalKey: key, reversesMovementId: movement.id,
      extra: `${label} · отмена преждевременного списания · возвращено ${restoredQty} шт.${manualReceipt ? ' · возврат уже обработан вручную, повторный приход заблокирован' : recounted ? ' · остаток уже уточнён инвентаризацией' : ''}`
    },product?.stock));
  }
  if (!debits.length) state.movements.unshift({
    id: uid('market-sale-restore-review', key, now), date: now,
    type: 'возврат', productId: String(matches[0].productId || ''),
    qty: 0, externalKey: key,
    extra: manualReceipt ? `${label} · возврат уже обработан вручную, повторный приход заблокирован` : `${label} · отмена преждевременной продажи · нет записи списания, остаток не изменён; требуется проверка`
  });
  state.sales = state.sales.filter(sale => !(sale?.serverReconciled === true && String(sale?.externalKey || '') === key));
  return qty;
}

export async function reconcileMarketplaceSales(market) {
  if (!['Kaspi', 'WB', 'WB2'].includes(market)) throw new Error('Unsupported marketplace');
  return transaction(async client => {
    await client.query('SELECT pg_advisory_xact_lock($1)', [730021]);
    const stored = await client.query('SELECT payload,revision FROM warehouse_state WHERE id=1 FOR UPDATE');
    if (!stored.rowCount) return { changed: false, market, reason: 'warehouse-not-initialized' };
    const wb3=config.storeProfile==='WB3'&&market==='WB';
    const rows = await client.query(`SELECT o.order_id,o.entry_id,o.code,o.status,o.state,o.creation_date,o.qty,o.unit_price,
        o.seller_delivery_cost,o.marketplace_fee,o.fee_source,o.total_price,l.product_id${(market==='WB'||market==='WB2')?',o.sku,o.raw_json':''}
      FROM marketplace_order_lines o
      LEFT JOIN product_links l ON l.market=o.market AND l.sku=o.sku
      WHERE o.market=$1 AND o.creation_date >= $2
      ORDER BY o.creation_date,o.order_id,o.entry_id`, [market, SERVER_SALE_CUTOVER]);
    const state = await hydrateWarehousePurchases(client, await hydrateWarehouseProducts(client, await hydrateWarehouseReservations(client, await hydrateWarehouseSales(client, await hydrateWarehouseMovements(client, parseWarehousePayload(stored.rows[0].payload))))));
    state.products = Array.isArray(state.products) ? state.products : [];
    state.sales = Array.isArray(state.sales) ? state.sales : [];
    state.reservations = Array.isArray(state.reservations) ? state.reservations : [];
    const products = new Map(state.products.map(product => [String(product?.id || ''), product]));
    if(wb3)for(const row of rows.rows)row.product_id=wb3OrderProduct(row,state.products)?.id||null;
    else if(market==='WB'||market==='WB2'){
      const resolveWb=createWbOrderProductResolver(state.products,market);
      for(const row of rows.rows)if(row.raw_json)row.product_id=resolveWb(row)?.productId||null;
    }
    const changedLots = new Set();
    let restored = 0;
    for (const row of rows.rows) restored += restorePrematureWbSale(state, products, row, market, changedLots);
    const existing = new Set(state.sales.map(sale => String(sale?.externalKey || '')).filter(Boolean));
    let sold = 0, unlinked = 0;
    const now = Date.now();
    for (const rawRow of rows.rows) {
      const row=market==='Kaspi'?effectiveKaspiRow(state,rawRow):rawRow;
      if (!isCollected(market, row.status, row.state)) continue;
      const key = externalKey(market, row);
      if (existing.has(key)) continue;
      const product = products.get(String(row.product_id || ''));
      const qty = Math.max(0, Number(row.qty) || 0);
      if (!product || !qty) { unlinked++; continue; }
      const label = `${market} ${String(row.code || row.order_id)}`;
      const consumed = consumeProduct(state, products, product, qty, label, now + sold, key, changedLots);
      const fees = Math.max(0, Number(row.seller_delivery_cost) || 0) + Math.max(0, Number(row.marketplace_fee) || 0);
      state.sales.push({
        id: uid('market-sale', key, now), productId: String(product.id), qty,
        price: Math.max(0, Number(row.unit_price) || 0), cost: consumed.unitCost,
        fee: qty ? fees / qty : 0, feeSource: String(row.fee_source || ''),
        channel: market, date: Number(row.creation_date) || now, externalKey: key,
        stockShortage: consumed.shortage, serverReconciled: true,
        ...(consumed.fifoLots.length ? { fifoLots: consumed.fifoLots, purchaseRealizationTracked: true, purchaseRealizationOrderId: String(row.order_id) } : {})
      });
      for (const reservation of state.reservations) {
        const reservationKey = String(reservation?.externalKey || '');
        if (reservation?.active === true && reservation?.source === market && (reservationKey === key || (market === 'Kaspi' && `Kaspi:${reservationKey}` === key))) {
          reservation.active = false;
          reservation.stage = 'sold';
          reservation.closedAt = now;
          reservation.updatedAt = now;
        }
      }
      existing.add(key);
      sold += qty;
    }
    if (!sold && !restored) return { changed: false, market, sold: 0, restored: 0, unlinked, revision: Number(stored.rows[0].revision || 0) };
    const backupPayload = await legacyCompatibleWarehousePayload(client, stored.rows[0].payload);
    const backup = await client.query(`INSERT INTO warehouse_backups(label,payload,revision,created_at)
      VALUES($1,$2,$3,$4) RETURNING id`, [`before-${market.toLowerCase()}-sale-reconcile`, backupPayload, stored.rows[0].revision, now]);
    await pruneWarehouseBackups(client);
    await persistWarehouseMovements(client, state.movements, now);
    await replaceWarehouseSales(client, state.sales, now);
    await replaceWarehouseReservations(client, state.reservations, now);
    await persistWarehouseProducts(client, state.products, now);
    if (changedLots.size) await persistWarehousePurchases(client, state.purchases.filter(row => changedLots.has(String(row.id))), now);
    const raw = JSON.stringify(warehousePayloadForStorage(state)), revision = Number(stored.rows[0].revision || 0) + 1;
    await client.query('UPDATE warehouse_state SET payload=$1,revision=$2,updated_at=$3 WHERE id=1', [raw, revision, now]);
    const sha = crypto.createHash('sha256').update(raw).digest('hex').toUpperCase();
    await client.query('INSERT INTO warehouse_audit(revision,updated_at,payload_sha256,source) VALUES($1,$2,$3,$4)',
      [revision, now, sha, `${market.toLowerCase()}-sale-reconcile`]);
    return { changed: true, market, sold, restored, unlinked, revision, backupId: String(backup.rows[0].id) };
  });
}
