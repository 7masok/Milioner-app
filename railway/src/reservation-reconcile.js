import {kaspiContentOverride} from './kaspi-order-content.js';
import crypto from 'node:crypto';
import { transaction } from './db.js';
import { pruneWarehouseBackups } from './warehouse-backups.js';
import { hydrateWarehouseReservations, replaceWarehouseReservations } from './warehouse-reservations.js';
import { hydrateWarehouseProducts } from './warehouse-products.js';
import { warehousePayloadForStorage } from './warehouse-document.js';
import { wbOrderIsActive } from './wb-status.js';
import { config } from './config.js';
import { wb3OrderProduct } from './wb3-order-model.js';
import { createWbOrderProductResolver } from './wb-order-product.js';

function parsePayload(raw) {
  try { return JSON.parse(String(raw || '{}')); } catch { return {}; }
}

function orderKey(market, orderId, entryId) {
  return `${market}:${String(orderId)}:${String(entryId)}`;
}

function sameText(left, right) {
  return String(left ?? '') === String(right ?? '');
}

function stableReservation(market, row, productId) {
  return {
    id: `server-${market.toLowerCase()}-${String(row.order_id)}-${String(row.entry_id)}`,
    productId: String(productId),
    qty: Math.max(0, Number(row.qty) || 0),
    active: true,
    source: market,
    externalKey: orderKey(market, row.order_id, row.entry_id),
    stage: 'new',
    date: Number(row.creation_date) || Date.now(),
    updatedAt: Number(row.updated_at) || Date.now()
  };
}

function marketplaceSkus(product, field) {
  const primary = String(product?.[field] || '').trim();
  const rawAliases = product?.[`${field}Aliases`];
  const aliases = Array.isArray(rawAliases) ? rawAliases : String(rawAliases || '').split(/[;,\n]/);
  return [...new Set([primary, ...aliases].map(value => String(value || '').trim()).filter(Boolean))];
}

export function exactMarketplaceSkuIndex(products, field) {
  const owners = new Map();
  const ambiguous = new Set();
  for (const product of Array.isArray(products) ? products : []) {
    const productId = String(product?.id || '').trim();
    if (!productId) continue;
    for (const sku of marketplaceSkus(product, field)) {
      if (ambiguous.has(sku)) continue;
      const previous = owners.get(sku);
      if (previous && previous !== productId) {
        owners.delete(sku);
        ambiguous.add(sku);
      } else if (!previous) {
        owners.set(sku, productId);
      }
    }
  }
  return { owners, ambiguous };
}

async function persistResolvedLinks(client, market, links, now) {
  if (!links.size) return 0;
  const rows = [...links].map(([sku, productId]) => ({ sku, productId }));
  await client.query(`
    INSERT INTO product_links(product_id,market,sku,created_at,updated_at)
    SELECT item->>'productId',$1,item->>'sku',$2,$2
    FROM jsonb_array_elements($3::jsonb) AS item
    ON CONFLICT(market,sku) DO UPDATE SET
      product_id=excluded.product_id,
      updated_at=excluded.updated_at
  `, [market, now, JSON.stringify(rows)]);
  return rows.length;
}

// A confirmed WB sync is authoritative for active WB reservations. The active
// reservation set for this market is rebuilt from the full confirmed order
// table, so an old sync cannot leave phantom reservations behind. Inventory,
// purchases and sales are deliberately untouched here.
export async function reconcileWbReservations(market, _syncedSince) {
  if (!/^WB(?:[2-9]\d*|1\d+)?$/.test(market)) throw new Error('Unsupported WB market');

  return transaction(async client => {
    await client.query('SELECT pg_advisory_xact_lock($1)', [730021]);
    const stored = await client.query('SELECT payload,revision FROM warehouse_state WHERE id=1 FOR UPDATE');
    if (!stored.rowCount) return { changed: false, market, reason: 'warehouse-not-initialized' };

    // Do not limit by sync timestamp. We need the complete current WB order
    // state to know which reservations are still active.
    const wb3=config.storeProfile==='WB3'&&market==='WB';
    const orderRows = await client.query(`SELECT o.order_id,o.entry_id,o.status,o.state,o.creation_date,o.updated_at,o.qty,l.product_id${(market==='WB'||market==='WB2')?',o.sku,o.raw_json':''}
      FROM marketplace_order_lines o
      LEFT JOIN product_links l ON l.market=o.market AND l.sku=o.sku
      WHERE o.market=$1
      ORDER BY o.creation_date,o.order_id,o.entry_id`, [market]);

    const state = parsePayload(stored.rows[0].payload);
    await hydrateWarehouseProducts(client,state);
    const resolveWb=wb3?null:createWbOrderProductResolver(state.products,market);
    await hydrateWarehouseReservations(client, state);
    const current = Array.isArray(state.reservations) ? state.reservations : [];
    const expected = new Map();
    let unlinked = 0;

    for (const row of orderRows.rows) {
      if(wb3)row.product_id=wb3OrderProduct(row,state.products||[])?.id||null;
      else if(row.raw_json)row.product_id=resolveWb(row)?.productId||null;
      if (!wbOrderIsActive(row.status, row.state)) continue;
      const qty = Math.max(0, Number(row.qty) || 0);
      if (!row.product_id || qty === 0) {
        unlinked++;
        continue;
      }
      const reservation = stableReservation(market, row, row.product_id);
      expected.set(reservation.externalKey, reservation);
    }

    const next = [];
    let created = 0;
    let closed = 0;
    const seenCurrent = new Set();
    const now = Date.now();

    // Preserve history from other markets and inactive historical reservations.
    // For the market being reconciled, keep only the exact active set derived
    // from current WB orders; stale active rows are explicitly closed.
    for (const previous of current) {
      if (!sameText(previous?.source, market)) {
        next.push(previous);
        continue;
      }
      const key = String(previous?.externalKey || '');
      const replacement = expected.get(key);
      if (replacement) {
        const normalized = {
          ...previous,
          productId: replacement.productId,
          qty: replacement.qty,
          active: true,
          source: market,
          externalKey: replacement.externalKey,
          stage: 'new',
          date: Number(previous.date) || replacement.date,
          updatedAt: previous.productId === replacement.productId && Number(previous.qty) === replacement.qty &&
            previous.active === true && sameText(previous.stage, 'new')
            ? Number(previous.updatedAt) || replacement.updatedAt
            : now
        };
        next.push(normalized);
        seenCurrent.add(key);
      } else if (previous?.active === true) {
        next.push({ ...previous, active: false, stage: 'reconciled', closedAt: now, closeReason: 'not-active-in-full-wb-sync', updatedAt: now });
        closed++;
      } else {
        next.push(previous);
      }
    }

    for (const [key, replacement] of expected) {
      if (seenCurrent.has(key)) continue;
      next.push(replacement);
      created++;
    }

    const before = JSON.stringify(current);
    const after = JSON.stringify(next);
    state.settings = state.settings && typeof state.settings === 'object' ? state.settings : {};
    const needsSafetyBackup = !state.settings.wbReservationCompleteRestoreV1;
    if (before === after && !needsSafetyBackup) {
      return { changed: false, market, activeOrders: expected.size, unlinked, created: 0, closed: 0, revision: Number(stored.rows[0].revision || 0) };
    }

    if (needsSafetyBackup) {
      const backup = await client.query(`INSERT INTO warehouse_backups(label,payload,revision,created_at)
        VALUES($1,$2,$3,$4) RETURNING id`, ['before-wb-reservation-complete-restore-v1', stored.rows[0].payload, stored.rows[0].revision, now]);
      await pruneWarehouseBackups(client);
      state.settings.wbReservationCompleteRestoreV1 = { at: now, market, backupId: String(backup.rows[0].id), revision: Number(stored.rows[0].revision || 0) };
    }
    state.reservations = next;
    await replaceWarehouseReservations(client, next, now);
    const raw = JSON.stringify(warehousePayloadForStorage(state));
    const revision = Number(stored.rows[0].revision || 0) + 1;
    await client.query('UPDATE warehouse_state SET payload=$1,revision=$2,updated_at=$3 WHERE id=1', [raw, revision, now]);
    const sha = crypto.createHash('sha256').update(raw).digest('hex').toUpperCase();
    await client.query('INSERT INTO warehouse_audit(revision,updated_at,payload_sha256,source) VALUES($1,$2,$3,$4)',
      [revision, now, sha, `${market.toLowerCase()}-reservation-reconcile-full`]);
    return { changed: true, market, activeOrders: expected.size, unlinked, created, closed, revision, safetyBackup: needsSafetyBackup };
  });
}

// Kaspi reservations are rebuilt from a complete, freshly fetched set of
// orders that have not yet been transmitted to delivery. This prevents old
// browser-created reservations from accumulating forever when an order leaves
// the packing queue or disappears from the short marketplace cache.
export async function reconcileKaspiReservations(activeEntries) {
  const activeKeys = new Set((activeEntries || []).map(row => orderKey('Kaspi', row.orderId, row.entryId)));

  return transaction(async client => {
    await client.query('SELECT pg_advisory_xact_lock($1)', [730021]);
    const stored = await client.query('SELECT payload,revision FROM warehouse_state WHERE id=1 FOR UPDATE');
    if (!stored.rowCount) return { changed: false, market: 'Kaspi', reason: 'warehouse-not-initialized' };

    const orderRows = await client.query(`SELECT o.order_id,o.entry_id,o.status,o.state,o.creation_date,o.updated_at,o.qty,o.sku,l.product_id
      FROM marketplace_order_lines o
      LEFT JOIN product_links l ON l.market=o.market AND l.sku=o.sku
      WHERE o.market='Kaspi'
      ORDER BY o.creation_date,o.order_id,o.entry_id`);

    const state = parsePayload(stored.rows[0].payload);
    await hydrateWarehouseProducts(client, state);
    await hydrateWarehouseReservations(client, state);
    const current = Array.isArray(state.reservations) ? state.reservations : [];
    const expected = new Map();
    const exactKaspi = exactMarketplaceSkuIndex(state.products, 'kaspi');
    const repairedLinks = new Map();
    let unlinked = 0;
    let ambiguous = 0;

    for (const row of orderRows.rows) {
      const key = orderKey('Kaspi', row.order_id, row.entry_id);
      if (!activeKeys.has(key)) continue;
      const qty = Math.max(0, Number(row.qty) || 0);
      const sku = String(row.sku || '').trim();
      const canonicalProductId = sku ? exactKaspi.owners.get(sku) : '';
      if (sku && exactKaspi.ambiguous.has(sku)) ambiguous++;
      const override=kaspiContentOverride(state,row.order_id,row.entry_id);
      const productId = override?.productId || canonicalProductId || '';
      if(override)row.qty=override.qty;
      if (!productId || qty === 0) {
        unlinked++;
        continue;
      }
      if (!override && String(row.product_id || '') !== String(productId)) repairedLinks.set(sku, String(productId));
      const reservation = stableReservation('Kaspi', row, productId);
      expected.set(key, reservation);
    }
    const repaired = await persistResolvedLinks(client, 'Kaspi', repairedLinks, Date.now());

    const next = [];
    const seenCurrent = new Set();
    let created = 0;
    let closed = 0;
    const now = Date.now();

    for (const previous of current) {
      if (!sameText(previous?.source, 'Kaspi')) {
        next.push(previous);
        continue;
      }
      const rawKey = String(previous?.externalKey || '');
      const key = rawKey.startsWith('Kaspi:') ? rawKey : `Kaspi:${rawKey}`;
      const replacement = expected.get(key);
      if (replacement) {
        const normalized = {
          ...previous,
          productId: replacement.productId,
          qty: replacement.qty,
          active: true,
          source: 'Kaspi',
          externalKey: replacement.externalKey,
          stage: 'new',
          date: Number(previous.date) || replacement.date,
          updatedAt: previous.productId === replacement.productId && Number(previous.qty) === replacement.qty &&
            previous.active === true && sameText(previous.stage, 'new') && rawKey === replacement.externalKey
            ? Number(previous.updatedAt) || replacement.updatedAt
            : now
        };
        next.push(normalized);
        seenCurrent.add(key);
      } else if (previous?.active === true) {
        next.push({ ...previous, active: false, stage: 'reconciled', closedAt: now, closeReason: 'not-active-in-full-kaspi-sync', updatedAt: now });
        closed++;
      } else {
        next.push(previous);
      }
    }

    for (const [key, replacement] of expected) {
      if (seenCurrent.has(key)) continue;
      next.push(replacement);
      created++;
    }

    const before = JSON.stringify(current);
    const after = JSON.stringify(next);
    state.settings = state.settings && typeof state.settings === 'object' ? state.settings : {};
    const needsSafetyBackup = !state.settings.kaspiReservationAuthoritativeV1;
    if (before === after && !needsSafetyBackup) {
      return { changed: false, market: 'Kaspi', activeLines: activeKeys.size, reservedLines: expected.size, unlinked, ambiguous, repairedLinks: repaired, created: 0, closed: 0, revision: Number(stored.rows[0].revision || 0) };
    }

    if (needsSafetyBackup) {
      const backup = await client.query(`INSERT INTO warehouse_backups(label,payload,revision,created_at)
        VALUES($1,$2,$3,$4) RETURNING id`, ['before-kaspi-authoritative-reserve-v1', stored.rows[0].payload, stored.rows[0].revision, now]);
      state.settings.kaspiReservationAuthoritativeV1 = { at: now, backupId: String(backup.rows[0].id), revision: Number(stored.rows[0].revision || 0) };
    }
    state.reservations = next;
    await replaceWarehouseReservations(client, next, now);
    const raw = JSON.stringify(warehousePayloadForStorage(state));
    const revision = Number(stored.rows[0].revision || 0) + 1;
    await client.query('UPDATE warehouse_state SET payload=$1,revision=$2,updated_at=$3 WHERE id=1', [raw, revision, now]);
    const sha = crypto.createHash('sha256').update(raw).digest('hex').toUpperCase();
    await client.query('INSERT INTO warehouse_audit(revision,updated_at,payload_sha256,source) VALUES($1,$2,$3,$4)',
      [revision, now, sha, 'kaspi-reservation-reconcile-full']);
    return { changed: true, market: 'Kaspi', activeLines: activeKeys.size, reservedLines: expected.size, unlinked, ambiguous, repairedLinks: repaired, created, closed, revision, safetyBackup: needsSafetyBackup };
  });
}

