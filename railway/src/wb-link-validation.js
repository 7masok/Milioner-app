// A seller article may change without changing the WB card or size.
// Only a verified, unique stable card/characteristic may follow a rename.
function aliasesOf(product, field) {
  const raw=product[field+'Aliases'];
  return Array.isArray(raw)?raw:String(raw||'').split(/[;,\n]/).map(x=>x.trim()).filter(Boolean);
}
export function linkFingerprint(product, field) {
  return JSON.stringify([product[field] || '', product[field + 'Aliases'] || [],
    product[field + 'Identity'] || null,
    product.wbVariant?.market === (field === 'wb2' ? 'WB2' : 'WB') ? product.wbVariant : null]);
}

export function validateWbLink(product, field, cards) {
  const sku = String(product[field] || '').trim();
  if (!sku) return null;
  const market = field === 'wb2' ? 'WB2' : 'WB';
  const identity = product[field + 'Identity'];
  const variant = product.wbVariant?.market === market ? product.wbVariant : null;
  const expected = String(identity?.vendorCode || variant?.vendorCode || '').trim();
  const chrtId = Number(identity?.chrtId || variant?.chrtId || 0);
  const characteristicMatches = chrtId ? cards.filter(c => c.sizes.some(s => Number(s.chrtId) === chrtId)) : [];
  const byId = characteristicMatches.length === 1 ? characteristicMatches[0] : null;
  const exact = cards.filter(c => c.vendorCode === sku);
  const barcode = cards.filter(c => c.sizes.some(s => (s.barcodes || []).includes(sku)));
  const card = byId || (exact.length === 1 ? exact[0] : barcode.length === 1 ? barcode[0] : null);
  const stable = identity?.nmId ? identity : variant?.nmId ? variant : null;
  const stableMatch = stable && chrtId && characteristicMatches.length === 1 && card === byId &&
    String(stable.nmId) === String(card.nmId) &&
    (!variant?.nmId || String(variant.nmId) === String(card.nmId)) &&
    (!variant?.chrtId || Number(variant.chrtId) === chrtId);
  const stableSize = stableMatch && card.sizes.find(s => Number(s.chrtId) === chrtId);
  const currentBarcodes = stableSize ? (stableSize.barcodes || []).map(String) : [];
  if (stableSize && expected && card.vendorCode !== expected &&
      (!variant?.barcode || currentBarcodes.includes(String(variant.barcode))) &&
      (sku === expected || currentBarcodes.includes(sku)) &&
      cards.filter(c => c.vendorCode === card.vendorCode).length === 1) {
    // Barcode-linked sizes keep their own barcode, not a shared seller SKU.
    const nextSku = sku === expected ? card.vendorCode : sku;
    return { valid: true, identity: { vendorCode: card.vendorCode, nmId: card.nmId, chrtId },
      rename: { oldSku: sku, nextSku, oldVendorCode: expected } };
  }
  if (!card || (expected && card.vendorCode !== expected)
      || (!expected && !barcode.includes(card) && card.vendorCode !== sku)
      || (stable && !stableMatch)) {
    return { valid: false, oldSku: sku, currentSku: card?.vendorCode || '',
      reason: card ? 'seller-article-changed' : 'seller-article-not-found',
      ...(stableMatch && identity?.nmId ? { previousIdentity: { ...identity } } : {}) };
  }
  const size = card.sizes.find(s => Number(s.chrtId) === chrtId)
    || card.sizes.find(s => (s.barcodes || []).includes(sku))
    || (card.sizes.length === 1 ? card.sizes[0] : null);
  if (!size) return { valid: false, oldSku: sku, currentSku: card.vendorCode, reason: 'variant-needs-confirmation' };
  return { valid: true, identity: { vendorCode: card.vendorCode, nmId: card.nmId, chrtId: Number(size.chrtId) } };
}

export function applyLinkObservation(product, field, observation, now) {
  if (observation.valid) {
    if (observation.rename) {
      const { oldSku, nextSku, oldVendorCode } = observation.rename;
      const oldMarker = product[field + 'LinkRename'];
      product[field] = nextSku;
      // An obsolete seller article can be re-used for a different card.
      // Historical finance is matched through nmId, never that old alias.
      product[field + 'Aliases'] = aliasesOf(product, field)
        .filter(value => String(value).trim() !== oldVendorCode && String(value).trim() !== nextSku);
      product[field + 'LinkRename'] = { at: now, currentSku: nextSku,
        oldSkus: [...new Set([...(oldMarker?.oldSkus || []), oldSku].filter(value => value !== nextSku))],
        oldArticles: [...new Set([...(oldMarker?.oldArticles || []), oldVendorCode].filter(value => value !== observation.identity.vendorCode))] };
      if (product.wbVariant?.market === (field === 'wb2' ? 'WB2' : 'WB'))
        product.wbVariant = { ...product.wbVariant, vendorCode: observation.identity.vendorCode };
      product._syncUpdatedAt = now;
    }
    if (!observation.rename && JSON.stringify(product[field + 'Identity']) === JSON.stringify(observation.identity) && !product[field + 'RelinkRequired']) return false;
    product[field + 'Identity'] = observation.identity;
    delete product[field + 'RelinkRequired'];
    return true;
  }
  product[field + 'RelinkRequired'] = { ...observation, at: now,
    oldAliases: product[field + 'Aliases'] || [], previousVariant: product.wbVariant || null };
  product[field] = '';
  product[field + 'Aliases'] = [];
  delete product[field + 'Identity'];
  delete product[field + 'LinkRename'];
  if (product.wbVariant?.market === (field === 'wb2' ? 'WB2' : 'WB')) delete product.wbVariant;
  product._syncUpdatedAt = now;
  return true;
}

export function staleWbLinkRestored(previous, next) {
  const oldById = new Map((previous.products || []).map(p => [String(p.id), p]));
  for (const product of next.products || []) {
    const old = oldById.get(String(product.id));
    for (const field of ['wb', 'wb2']) {
      const invalid = old?.[field + 'RelinkRequired'];
      const rename = old?.[field + 'LinkRename'];
      if ((invalid && product[field] && String(product[field]).trim() === invalid.oldSku) ||
          (rename && old[field] === rename.currentSku && product[field] !== old[field] && (rename.oldSkus || []).includes(String(product[field] || '').trim())))
        return { productId: product.id, market: field === 'wb2' ? 'WB2' : 'WB', reason: 'stale-wb-link' };
    }
  }
  return null;
}

export function preserveWbValidation(previous, next) {
  const oldMovements=new Set((previous.movements||[]).map(m=>String(m.id)));
  const confirmations=(next.movements||[]).filter(m=>!oldMovements.has(String(m.id))&&m.type==='инвентаризация'&&Array.isArray(m.wbSizeStockConfirmation));
  const oldById = new Map((previous.products || []).map(p => [String(p.id), p]));
  for (const p of next.products || []) {
    const old = oldById.get(String(p.id));
    const pending={...(p.wbSizeStockPending||{})};
    for(const market of ['WB','WB2'])if(old?.wbSizeStockPending?.[market]===true){
      if(confirmations.some(m=>String(m.productId)===String(p.id)&&m.wbSizeStockConfirmation.includes(market)))delete pending[market];else pending[market]=true;
    }
    if(Object.keys(pending).length)p.wbSizeStockPending=pending;else delete p.wbSizeStockPending;
    const a=old?.wbVariant,b=p.wbVariant;
    if(a?.stockObservation&&b&&['market','nmId','chrtId','barcode'].every(key=>String(a[key]||'')===String(b[key]||''))){
      b.stockObservation=a.stockObservation;
    }else if(b){delete b.stockObservation;}
    for (const f of ['wb', 'wb2']) {
      if (old?.[f + 'RelinkRequired'] && !p[f]) {
        p[f + 'RelinkRequired'] = old[f + 'RelinkRequired'];
        p[f + 'Aliases'] = [];
        delete p[f + 'Identity'];
        delete p[f + 'LinkRename'];
        if (p.wbVariant?.market === (f === 'wb2' ? 'WB2' : 'WB')) delete p.wbVariant;
      } else if (old?.[f + 'Identity'] && p[f] === old[f]) {
        p[f + 'Identity'] = old[f + 'Identity'];
        const rename = old[f + 'LinkRename'];
        if (rename && rename.currentSku === p[f]) {
          p[f + 'LinkRename'] = rename;
          p[f + 'Aliases'] = aliasesOf(p, f)
            .filter(value => !(rename.oldArticles || []).includes(String(value).trim()));
          if (b?.market === (f === 'wb2' ? 'WB2' : 'WB') &&
              String(b.nmId) === String(old[f + 'Identity'].nmId) &&
              Number(b.chrtId) === Number(old[f + 'Identity'].chrtId))
            b.vendorCode = old[f + 'Identity'].vendorCode;
        } else delete p[f + 'LinkRename'];
      } else {
        // Identity belongs to the server-validated article, not a client edit.
        delete p[f + 'Identity'];
        delete p[f + 'LinkRename'];
      }
    }
  }
}
