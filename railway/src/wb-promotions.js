import express from 'express';
import { createHash } from 'node:crypto';
import { config } from './config.js';
import { pool } from './db.js';
import { credentialFor } from './connections.js';
import { asyncRoute, requireTrustedOrigin, requireWritesEnabled } from './http.js';
import { setWbDiscountBlock, protectionFor, promoStopRows, promoStopCrossed, wbPromoStopObservedPrice } from './wb-price-protection.js';

const WB_PROMO_API = 'https://dp-calendar-api.wildberries.ru';
const WB_PROMO_SLOT_MS = 60 * 60 * 1000 + 5_000;
const WB_PROMO_MIN_INTERVAL_MS = WB_PROMO_SLOT_MS;
const WB_PROMO_LOOP_MS = 60 * 1000;
const WB_PROMO_FIRST_DELAY_MS = 15_000;
const WB_PROMO_RESCAN_MS = WB_PROMO_SLOT_MS;
const WB_PROMO_PRICE_WAIT_MS = 60 * 1000;
const WB_PROMO_LOOKAHEAD_MS = 14 * 24 * 60 * 60 * 1000;
const WB_PROMO_MAX_CAMPAIGNS = 10;
const WB_PROMO_FALLBACK_COOLDOWN_MS = WB_PROMO_SLOT_MS;

let promoLane = Promise.resolve();
let promoNextAllowedAt = 0;
const promoCooldowns = new Map();
let promoTimer = null;
let promoRunning = false;

export const wbPromotionsRouter = express.Router();
wbPromotionsRouter.use(requireTrustedOrigin);

function cleanText(value) {
  return String(value ?? '').trim();
}

function jsonValue(value, fallback = {}) {
  if (value && typeof value === 'object') return value;
  try { return JSON.parse(String(value || '')); } catch { return fallback; }
}

function number(value) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function clampDiscount(value) {
  const parsed = Math.round(number(value));
  return Math.max(0, Math.min(99, parsed));
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, Math.max(0, Number(ms) || 0)));
}

function tokenFingerprint(token) {
  return createHash('sha256').update(String(token || '')).digest('hex').slice(0, 16);
}

function retryAtFromValue(raw, now = Date.now()) {
  const value = cleanText(raw);
  if (!value) return 0;
  const numeric = Number(value);
  if (Number.isFinite(numeric) && numeric > 0) {
    if (numeric > 1e12) return Math.floor(numeric);
    if (numeric > 1e9) return Math.floor(numeric * 1000);
    return now + Math.ceil(numeric * 1000);
  }
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) && parsed > now ? parsed : 0;
}

function retryAtFromHeaders(headers, now = Date.now()) {
  return Math.max(
    retryAtFromValue(headers?.get?.('x-ratelimit-retry'), now),
    retryAtFromValue(headers?.get?.('retry-after'), now)
  );
}

function withPromoLane(scope, task) {
  const run = promoLane.then(async () => {
    const now = Date.now();
    const cooldown = Number(promoCooldowns.get(scope) || 0);
    if (cooldown > now) {
      const error = new Error('WB временно ограничил календарь акций');
      error.status = 429;
      error.retryAt = cooldown;
      throw error;
    }
    const wait = Math.max(0, promoNextAllowedAt - now);
    if (wait) await sleep(wait);
    promoNextAllowedAt = Date.now() + WB_PROMO_MIN_INTERVAL_MS;
    return task();
  });
  promoLane = run.catch(() => {});
  return run;
}

async function wbToken(market) {
  const fallback = market === 'WB2' ? config.wbToken2 : market === 'WB' ? config.wbToken : '';
  return credentialFor(market, fallback);
}

async function requestPromo(token, path, options = {}, meta = {}) {
  const scope = tokenFingerprint(token);
  return withPromoLane(scope, async () => {
    const started = Date.now();
    let response;
    try {
      response = await fetch(WB_PROMO_API + path, {
        ...options,
        headers: { Accept: 'application/json', Authorization: token, ...(options.headers || {}) },
        signal: AbortSignal.timeout(30_000)
      });
    } catch (cause) {
      const error = new Error('WB акции: сеть временно недоступна');
      error.status = 502;
      error.cause = cause;
      throw error;
    }
    const raw = await response.text();
    let data = null;
    if (raw) {
      try { data = JSON.parse(raw); }
      catch {
        const error = new Error('WB акции: некорректный ответ API');
        error.status = 502;
        throw error;
      }
    }
    const retryAt = response.status === 429
      ? (retryAtFromHeaders(response.headers) || Date.now() + WB_PROMO_FALLBACK_COOLDOWN_MS)
      : 0;
    if (retryAt) promoCooldowns.set(scope, Math.max(Number(promoCooldowns.get(scope) || 0), retryAt));
    console.info('WB promo request', JSON.stringify({
      market: meta.market || '', endpoint: path.split('?')[0],
      method: cleanText(options.method || 'GET').toUpperCase(),
      status: response.status, durationMs: Date.now() - started, retryAt
    }));
    if (!response.ok || data?.error === true) {
      const detail = cleanText(data?.errorText || data?.message || data?.detail);
      const error = new Error('WB акции: HTTP ' + response.status + (detail ? ' · ' + detail : ''));
      error.status = response.status === 429 ? 429
        : response.status === 401 || response.status === 403 ? 403
        : response.status >= 400 && response.status < 500 ? 400 : 502;
      error.retryAt = retryAt;
      throw error;
    }
    if (!data || typeof data !== 'object') {
      const error = new Error('WB акции: пустой ответ API');
      error.status = 502;
      throw error;
    }
    return data;
  });
}

function isoSeconds(value) {
  return new Date(value).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

async function promoPreferences(market, client = pool, onlyEnabled = false) {
  const result = await client.query(`SELECT market,nm_id AS "nmId",enabled,base_discount AS "baseDiscount",
    promotion_id AS "promotionId",promotion_name AS "promotionName",plan_price AS "planPrice",
    plan_discount AS "planDiscount",status,last_error AS "lastError",updated_at AS "updatedAt"
    FROM wb_promo_preferences WHERE market=$1 ${onlyEnabled ? 'AND enabled=true' : ''} ORDER BY nm_id`, [market]);
  return result.rows.map(row => ({
    ...row,
    nmId: String(row.nmId || ''),
    enabled: Boolean(row.enabled),
    baseDiscount: row.baseDiscount === null || row.baseDiscount === undefined ? null : Number(row.baseDiscount),
    promotionId: Number(row.promotionId || 0),
    planPrice: row.planPrice === null || row.planPrice === undefined ? null : Number(row.planPrice),
    planDiscount: row.planDiscount === null || row.planDiscount === undefined ? null : Number(row.planDiscount),
    updatedAt: Number(row.updatedAt || 0)
  }));
}

async function promoMarketState(market, client = pool) {
  const result = await client.query(`SELECT next_sync_at AS "nextSyncAt",last_sync_at AS "lastSyncAt",
    last_error AS "lastError",updated_at AS "updatedAt",phase,payload
    FROM wb_promo_sync_state WHERE market=$1`, [market]);
  const row = result.rows[0];
  return row ? {
    nextSyncAt: Number(row.nextSyncAt || 0),
    lastSyncAt: Number(row.lastSyncAt || 0),
    lastError: cleanText(row.lastError),
    updatedAt: Number(row.updatedAt || 0),
    phase: ['list','eligible','verify','upload'].includes(cleanText(row.phase)) ? cleanText(row.phase) : 'list',
    payload: jsonValue(row.payload, {})
  } : { nextSyncAt: 0, lastSyncAt: 0, lastError: '', updatedAt: 0, phase: 'list', payload: {} };
}

async function markPromoMarketState(market, values, client = pool) {
  const current = await promoMarketState(market, client);
  const now = Date.now();
  const nextSyncAt = values.nextSyncAt ?? current.nextSyncAt;
  const lastSyncAt = values.lastSyncAt ?? current.lastSyncAt;
  const lastError = values.lastError ?? current.lastError;
  const phase = ['list','eligible','verify','upload'].includes(cleanText(values.phase)) ? cleanText(values.phase) : current.phase;
  const payload = values.payload === undefined ? current.payload : jsonValue(values.payload, {});
  await client.query(`INSERT INTO wb_promo_sync_state
    (market,next_sync_at,last_sync_at,last_error,updated_at,phase,payload)
    VALUES($1,$2,$3,$4,$5,$6,$7::jsonb)
    ON CONFLICT(market) DO UPDATE SET next_sync_at=excluded.next_sync_at,last_sync_at=excluded.last_sync_at,
      last_error=excluded.last_error,updated_at=excluded.updated_at,phase=excluded.phase,payload=excluded.payload`,
    [market, nextSyncAt, lastSyncAt, cleanText(lastError), now, phase, JSON.stringify(payload || {})]);
}

async function wakePromoSync(market, now = Date.now()) {
  await pool.query(`INSERT INTO wb_promo_sync_state
    (market,next_sync_at,last_sync_at,last_error,updated_at,phase,payload)
    VALUES($1,0,0,'',$2,'list','{}'::jsonb)
    ON CONFLICT(market) DO UPDATE SET
      next_sync_at=CASE WHEN wb_promo_sync_state.next_sync_at>$2 THEN wb_promo_sync_state.next_sync_at ELSE 0 END,
      updated_at=excluded.updated_at`, [market, now]);
}

// Called inside the bulk price transaction; discovery does not invent a discount.
export async function requestWbPromotionDiscovery(market,nmId,row,client=pool,now=Date.now(),protectionOverride=false){
  await setWbDiscountBlock(market,Number(nmId),false,client,now);
  await client.query(`INSERT INTO wb_promo_preferences
    (market,nm_id,enabled,base_discount,promotion_id,promotion_name,plan_price,plan_discount,status,last_error,updated_at,protection_override)
    VALUES($1,$2,true,$3,0,'',NULL,NULL,'idle','',$4,$5)
    ON CONFLICT(market,nm_id) DO UPDATE SET enabled=true,protection_override=excluded.protection_override,
      base_discount=CASE WHEN NOT wb_promo_preferences.enabled THEN excluded.base_discount ELSE wb_promo_preferences.base_discount END,
      promotion_id=0,promotion_name='',plan_price=NULL,plan_discount=NULL,status='idle',last_error='',updated_at=excluded.updated_at`,
    [market,nmId,clampDiscount(row.discount),now,Boolean(protectionOverride)]);
  // Respect the persisted calendar cooldown and current phase, including 429 retry headers.
  await client.query(`INSERT INTO wb_promo_sync_state
    (market,next_sync_at,last_sync_at,last_error,updated_at,phase,payload)
    VALUES($1,0,0,'',$2,'list','{}'::jsonb)
    ON CONFLICT(market) DO UPDATE SET
      next_sync_at=CASE WHEN wb_promo_sync_state.next_sync_at>$2 THEN wb_promo_sync_state.next_sync_at ELSE 0 END,
      updated_at=excluded.updated_at`,[market,now]);
}
async function priceSnapshotRows(market, client = pool) {
  const result = await client.query('SELECT payload FROM wb_price_snapshots WHERE market=$1', [market]);
  const raw = result.rows[0]?.payload;
  const payload = raw && typeof raw === 'object' ? raw : {};
  return Array.isArray(payload.rows) ? payload.rows : [];
}

async function currentQueueRow(market, nmId, client = pool) {
  const result = await client.query(`SELECT desired_discount AS "desiredDiscount",source,status
    FROM wb_price_update_queue WHERE market=$1 AND nm_id=$2`, [market, nmId]);
  return result.rows[0] || null;
}

async function queuePromoDiscount(market, nmId, discount, promotionId = 0, client = pool) {
  const protectedRow = await client.query(`SELECT 1 FROM wb_price_protection
    WHERE market=$1 AND nm_id=$2 AND (manual_price_lock=true OR auto_zero_lock=true)
      AND (auto_zero_lock=true OR NOT EXISTS (SELECT 1 FROM wb_promo_preferences p WHERE p.market=wb_price_protection.market AND p.nm_id=wb_price_protection.nm_id AND p.enabled=true AND p.protection_override=true)) LIMIT 1`, [market, nmId]);
  if (protectedRow.rowCount) return false;
  const now = Date.now();
  const normalized = clampDiscount(discount);
  const result = await client.query(`INSERT INTO wb_price_update_queue
    (market,nm_id,desired_price,desired_discount,status,queued_at,sent_at,upload_id,last_error,updated_at,source,promotion_id)
    VALUES($1,$2,NULL,$3,'pending',$4,0,0,'',$4,'promo',$5)
    ON CONFLICT(market,nm_id) DO UPDATE SET desired_price=NULL,desired_discount=excluded.desired_discount,
      status='pending',queued_at=excluded.queued_at,sent_at=0,upload_id=0,last_error='',
      updated_at=excluded.updated_at,source='promo',promotion_id=excluded.promotion_id
    WHERE wb_price_update_queue.source='promo' AND wb_price_update_queue.status NOT IN ('sent','checking')`,
    [market, nmId, normalized, now, Number(promotionId) || 0]);
  return Number(result.rowCount || 0) > 0;
}

function requiredDiscount(row, candidate) {
  const basePrice = number(row?.price);
  const planPrice = number(candidate?.planPrice);
  if (!(basePrice > 0) || !(planPrice > 0)) return null;
  const planDiscount = Number(candidate?.planDiscount);
  if (Number.isInteger(planDiscount) && planDiscount >= 0 && planDiscount <= 99) {
    const final = basePrice * (1 - planDiscount / 100);
    if (final <= planPrice + 0.01) return planDiscount;
  }
  return Math.max(0, Math.min(99, Math.ceil((1 - planPrice / basePrice) * 100)));
}

// WB accepts integer seller discounts: validate the price we would actually send,
// not just the displayed target. An active return pauses all new joins.
export function promoCandidateMeetsStop(stop,row,candidate){
  if(stop?.restoring)return false;
  if(!stop?.enabled)return true;
  const floor=Number(stop.minPrice),base=number(row?.price),plan=number(candidate?.planPrice);
  if(!(floor>0)||!(base>0)||plan<floor-0.000001)return false;
  const current=wbPromoStopObservedPrice(row);
  if(current===null)return false;
  if(current<=plan+0.01)return current>=floor-0.000001;
  const discount=requiredDiscount(row,candidate);
  return discount!==null&&base*(1-discount/100)>=floor-0.000001;
}

function regularPromotions(rawPromotions, now) {
  return (Array.isArray(rawPromotions) ? rawPromotions : [])
    .filter(item => cleanText(item?.type).toLowerCase() === 'regular')
    .filter(item => {
      const end = Date.parse(item?.endDateTime || '') || 0;
      return !end || end >= now;
    })
    .sort((a, b) => {
      const aStart = Date.parse(a?.startDateTime || '') || Number.MAX_SAFE_INTEGER;
      const bStart = Date.parse(b?.startDateTime || '') || Number.MAX_SAFE_INTEGER;
      const aEnd = Date.parse(a?.endDateTime || '') || Number.MAX_SAFE_INTEGER;
      const bEnd = Date.parse(b?.endDateTime || '') || Number.MAX_SAFE_INTEGER;
      const aActive = aStart <= now && aEnd >= now;
      const bActive = bStart <= now && bEnd >= now;
      if (aActive !== bActive) return aActive ? -1 : 1;
      return aStart - bStart || aEnd - bEnd;
    })
    .slice(0, WB_PROMO_MAX_CAMPAIGNS)
    .map(promotionPayload)
    .filter(item => item.promotionId > 0);
}

function promotionIsActive(promotion, now) {
  const start = Date.parse(promotion?.startDateTime || '') || 0;
  const end = Date.parse(promotion?.endDateTime || '') || 0;
  return (!start || start <= now) && (!end || end >= now);
}

function betterPromoCandidate(current, candidate, now) {
  if (!current) return candidate;
  const currentActive = promotionIsActive(current, now);
  const candidateActive = promotionIsActive(candidate, now);
  if (currentActive !== candidateActive) return candidateActive ? candidate : current;
  const currentPrice = number(current.planPrice);
  const candidatePrice = number(candidate.planPrice);
  if (candidatePrice !== currentPrice) return candidatePrice > currentPrice ? candidate : current;
  const currentStart = Date.parse(current.startDateTime || '') || Number.MAX_SAFE_INTEGER;
  const candidateStart = Date.parse(candidate.startDateTime || '') || Number.MAX_SAFE_INTEGER;
  return candidateStart < currentStart ? candidate : current;
}

function promotionPayload(promotion) {
  return {
    promotionId: Number(promotion?.id || promotion?.promotionId || 0),
    promotionName: cleanText(promotion?.name || promotion?.promotionName),
    startDateTime: cleanText(promotion?.startDateTime),
    endDateTime: cleanText(promotion?.endDateTime)
  };
}

function candidateFromRaw(raw, promotion) {
  return {
    nmId: String(raw?.id || ''),
    promotionId: Number(promotion?.promotionId || 0),
    promotionName: cleanText(promotion?.promotionName),
    startDateTime: cleanText(promotion?.startDateTime),
    endDateTime: cleanText(promotion?.endDateTime),
    planPrice: number(raw?.planPrice),
    planDiscount: Number.isFinite(Number(raw?.planDiscount)) ? Math.round(Number(raw.planDiscount)) : null
  };
}

async function updatePreference(market, nmId, values, client = pool) {
  const fields = [];
  const params = [market, nmId];
  for (const [column, value] of Object.entries(values)) {
    params.push(value);
    fields.push(column + '=$' + params.length);
  }
  if (!fields.length) return;
  await client.query('UPDATE wb_promo_preferences SET ' + fields.join(',') + ',updated_at=$' + (params.length + 1) + ' WHERE market=$1 AND nm_id=$2',
    [...params, Date.now()]);
}

async function promoListStep(market, token, prefs, byNm, now) {
  const startDateTime = isoSeconds(now - 24 * 60 * 60 * 1000);
  const endDateTime = isoSeconds(now + WB_PROMO_LOOKAHEAD_MS);
  const data = await requestPromo(token,
    '/api/v1/calendar/promotions?startDateTime=' + encodeURIComponent(startDateTime) +
    '&endDateTime=' + encodeURIComponent(endDateTime) + '&allPromo=true&limit=1000&offset=0',
    {}, { market });
  const rawPromotions = Array.isArray(data?.data?.promotions) ? data.data.promotions : [];
  const promotions = regularPromotions(rawPromotions, now);
  const autoCount = rawPromotions.filter(item => cleanText(item?.type).toLowerCase() === 'auto').length;

  if (!promotions.length) {
    for (const pref of prefs) {
      if (autoCount > 0) {
        await updatePreference(market, pref.nmId, {
          status: 'auto_only', promotion_id: 0, promotion_name: '',
          plan_price: null, plan_discount: null,
          last_error: 'WB API не поддерживает управление автоакциями'
        });
      }
    }
    await markPromoMarketState(market, {
      nextSyncAt: now + WB_PROMO_RESCAN_MS, lastSyncAt: now, lastError: '', phase: 'list',
      payload: { autoCount }
    });
    return { ok: true, market, action: 'list', promotions: 0, autoCount };
  }

  const currentPromotionIds = new Set(promotions.map(item => item.promotionId));
  for (const pref of prefs) {
    const keepParticipation = pref.status === 'participating' && currentPromotionIds.has(pref.promotionId);
    await updatePreference(market, pref.nmId, keepParticipation
      ? { status: 'participating', last_error: '' }
      : {
          status: 'checking', promotion_id: 0, promotion_name: '',
          plan_price: null, plan_discount: null, last_error: ''
        });
  }
  await markPromoMarketState(market, {
    nextSyncAt: now + WB_PROMO_SLOT_MS, lastSyncAt: now, lastError: '', phase: 'eligible',
    payload: { promotions, eligibleIndex: 0, candidates: [], autoCount }
  });
  return { ok: true, market, action: 'list', promotions: promotions.length, autoCount };
}

async function promoEligibleStep(market, token, prefs, byNm, state, now, stops) {
  const promotions = (Array.isArray(state.payload?.promotions) ? state.payload.promotions : [])
    .map(promotionPayload).filter(item => item.promotionId > 0);
  if (!promotions.length) {
    await markPromoMarketState(market, { nextSyncAt: 0, phase: 'list', payload: {}, lastError: '' });
    return { ok: true, market, skipped: true, reason: 'missing-promotions' };
  }

  const index = Math.max(0, Math.floor(number(state.payload?.eligibleIndex)));
  if (index >= promotions.length) {
    await markPromoMarketState(market, { nextSyncAt: 0, phase: 'list', payload: {}, lastError: '' });
    return { ok: true, market, skipped: true, reason: 'eligible-index-finished' };
  }

  const promotion = promotions[index];
  const data = await requestPromo(token,
    '/api/v1/calendar/promotions/nomenclatures?promotionID=' + promotion.promotionId +
    '&inAction=false&limit=1000&offset=0', {}, { market });

  const enabled = new Set(prefs.map(pref => pref.nmId));
  const best = new Map(
    (Array.isArray(state.payload?.candidates) ? state.payload.candidates : [])
      .filter(candidate => candidate?.nmId && enabled.has(String(candidate.nmId))
        && promoCandidateMeetsStop(stops.get(String(candidate.nmId)),byNm.get(String(candidate.nmId)),candidate))
      .map(candidate => [String(candidate.nmId), candidate])
  );
  for (const raw of (Array.isArray(data?.data?.nomenclatures) ? data.data.nomenclatures : [])) {
    const candidate = candidateFromRaw(raw, promotion);
    if (!candidate.nmId || !enabled.has(candidate.nmId) || !(candidate.planPrice > 0)
      || !promoCandidateMeetsStop(stops.get(candidate.nmId),byNm.get(candidate.nmId),candidate)) continue;
    best.set(candidate.nmId, betterPromoCandidate(best.get(candidate.nmId), candidate, now));
  }

  const candidates = [...best.values()];
  const nextIndex = index + 1;
  if (nextIndex < promotions.length) {
    await markPromoMarketState(market, {
      nextSyncAt: now + WB_PROMO_SLOT_MS, lastSyncAt: now, lastError: '', phase: 'eligible',
      payload: { ...state.payload, promotions, eligibleIndex: nextIndex, candidates }
    });
    return {
      ok: true, market, action: 'eligible-scan', promotion: promotion.promotionId,
      scanned: nextIndex, total: promotions.length, candidates: candidates.length
    };
  }

  const byCandidate = new Map(candidates.map(candidate => [candidate.nmId, candidate]));
  const currentPromotionIds = new Set(promotions.map(item => item.promotionId));
  for (const pref of prefs) {
    const row = byNm.get(pref.nmId);
    if (!row) continue;
    if (pref.status === 'participating' && currentPromotionIds.has(pref.promotionId)) continue;

    const candidate = byCandidate.get(pref.nmId);
    if (!candidate) {
      if (number(state.payload?.autoCount) > 0) {
        await updatePreference(market, pref.nmId, {
          status: 'auto_only', promotion_id: 0, promotion_name: '',
          plan_price: null, plan_discount: null,
          last_error: 'Для доступных автоакций WB API не отдаёт цену товара и не умеет добавлять товар'
        });
      }
      continue;
    }

    const currentFinal = wbPromoStopObservedPrice(row) ?? Number.POSITIVE_INFINITY;
    if (currentFinal <= candidate.planPrice + 0.01) {
      await updatePreference(market, pref.nmId, {
        status: 'ready', promotion_id: candidate.promotionId, promotion_name: candidate.promotionName,
        plan_price: candidate.planPrice, plan_discount: candidate.planDiscount, last_error: ''
      });
      continue;
    }

    const discount = requiredDiscount(row, candidate);
    if (discount === null) continue;
    const queued = await queuePromoDiscount(market, pref.nmId, discount, candidate.promotionId);
    await updatePreference(market, pref.nmId, {
      status: queued ? 'price_pending' : 'manual_pending',
      promotion_id: candidate.promotionId, promotion_name: candidate.promotionName,
      plan_price: candidate.planPrice, plan_discount: discount, last_error: ''
    });
  }

  const assignments = candidates.filter(candidate => byNm.has(candidate.nmId));
  if (!assignments.length) {
    await markPromoMarketState(market, {
      nextSyncAt: now + WB_PROMO_RESCAN_MS, lastSyncAt: now, lastError: '', phase: 'list',
      payload: { autoCount: number(state.payload?.autoCount) }
    });
    return { ok: true, market, action: 'eligible', candidates: 0, reason: 'no-regular-candidates' };
  }

  await markPromoMarketState(market, {
    nextSyncAt: now + WB_PROMO_SLOT_MS, lastSyncAt: now, lastError: '', phase: 'upload',
    payload: { promotions, assignments, uploadedNmIds: [], autoCount: number(state.payload?.autoCount) }
  });
  return { ok: true, market, action: 'eligible', candidates: assignments.length };
}

async function promoUploadStep(market, token, prefs, byNm, state, now, stops) {
  const assignments = (Array.isArray(state.payload?.assignments) ? state.payload.assignments : [])
    .filter(candidate => candidate?.nmId && number(candidate?.promotionId) > 0);
  if (!assignments.length) {
    await markPromoMarketState(market, {
      nextSyncAt: now + WB_PROMO_RESCAN_MS, lastSyncAt: now, lastError: '', phase: 'list', payload: {}
    });
    return { ok: true, market, skipped: true, reason: 'missing-assignments' };
  }

  const enabled = new Set(prefs.map(pref => pref.nmId));
  const uploaded = new Set((Array.isArray(state.payload?.uploadedNmIds) ? state.payload.uploadedNmIds : []).map(String));
  const activeAssignments = assignments.filter(candidate => {
    const id=String(candidate.nmId);
    return enabled.has(id)&&byNm.has(id)&&(uploaded.has(id)||promoCandidateMeetsStop(stops.get(id),byNm.get(id),candidate));
  });

  if (!activeAssignments.length) {
    await markPromoMarketState(market, {
      nextSyncAt: now + WB_PROMO_RESCAN_MS, lastSyncAt: now, lastError: '', phase: 'list', payload: {}
    });
    return { ok: true, market, skipped: true, reason: 'no-enabled-assignments' };
  }

  const readyByPromotion = new Map();
  let waitingForPrice = false;
  for (const candidate of activeAssignments) {
    const nmId = String(candidate.nmId);
    if (uploaded.has(nmId)) continue;
    const row = byNm.get(nmId);
    const queue = await currentQueueRow(market, nmId);
    if (queue) {
      waitingForPrice = true;
      continue;
    }

    const currentFinal = wbPromoStopObservedPrice(row) ?? Number.POSITIVE_INFINITY;
    if (currentFinal <= number(candidate.planPrice) + 0.01) {
      const promotionId = number(candidate.promotionId);
      if (!readyByPromotion.has(promotionId)) readyByPromotion.set(promotionId, []);
      readyByPromotion.get(promotionId).push(candidate);
      continue;
    }

    const discount = requiredDiscount(row, candidate);
    if (discount !== null) {
      const queued = await queuePromoDiscount(market, nmId, discount, candidate.promotionId);
      await updatePreference(market, nmId, {
        status: queued ? 'price_pending' : 'manual_pending',
        promotion_id: candidate.promotionId, promotion_name: candidate.promotionName,
        plan_price: candidate.planPrice, plan_discount: discount, last_error: ''
      });
      waitingForPrice = true;
    }
  }

  const firstReady = readyByPromotion.entries().next();
  if (!firstReady.done) {
    const [promotionId, readyCandidates] = firstReady.value;
    const readyIds = readyCandidates.map(candidate => Number(candidate.nmId)).filter(Number.isInteger);
    const data = await requestPromo(token, '/api/v1/calendar/promotions/upload', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ data: { promotionID: promotionId, uploadNow: true, nomenclatures: readyIds } })
    }, { market });
    const uploadId = number(data?.data?.uploadID);
    for (const candidate of readyCandidates) {
      uploaded.add(String(candidate.nmId));
      await updatePreference(market, String(candidate.nmId), { status: 'joining', last_error: '' });
    }
    const remainingAfterUpload = activeAssignments.filter(candidate => !uploaded.has(String(candidate.nmId)));
    if (!remainingAfterUpload.length) {
      const verifyPromotionIds = [...new Set(
        activeAssignments.filter(candidate => uploaded.has(String(candidate.nmId))).map(candidate => number(candidate.promotionId))
      )].filter(value => value > 0);
      await markPromoMarketState(market, {
        nextSyncAt: now + WB_PROMO_SLOT_MS, lastSyncAt: now, lastError: '', phase: 'verify',
        payload: { ...state.payload, assignments: activeAssignments, uploadedNmIds: [...uploaded], verifyPromotionIds, verifyIndex: 0 }
      });
    } else {
      await markPromoMarketState(market, {
        nextSyncAt: now + WB_PROMO_SLOT_MS, lastSyncAt: now, lastError: '', phase: 'upload',
        payload: { ...state.payload, assignments: activeAssignments, uploadedNmIds: [...uploaded] }
      });
    }
    console.info('WB promo join queued', JSON.stringify({
      market, promotionId, products: readyIds.length, uploadId
    }));
    return { ok: true, market, action: 'upload', promotion: promotionId, products: readyIds.length, uploadId };
  }

  const remaining = activeAssignments.filter(candidate => !uploaded.has(String(candidate.nmId)));
  if (!remaining.length) {
    const verifyPromotionIds = [...new Set(
      activeAssignments.filter(candidate => uploaded.has(String(candidate.nmId))).map(candidate => number(candidate.promotionId))
    )].filter(value => value > 0);
    await markPromoMarketState(market, {
      nextSyncAt: now + WB_PROMO_SLOT_MS, lastSyncAt: now, lastError: '', phase: 'verify',
      payload: { ...state.payload, assignments: activeAssignments, uploadedNmIds: [...uploaded], verifyPromotionIds, verifyIndex: 0 }
    });
    return { ok: true, market, action: 'upload-complete', promotions: verifyPromotionIds.length };
  }

  await markPromoMarketState(market, {
    nextSyncAt: now + WB_PROMO_PRICE_WAIT_MS, lastSyncAt: state.lastSyncAt, lastError: '', phase: 'upload',
    payload: { ...state.payload, assignments: activeAssignments, uploadedNmIds: [...uploaded] }
  });
  return { ok: true, market, skipped: true, reason: waitingForPrice ? 'waiting-price' : 'not-ready' };
}

async function promoVerifyStep(market, token, prefs, byNm, state, now, stops) {
  const assignments = (Array.isArray(state.payload?.assignments) ? state.payload.assignments : [])
    .filter(candidate => candidate?.nmId && number(candidate?.promotionId) > 0);
  const uploaded = new Set((Array.isArray(state.payload?.uploadedNmIds) ? state.payload.uploadedNmIds : []).map(String));
  const promotionIds = (Array.isArray(state.payload?.verifyPromotionIds) ? state.payload.verifyPromotionIds : [])
    .map(number).filter(value => value > 0);
  if (!promotionIds.length) {
    await markPromoMarketState(market, {
      nextSyncAt: now + WB_PROMO_RESCAN_MS, lastSyncAt: now, lastError: '', phase: 'list', payload: {}
    });
    return { ok: true, market, skipped: true, reason: 'nothing-to-verify' };
  }

  const index = Math.max(0, Math.floor(number(state.payload?.verifyIndex)));
  if (index >= promotionIds.length) {
    await markPromoMarketState(market, {
      nextSyncAt: now + WB_PROMO_RESCAN_MS, lastSyncAt: now, lastError: '', phase: 'list', payload: {}
    });
    return { ok: true, market, skipped: true, reason: 'verify-finished' };
  }

  const promotionId = promotionIds[index];
  const promotion = assignments.find(candidate => number(candidate.promotionId) === promotionId) || { promotionId };
  const data = await requestPromo(token,
    '/api/v1/calendar/promotions/nomenclatures?promotionID=' + promotionId +
    '&inAction=true&limit=1000&offset=0', {}, { market });
  const participants = (Array.isArray(data?.data?.nomenclatures) ? data.data.nomenclatures : [])
    .map(raw => candidateFromRaw(raw, promotion))
    .filter(candidate => candidate.nmId);
  const rejected = id => {
    const stop=stops.get(id);
    return stop?.restoring||(stop?.enabled&&promoStopCrossed(stop,byNm.get(id)));
  };
  const participantIds = new Set(participants.map(item => item.nmId));

  for (const participant of participants) {
    if(rejected(participant.nmId))continue;
    const row = byNm.get(participant.nmId);
    const baseDiscount = row ? clampDiscount(row.discount) : null;
    await pool.query(`INSERT INTO wb_promo_preferences
      (market,nm_id,enabled,base_discount,promotion_id,promotion_name,plan_price,plan_discount,status,last_error,updated_at)
      VALUES($1,$2,false,$3,$4,$5,$6,$7,'participating','',$8)
      ON CONFLICT(market,nm_id) DO UPDATE SET promotion_id=excluded.promotion_id,
        promotion_name=excluded.promotion_name,plan_price=excluded.plan_price,plan_discount=excluded.plan_discount,
        status='participating',last_error='',updated_at=excluded.updated_at`,
      [market, Number(participant.nmId), baseDiscount, promotionId, cleanText(promotion.promotionName),
        participant.planPrice || null, participant.planDiscount, now]);
  }

  for (const pref of prefs) {
    const expected = assignments.some(candidate =>
      String(candidate.nmId) === pref.nmId &&
      number(candidate.promotionId) === promotionId &&
      uploaded.has(pref.nmId)
    );
    if (!expected || rejected(pref.nmId)) continue;
    if (participantIds.has(pref.nmId)) {
      await updatePreference(market, pref.nmId, { status: 'participating', last_error: '' });
    } else {
      await updatePreference(market, pref.nmId, { status: 'joining', last_error: '' });
    }
  }

  const nextIndex = index + 1;
  if (nextIndex < promotionIds.length) {
    await markPromoMarketState(market, {
      nextSyncAt: now + WB_PROMO_SLOT_MS, lastSyncAt: now, lastError: '', phase: 'verify',
      payload: { ...state.payload, verifyIndex: nextIndex }
    });
  } else {
    await markPromoMarketState(market, {
      nextSyncAt: now + WB_PROMO_SLOT_MS, lastSyncAt: now, lastError: '', phase: 'list', payload: {}
    });
  }
  return {
    ok: true, market, action: 'verify', promotion: promotionId,
    participants: participantIds.size, checked: nextIndex, total: promotionIds.length
  };
}

async function syncWbPromotionsMarket(market) {
  const lockClient = await pool.connect();
  const lockName = 'millioner:wb-promos:' + market;
  let locked = false;
  try {
    const lock = await lockClient.query('SELECT pg_try_advisory_lock(hashtext($1)) AS locked', [lockName]);
    locked = Boolean(lock.rows[0]?.locked);
    if (!locked) return { ok: true, skipped: true, reason: 'already-running' };

    const now = Date.now();
    const state = await promoMarketState(market);
    if (state.nextSyncAt > now) return { ok: true, skipped: true, reason: 'slot-cooldown', nextSyncAt: state.nextSyncAt };

    const rawPrefs = await promoPreferences(market, pool, true);
    const blockedResult = await pool.query(`SELECT nm_id AS "nmId" FROM wb_price_protection
      WHERE market=$1 AND ((week_guard AND week_check->>'low'='true') OR promo_block=true OR auto_zero_lock=true OR (manual_price_lock=true
      AND NOT EXISTS (SELECT 1 FROM wb_promo_preferences p WHERE p.market=wb_price_protection.market AND p.nm_id=wb_price_protection.nm_id AND p.enabled=true AND p.protection_override=true)))`, [market]);
    const blocked = new Set(blockedResult.rows.map(row => String(row.nmId)));
    const prefs = rawPrefs.filter(pref => !blocked.has(String(pref.nmId)));
    if (!prefs.length) {
      await markPromoMarketState(market, {
        nextSyncAt: 0, lastSyncAt: state.lastSyncAt, lastError: '', phase: 'list', payload: {}
      });
      return { ok: true, skipped: true, reason: 'no-enabled-products' };
    }
    const token = await wbToken(market);
    if (!token) {
      await markPromoMarketState(market, {
        nextSyncAt: now + WB_PROMO_RESCAN_MS, lastSyncAt: now, lastError: 'Токен WB не настроен'
      });
      return { ok: false, reason: 'not-configured' };
    }

    try {
      const [rows,stopRows] = await Promise.all([priceSnapshotRows(market),promoStopRows(market)]);
      const stops=new Map(stopRows.map(stop=>[String(stop.nmId),stop]));
      const byNm = new Map(rows.map(row => [String(row?.remoteId || ''), row]));
      let result;
      if (state.phase === 'eligible') result = await promoEligibleStep(market, token, prefs, byNm, state, now, stops);
      else if (state.phase === 'upload') result = await promoUploadStep(market, token, prefs, byNm, state, now, stops);
      else if (state.phase === 'verify') result = await promoVerifyStep(market, token, prefs, byNm, state, now, stops);
      else result = await promoListStep(market, token, prefs, byNm, now);
      console.info('WB promo sync step', JSON.stringify({ market, phase: state.phase, result }));
      return result;
    } catch (error) {
      const retryAt = Math.max(now + WB_PROMO_FALLBACK_COOLDOWN_MS, Number(error?.retryAt || 0));
      await markPromoMarketState(market, {
        nextSyncAt: retryAt, lastSyncAt: now, lastError: cleanText(error?.message || error)
      }).catch(() => {});
      console.warn('WB promo sync failed', JSON.stringify({
        market, phase: state.phase, status: Number(error?.status || 0), retryAt, error: cleanText(error?.message || error)
      }));
      return { ok: false, market, error: cleanText(error?.message || error), retryAt };
    }
  } finally {
    if (locked) await lockClient.query('SELECT pg_advisory_unlock(hashtext($1))', [lockName]).catch(() => {});
    lockClient.release();
  }
}

export async function decorateWbPromotionRows(market, rows) {
  const [prefs, state] = await Promise.all([promoPreferences(market), promoMarketState(market)]);
  const byNm = new Map(prefs.map(pref => [pref.nmId, pref]));
  return {
    rows: rows.map(raw => {
      const row = { ...raw };
      const pref = byNm.get(String(row.remoteId || ''));
      row.promoEnabled = Boolean(pref?.enabled);
      row.promoStatus = cleanText(pref?.status);
      row.promoName = cleanText(pref?.promotionName);
      row.promoPlanPrice = pref?.planPrice ?? null;
      row.promoPlanDiscount = pref?.planDiscount ?? null;
      row.promoError = cleanText(pref?.lastError);
      return row;
    }),
    promoNextSyncAt: state.nextSyncAt,
    promoLastSyncAt: state.lastSyncAt,
    promoSyncError: state.lastError
  };
}

async function applyPromoPreferenceChange(market, rawIds, enabled, overrideProtection=false, overrideRemoteIds=[]) {
  const ids = [...new Set((Array.isArray(rawIds) ? rawIds : [rawIds])
    .map(Number).filter(value => Number.isInteger(value) && value > 0))].slice(0, 1000);
  if (!ids.length) {
    const error = new Error('Не выбраны товары WB');
    error.status = 400;
    throw error;
  }
  const client = await pool.connect();
  const now = Date.now();
  try {
    await client.query('BEGIN');
    const rows = await priceSnapshotRows(market, client);
    const byNm = new Map(rows.map(row => [Number(row?.remoteId), row]));
    const prefs = await promoPreferences(market, client);
    const prefByNm = new Map(prefs.map(pref => [Number(pref.nmId), pref]));
    const blockedResult = enabled ? await client.query(`SELECT nm_id AS "nmId" FROM wb_price_protection
      WHERE market=$1 AND (promo_block=true OR manual_price_lock=true OR auto_zero_lock=true)`, [market]) : { rows: [] };
    const blocked = new Set(blockedResult.rows.map(row => Number(row.nmId)));
    const protectedItems=[];
    for(const nmId of ids){if(!byNm.has(nmId)||!blocked.has(nmId))continue;const pref=await protectionFor(market,nmId,client);protectedItems.push({nmId:String(nmId),name:byNm.get(nmId).name||byNm.get(nmId).sku||String(nmId),reason:pref.manualPriceLock?'Защита включена вручную':pref.autoZeroLock?'Нет товара на моём складе':'Блок скидок 0%'});}
    if(protectedItems.length&&!(overrideProtection&&Array.isArray(overrideRemoteIds)&&protectedItems.every(row=>overrideRemoteIds.map(String).includes(row.nmId)))){const error=new Error('На части товаров включена защита');error.status=409;error.code='PRICE_PROTECTION_CONFIRMATION_REQUIRED';error.blocked=protectedItems;throw error;}
    const queueResult = await client.query(`SELECT nm_id AS "nmId",desired_discount AS "desiredDiscount",source,status
      FROM wb_price_update_queue WHERE market=$1`, [market]);
    const queueByNm = new Map(queueResult.rows.map(row => [Number(row.nmId), row]));
    const applied = [];

    for (const nmId of ids) {
      const row = byNm.get(nmId);
      if (!row) continue;
      if(enabled&&overrideProtection&&blocked.has(nmId))await setWbDiscountBlock(market,nmId,false,client,now);
      const existing = prefByNm.get(nmId);
      const queue = queueByNm.get(nmId);
      const effectiveDiscount = queue?.desiredDiscount !== null && queue?.desiredDiscount !== undefined
        ? clampDiscount(queue.desiredDiscount)
        : clampDiscount(row.discount);
      const baseDiscount = existing?.baseDiscount === null || existing?.baseDiscount === undefined
        ? effectiveDiscount
        : clampDiscount(existing.baseDiscount);
      const initialStatus = enabled ? 'idle' : 'off';

      await client.query(`INSERT INTO wb_promo_preferences
        (market,nm_id,enabled,base_discount,promotion_id,promotion_name,plan_price,plan_discount,status,last_error,updated_at,protection_override)
        VALUES($1,$2,$3,$4,0,'',NULL,NULL,$5,'',$6,$7)
        ON CONFLICT(market,nm_id) DO UPDATE SET enabled=excluded.enabled,protection_override=excluded.protection_override,
          base_discount=CASE WHEN excluded.enabled AND NOT wb_promo_preferences.enabled
            THEN excluded.base_discount ELSE wb_promo_preferences.base_discount END,
          status=CASE WHEN wb_promo_preferences.status='participating'
            THEN 'participating' ELSE excluded.status END,
          last_error='',updated_at=excluded.updated_at`,
        [market, nmId, enabled, enabled ? effectiveDiscount : baseDiscount, initialStatus, now,Boolean(enabled&&overrideProtection&&blocked.has(nmId))]);
      if(enabled&&overrideProtection&&blocked.has(nmId))await client.query(`INSERT INTO wb_control_history(market,nm_id,action,actor,payload,created_at) VALUES($1,$2,'protection-override','owner',$3::jsonb,$4)`,[market,nmId,JSON.stringify({scope:'promotion-automation'}),now]);

      if (!enabled && effectiveDiscount !== baseDiscount && !['manual','schedule'].includes(cleanText(queue?.source))) {
        await queuePromoDiscount(market, String(nmId), baseDiscount, 0, client);
      }
      applied.push(String(nmId));
    }

    if (!applied.length) {
      const error = new Error(enabled && blocked.size ? 'Для выбранных товаров включена защита цены или запрет акций' : 'Выбранные товары не найдены в последнем снимке цен WB');
      error.status = 409;
      throw error;
    }

    await client.query(`INSERT INTO wb_promo_sync_state
      (market,next_sync_at,last_sync_at,last_error,updated_at,phase,payload)
      VALUES($1,0,0,'',$2,'list','{}'::jsonb)
      ON CONFLICT(market) DO UPDATE SET
        next_sync_at=CASE WHEN wb_promo_sync_state.next_sync_at>$2
          THEN wb_promo_sync_state.next_sync_at ELSE 0 END,
        updated_at=excluded.updated_at`, [market, now]);

    await client.query('COMMIT');
    return { applied, enabled };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

function promoMarketFromRequest(req) {
  const market = cleanText(req.body?.market);
  if (market !== 'WB' && market !== 'WB2') {
    const error = new Error('Акции доступны только для WB');
    error.status = 400;
    throw error;
  }
  return market;
}

wbPromotionsRouter.post('/market-prices/promo', requireWritesEnabled, asyncRoute(async (req, res) => {
  if (req.body?.confirm !== true) return res.status(400).json({ ok: false, error: 'Нужно подтверждение изменения режима акций' });
  const market = promoMarketFromRequest(req);
  try {
  const result = await applyPromoPreferenceChange(market, [req.body?.remoteId], req.body?.enabled === true,req.body?.overrideProtection===true,req.body?.overrideRemoteIds);
  return res.json({ ok: true, market, remoteId: result.applied[0], enabled: result.enabled });
  }catch(error){if(error.code==='PRICE_PROTECTION_CONFIRMATION_REQUIRED')return res.status(409).json({ok:false,error:error.message,code:error.code,blocked:error.blocked});throw error;}
}));

wbPromotionsRouter.post('/market-prices/promo/bulk', requireWritesEnabled, asyncRoute(async (req, res) => {
  if (req.body?.confirm !== true) return res.status(400).json({ ok: false, error: 'Нужно подтверждение массового изменения акций' });
  const market = promoMarketFromRequest(req);
  try {
  const result = await applyPromoPreferenceChange(market, req.body?.remoteIds, req.body?.enabled === true,req.body?.overrideProtection===true,req.body?.overrideRemoteIds);
  return res.json({ ok: true, market, remoteIds: result.applied, count: result.applied.length, enabled: result.enabled });
  }catch(error){if(error.code==='PRICE_PROTECTION_CONFIRMATION_REQUIRED')return res.status(409).json({ok:false,error:error.message,code:error.code,blocked:error.blocked});throw error;}
}));

export function startWbPromotionLoop() {
  if (promoTimer) return;
  const run = async () => {
    if (promoRunning) return;
    promoRunning = true;
    try {
      for (const market of config.storeProfile==='WB3'?['WB']:['WB','WB2']) await syncWbPromotionsMarket(market);
    } catch (error) {
      console.error('WB promo loop failed', error);
    } finally {
      promoRunning = false;
    }
  };
  setTimeout(run, WB_PROMO_FIRST_DELAY_MS).unref();
  promoTimer = setInterval(run, WB_PROMO_LOOP_MS);
  promoTimer.unref();
}
