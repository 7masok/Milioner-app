// A reservation is stock assigned to a future shipment, not an arrival.
// Scope the offset to the actual SKU and destination; never use a product-wide
// reserve to cover a different cluster or count a shipment again after dispatch.
import {draftGroups,parts} from './core.js';
import {createHash} from 'node:crypto';
const preparing=new Set(['DATA_FILLING','READY_TO_SUPPLY','TIMESLOT_BOOKING','SUPPLY_VARIANTS_ARRANGING']);
const handedOver=new Set(['ACCEPTED_AT_SUPPLY_WAREHOUSE','IN_TRANSIT','ACCEPTANCE_AT_STORAGE_WAREHOUSE','ACCEPTED_AT_STORAGE_WAREHOUSE','REPORTS_CONFIRMATION_AWAITING','REPORT_REJECTED','COMPLETED']);
const quantity=v=>Number.isSafeInteger(Number(v))&&Number(v)>0?Number(v):0;
export const directionKey=item=>item.clusterOverride?'name:'+String(item.cluster||''):item.clusterId?'id:'+String(item.clusterId):'name:'+String(item.cluster||'');
const validKey=k=>typeof k==='string'&&/^(?:id:|name:).+/.test(k)&&!['id:0','name:undefined','name:null','name:Без кластера'].includes(k);
const keyOf=(sku,clusterKey)=>JSON.stringify([String(sku),String(clusterKey)]);
const orderKey=(orderId,sku,clusterKey)=>JSON.stringify([String(orderId),String(sku),String(clusterKey)]);

function completeLine(state,draft,line,resolve){
 const local=resolve(String(line.sku)).product;
 if(!local||String(local.id)!==String(line.productId)||!validKey(line.clusterKey)||!quantity(line.qty))return false;
 const rows=draft.rows.filter(r=>r.lineId===line.id);
 if(!rows.length||rows.some(r=>!r.active||r.stage!=='reserved'||String(r.sku)!==String(line.sku)||r.clusterKey!==line.clusterKey||Number(r.skuQty)!==Number(line.qty)||String(r.skuProductId)!==String(line.productId)||String(r.orderId||'')!==String(draft.orderId||'')))return false;
 try{
  const expected=new Map(parts(state,line.productId,Number(line.qty)).map(c=>[String(c.product.id),c.qty]));
  const actual=new Map();for(const r of rows){const k=String(r.productId);actual.set(k,(actual.get(k)||0)+quantity(r.qty)+quantity(r.warehouseQty));}
  return expected.size===actual.size&&[...expected].every(([id,qty])=>actual.get(id)===qty);
 }catch{return false;}
}

export function reservedDirections(state,shipments,account,resolve,clientId=''){
 if(!account)return [];
 const cabinetHash=clientId?createHash('sha256').update(String(clientId)).digest('hex'):null;
 const orders=new Map(),remoteQty=new Map(),result=new Map(),drafts=draftGroups(state).filter(d=>String(d.account)===String(account)),boundOrders=new Set(drafts.filter(d=>d.orderId&&d.status==='reserved').map(d=>String(d.orderId)));
 // Only confirmed, still-preparing Ozon orders can offset a linked reserve.
 // Missing or mixed/handed-over orders remain reserved in the local ledger but
 // are not credited a second time. A local unlinked plan is its own commitment.
 for(const s of shipments||[]){
  if(s.source!=='Ozon API'||!s.orderId)continue;
  const order=String(s.orderId),status=orders.get(order)||{preparing:true,handedOver:true,complete:true,ids:new Set(),lines:new Map()};
  if(s.unconfirmed||!preparing.has(s.ozonState)||s.status!=='pending')status.preparing=false;
  if(s.unconfirmed||!handedOver.has(s.ozonState))status.handedOver=false;
  if(!s.sku||!quantity(s.qty)||!validKey(directionKey(s)))status.complete=false;
  const k=orderKey(order,s.sku,directionKey(s));
  if(s.sku&&quantity(s.qty)&&!status.ids.has(String(s.id||s.supplyId)+'|'+k)){
   status.ids.add(String(s.id||s.supplyId)+'|'+k);
   remoteQty.set(k,(remoteQty.get(k)||0)+quantity(s.qty));
   const lineKey=keyOf(s.sku,directionKey(s));status.lines.set(lineKey,(status.lines.get(lineKey)||0)+quantity(s.qty));
  }
  orders.set(order,status);
 }
 const transferred=new Set(Object.entries(state.settings?.ozonFboTransfers||{}).filter(([k,t])=>String(t?.account||k.split('|')[0])===String(account)).map(([k,t])=>String(t?.orderId||k.split('|')[1]||'')));
 // If automatic accounting has yet to bind an unlinked draft to a matching
 // already handed-over order, conservatively leave the reserve visible but
 // do not subtract it again as extra future supply. This mirrors the exact
 // full-composition match used by automatic dispatch (never name matching).
 const unboundHandedOver=[...orders.entries()].filter(([id,o])=>o.handedOver&&o.complete&&!boundOrders.has(id)&&!transferred.has(id));
 for(const draft of drafts){
  if(draft.status!=='reserved')continue;
  const order=String(draft.orderId||'');
  const ambiguousTransit=!order&&unboundHandedOver.some(([,o])=>o.lines.size===draft.lines.length&&draft.lines.every(l=>o.lines.get(keyOf(l.sku,l.clusterKey))===Number(l.qty)));
  for(const line of draft.lines){
   if(!completeLine(state,draft,line,resolve))continue;
   const k=keyOf(line.sku,line.clusterKey),row=result.get(k)||{sku:String(line.sku),clusterKey:line.clusterKey,cluster:line.cluster,warehouseProductId:String(line.productId),warehouseName:line.name,qty:0,creditQty:0};
   row.qty+=Number(line.qty);
   const wrongCabinet=cabinetHash&&draft.rows.some(r=>r.autoOzonSupply&&r.supplyClientHash!==cabinetHash);
   let credit=ambiguousTransit||wrongCabinet?0:Number(line.qty);
   if(order){
    const remote=orderKey(order,line.sku,line.clusterKey);
    credit=orders.get(order)?.preparing&&orders.get(order)?.complete&&!transferred.has(order)?Math.min(credit,remoteQty.get(remote)||0):0;
    if(credit)remoteQty.set(remote,remoteQty.get(remote)-credit);
   }
   row.creditQty+=credit;result.set(k,row);
  }
 }
 return [...result.values()];
}
export function applyReservedCoverage(plans,directions){
 const remaining=new Map(directions.map(row=>[keyOf(row.sku,row.clusterKey),row.creditQty]));
 const byKey=new Map(directions.map(row=>[keyOf(row.sku,row.clusterKey),row]));
 return plans.map(p=>{
  const k=keyOf(p.item.sku,directionKey(p.item)),row=byKey.get(k);
  if(!row)return p;
  const gross=p.missing?null:Math.max(0,Number(p.qty)||0),covered=gross===null?0:Math.min(gross,remaining.get(k)||0);
  remaining.set(k,(remaining.get(k)||0)-covered);
  const pack=Math.max(1,Number(p.pack)||1);
  return {...p,qty:gross===null||!covered?p.qty:Math.ceil(Math.max(0,gross-covered)/pack)*pack,grossQty:gross,reservedQty:row.qty,reservedEligibleQty:row.creditQty,reservedCoveredQty:covered};
 });
}
