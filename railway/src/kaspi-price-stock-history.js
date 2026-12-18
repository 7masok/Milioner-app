// Historical sellable warehouse inventory (not inbound stock). Only a recorded
// opening balance and an unbroken sequence of observations prove availability.
export function movementBalance(m) {
  const b=m?.stockBalance;
  if(m?.stockBalanceInvalidated)return null;
  if(b?.version===1&&b.scope==='sale'&&b.productId===String(m.productId)
    &&b.date===Number(m.date)&&b.type===String(m.type)&&b.qty===Number(m.qty)
    &&[b.after,b.before].every(Number.isSafeInteger)&&b.before>=0&&b.after>=0&&b.after-b.before===b.qty)return b;
  if(m?.type!=='инвентаризация')return null;
  const match=/^было (\d+), стало (\d+)(?:\s|$)/.exec(m.extra||'');
  if(!match)return null;
  const [,a,z]=match, before=Number(a),after=Number(z);
  return [before,after].every(Number.isSafeInteger)&&after-before===Number(m.qty)?{before,after}:null;
}

export function continuousMovementStock(opening, movements, currentStock) {
  let balance=movementBalance(opening)?.after;
  if(!(balance>0))return false;
  // Same-millisecond movements have no independently recorded order. Accept
  // only an unambiguous balance chain; an ambiguous or unrecorded step is unsafe.
  for(let i=0;i<movements.length;){
    const stamp=movements[i].date, group=[];
    do {group.push(movementBalance(movements[i++]));} while(i<movements.length&&movements[i].date===stamp);
    if(group.some(b=>!(b?.after>0)))return false;
    while(group.length){
      const next=group.findIndex(b=>b.before===balance);
      if(next<0||group.findLastIndex(b=>b.before===balance)!==next)return false;
      balance=group.splice(next,1)[0].after;
    }
  }
  return Number(currentStock)===balance;
}

export async function readPriceStockHistory(db, ids, from, day, start, now, requiredDays=28) {
  if(!ids.length)return new Set();
  const samples=(await db.query(`SELECT product_ids,hours FROM kaspi_price_test_stock_days
    WHERE day>=$1::date AND day<$2::date`,[from,day])).rows;
  const observed=samples.map(row=>new Set(row.product_ids));
  const complete=samples.filter(row=>row.hours===16777215).length===requiredDays;
  const available=new Set(ids.filter(id=>complete&&observed.every(products=>products.has(id))));
  const missing=ids.filter(id=>!available.has(id)&&observed.every(products=>products.has(id)));
  if(!missing.length)return available;
  const rows=(await db.query(`SELECT p.id,p.payload->>'stock' AS stock,
    p.payload->>'kind' AS kind,
    opening.payload AS opening, opening.tie,
    COALESCE(recent.movements,'[]'::jsonb) AS movements
    FROM warehouse_products p
    LEFT JOIN LATERAL (
      SELECT payload,lead(movement_date) OVER (ORDER BY movement_date DESC,id DESC)=movement_date AS tie
      FROM warehouse_movements WHERE product_id=p.id AND movement_date<$2 AND movement_date>0
        AND COALESCE(payload->>'stockScope',payload->'stockBalance'->>'scope','sale')='sale'
      ORDER BY movement_date DESC,id DESC LIMIT 1
    ) opening ON true
    LEFT JOIN LATERAL (
      SELECT jsonb_agg(payload ORDER BY movement_date,id) AS movements
      FROM warehouse_movements WHERE product_id=p.id AND movement_date>=$2 AND movement_date<=$3
        AND COALESCE(payload->>'stockScope',payload->'stockBalance'->>'scope','sale')='sale'
    ) recent ON true WHERE p.id=ANY($1::text[])`,[missing,start,now])).rows;
  for(const row of rows){
    if(!row.tie&&row.kind!=='bundle'&&continuousMovementStock(row.opening,row.movements,row.stock))available.add(row.id);
  }
  return available;
}
