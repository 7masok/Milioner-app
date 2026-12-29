// History rows are display data. They never enter the FBS stock reconciler.
export function wbTime(value) {
  if (typeof value === 'number') return value > 0 ? value : 0;
  const text = String(value || '');
  // WB Statistics timestamps without an offset are Moscow local time.
  return Date.parse(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?$/.test(text) ? text + '+03:00' : text) || 0;
}
export function fulfillment(row) {
  if (typeof row.isMp === 'boolean') return row.isMp ? 'FBS' : 'FBO';
  if (row.warehouseType === 'Склад WB') return 'FBO';
  if (row.warehouseType === 'Склад продавца') return 'FBS';
  return '';
}
export function normalizeHistory(row, source, currency = '') {
  const srid = String(row.srid || '').trim(), date = wbTime(row.createdAt || row.date);
  if (!srid || !date || !(Number(row.nmId) > 0)) throw new Error('WB: заказ без srid, артикула или даты');
  const model = fulfillment(row);
  const status = source === 'feed' ? String(row.status || 'created') : row.isCancel ? 'cancel' : 'created';
  return {srid, orderId:'srid:' + srid, entryId:srid, code:srid, market:'WB',
    creationDate:date, updatedAt:wbTime(row.updatedAt || row.lastChangeDate) || date,
    fulfillment:model, orderStatus:status, status, state:'', source,
    nmId:String(row.nmId), chrtId:Number(row.chrtId) || 0, barcode:String(row.barcode || ''),
    sku:String(row.supplierArticle || ''), productName:String(row.supplierArticle || row.subject || 'WB ' + row.nmId),
    qty:1, currency:source === 'feed' ? currency : String(row.currency || ''),
    // Do not label a Statistics amount as tenge without an explicit currency.
    unitPrice:source === 'feed' ? Number(row.sellerPrice) || 0 : row.currency ? Number(row.finishedPrice) || 0 : 0,
    priceKnown:source === 'feed' ? Number.isFinite(Number(row.sellerPrice)) : Boolean(row.currency),
    warehouseName:String(row.warehouseName || '')};
}
export function mergeHistory(previous, next) {
  if (!previous) return next;
  if (next.source === 'statistics' && previous.source === 'feed') {
    return {...next,...previous,sku:previous.sku || next.sku,barcode:previous.barcode || next.barcode,productName:previous.sku ? previous.productName : next.sku ? next.productName : previous.productName,orderStatus:next.orderStatus === 'cancel' && next.updatedAt > previous.updatedAt ? 'cancel' : previous.orderStatus};
  }
  return next.updatedAt >= previous.updatedAt || next.source === 'feed' ? {...previous,...next,sku:next.sku || previous.sku,barcode:next.barcode || previous.barcode,productName:next.sku ? next.productName : previous.sku ? previous.productName : next.productName} : previous;
}
function rawObject(raw) {try{return typeof raw === 'string' ? JSON.parse(raw) : raw || {};}catch{return {};}}
export function wb3OrderIdentity(row) {
  const raw=rawObject(row.rawJson??row.raw_json),order=raw.order||raw,identity=raw.identity||{};
  return {nmId:String(identity.nmId||order.nmId||row.nmId||'').trim(),
    chrtId:Number(identity.chrtId||order.chrtId||row.chrtId||0),
    barcode:String(identity.barcode||order.skus?.[0]||row.barcode||'').trim()};
}
// Order identity is immutable for a particular WB unit. A renamed seller
// article is not a stock alias. A reused old article must not steal an order.
export function wb3OrderProduct(row,products,{requireActive=true}={}) {
  const o=wb3OrderIdentity(row),sku=String(row.sku||'').trim();
  const candidates=products.filter(p=>p.kind!=='variant-group'&&!p.wbRelinkRequired&&
    (!requireActive||String(p.wb||'').trim()));
  const identity=p=>{
    const v=p.wbVariant?.market&&p.wbVariant.market!=='WB'?{}:p.wbVariant||{},i=p.wbIdentity||{};
    return {invalid:Boolean((v.nmId&&i.nmId&&String(v.nmId)!==String(i.nmId))||(v.chrtId&&i.chrtId&&Number(v.chrtId)!==Number(i.chrtId))),nmId:String(v.nmId||i.nmId||''),chrtId:Number(v.chrtId||i.chrtId||0),
      barcodes:[v.barcode,...(Array.isArray(v.barcodes)?v.barcodes:[]),i.barcode].filter(Boolean).map(String)};
  };
  const stable=candidates.filter(p=>{
    const i=identity(p);if(i.invalid||!o.nmId||o.nmId!==i.nmId)return false;
    if(o.chrtId)return o.chrtId===i.chrtId;
    if(o.barcode)return i.barcodes.includes(o.barcode);
    return !requireActive;
  });
  if(stable.length!==0)return stable.length===1?stable[0]:null;
  const exact=candidates.filter(p=>sku&&[p.wb,...(Array.isArray(p.wbAliases)?p.wbAliases:[])].some(x=>String(x||'').trim()===sku));
  if(exact.length!==1)return null;
  const i=identity(exact[0]);
  if(i.invalid)return null;
  if(o.nmId&&i.nmId&&o.nmId!==i.nmId)return null;
  if(o.chrtId&&i.chrtId&&o.chrtId!==i.chrtId)return null;
  if(o.barcode&&i.barcodes.length&&!o.chrtId&&!i.barcodes.includes(o.barcode))return null;
  return exact[0];
}
// Display identity only: nmId identifies the WB card, NOT a specific warehouse
// variant. Do not use recovered seller articles to create stock links.
export function addOrderSellerArticles(rows, priceRows = [], catalog = []) {
  const articleMap=(items,id,article)=>{
    const map=new Map();
    for(const item of items){
      const key=String(id(item)||'').trim(), value=String(article(item)||'').trim();
      if(!key||!value)continue;
      if(!map.has(key))map.set(key,new Set());
      map.get(key).add(value);
    }
    return map;
  };
  const prices=articleMap(priceRows,x=>x.remoteId,x=>x.sku);
  const cards=articleMap(catalog,x=>x.nmId,x=>x.vendorCode);
  const historical=articleMap(rows,x=>x.nmId,x=>x.sku);
  const unique=(map,key)=>map.get(key)?.size===1?[...map.get(key)][0]:'';
  return rows.map(row=>{
    const nmId=String(row.nmId||'').trim();
    const sku=String(row.sku||'').trim();
    const sellerArticle=sku||unique(prices,nmId)||unique(cards,nmId)||unique(historical,nmId);
    return {...row,sellerArticle};
  });
}
export function combineOrders(nativeRows, historyRows, products = []) {
  const history = new Map(historyRows.map(row => [row.srid,row])), out = [];
  for (const input of nativeRows) {
    const {rawJson,...row} = input, raw = rawObject(rawJson), order = raw.order || raw;
    // orderUid identifies a cart; only RID/SRID identifies the individual unit.
    const srid = String(order.rid || order.srid || '').trim(), cached = history.get(srid);
    if (cached) history.delete(srid);
    const currencyCode = Number(order.convertedCurrencyCode ?? order.currencyCode);
    const currency = ({398:'KZT',643:'RUB',840:'USD',933:'BYN',417:'KGS'})[currencyCode] || '';
    const amount = Number(row.totalPrice) || 0;
    out.push({...cached,...row,fulfillment:'FBS',srid,source:'fbs',orderStatus:cached?.orderStatus || '',
      currency,priceKnown:Boolean(currency && amount > 0),totalPrice:amount,
      ...wb3OrderIdentity({...cached,rawJson})});
  }
  for (const row of history.values()) out.push({...row,totalPrice:row.unitPrice});
  for (const row of out) {
    if (row.productId) continue;
    const product=wb3OrderProduct(row,products,{requireActive:row.source==='fbs'});
    if(product){row.productId=String(product.id);row.productName=product.name||row.productName;}
  }
  return out.sort((a,b)=>b.creationDate-a.creationDate || String(a.orderId).localeCompare(String(b.orderId),'en'));
}
export function orderPage(rows, cursor, limit=500) {
  const key=row=>JSON.stringify([Number(row.creationDate),String(row.orderId),String(row.entryId)]);
  const start=cursor ? rows.findIndex(row=>key(row)===cursor)+1 : 0;
  if (cursor && !start) throw new Error('Страница заказов изменилась. Обновите список.');
  const orders=rows.slice(start,start+limit);
  return {orders,nextCursor:start+orders.length<rows.length ? key(orders.at(-1)) : null,total:rows.length};
}
