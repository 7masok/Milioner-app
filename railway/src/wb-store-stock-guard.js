export const wbGuardSources = new Set(['fbs','fbo','both']);

export function wbGuardStore(market, profile) {
  if (profile === 'WB3') return market === 'WB' ? 'WB3' : null;
  return market === 'WB' ? 'WB1' : market === 'WB2' ? 'WB2' : null;
}

export async function readWbGuardSource(client, market, profile) {
  const store=wbGuardStore(market,profile);
  if (!store) return null;
  const result=await client.query('SELECT source FROM wb_store_stock_guard WHERE store_id=$1',[store]);
  const source=result.rows[0]?.source;
  return wbGuardSources.has(source)?source:null;
}

const MAX_FBO_AGE=45*60_000;
export function wbGuardFboStock(snapshot,nmId,now) {
  if (!/^[1-9]\d*$/.test(String(nmId))) return null;
  const at=Number(snapshot?.fetchedAt);
  if (!(at>0&&at<=now&&now-at<=MAX_FBO_AGE)||snapshot.error||snapshot.loading) return null;
  const items=snapshot.items;
  if (!items||typeof items!=='object'||Array.isArray(items)) return null;
  const quantity=items[String(nmId)]?.quantity;
  return Number.isSafeInteger(quantity)&&quantity>=0 ? quantity : null;
}
