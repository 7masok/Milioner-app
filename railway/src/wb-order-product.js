// Order lookup uses immutable WB card + characteristic, scoped to one seller
// account. Seller articles are mutable and may later belong to another card.
// Build indexes once per read/reconcile, never publish an old SKU as an alias.
import {wb3OrderIdentity} from './wb3-order-model.js';

const text=x=>String(x??'').trim();
const num=x=>Number(x)||0;
const pair=(a,b)=>JSON.stringify([a,b]);
function skuValues(p,field){
 const a=p[field+'Aliases'];
 return [p[field],...(Array.isArray(a)?a:String(a||'').split(/[;,\n]/))].map(text).filter(Boolean);
}
export function createWbOrderProductResolver(products,market){
 const field=market==='WB2'?'wb2':'wb';
 const bySku=new Map(),byCharacteristic=new Map(),byBarcode=new Map();
 const add=(map,key,item)=>{const list=map.get(key)||[];if(!list.includes(item))list.push(item);map.set(key,list)};
 for(const p of products||[]){
  if(!p?.id||p.kind==='variant-group'||p[field+'RelinkRequired']||!text(p[field]))continue;
  const identity=p[field+'Identity']||{},v=p.wbVariant?.market===market?p.wbVariant:{};
  const nmId=text(identity.nmId||v.nmId),chrtId=num(identity.chrtId||v.chrtId);
  const invalid=Boolean((identity.nmId&&v.nmId&&text(identity.nmId)!==text(v.nmId))||(identity.chrtId&&v.chrtId&&num(identity.chrtId)!==num(v.chrtId)));
  const barcodes=[identity.barcode,v.barcode,...(Array.isArray(v.barcodes)?v.barcodes:[])].map(text).filter(Boolean);
  const item={id:text(p.id),nmId,chrtId,invalid,barcodes};
  for(const sku of new Set(skuValues(p,field)))add(bySku,sku,item);
  // Index conflicting metadata as well, so duplicate/contradictory ownership
  // cannot disappear from the ambiguity check.
  for(const i of [identity,v])if(text(i.nmId)&&num(i.chrtId))add(byCharacteristic,pair(text(i.nmId),num(i.chrtId)),item);
  if(nmId&&chrtId)for(const b of new Set(barcodes))add(byBarcode,pair(nmId,b),item);
 }
 return row=>{
  const o=wb3OrderIdentity(row),sku=text(row.sku),mirror=text(row.productId??row.product_id);
  const stable=o.nmId&&o.chrtId?byCharacteristic.get(pair(o.nmId,o.chrtId)):
    o.nmId&&o.barcode?byBarcode.get(pair(o.nmId,o.barcode)):null;
  if(stable?.length){
   const item=stable[0];
   if(stable.length!==1||item.invalid||item.nmId!==o.nmId||(o.chrtId&&item.chrtId!==o.chrtId))return null;
   return {productId:item.id,linkSource:'wb-identity'};
  }
  const exact=bySku.get(sku)||[];
  if(exact.length!==1)return null;
  const item=exact[0];
  if(item.invalid||(o.nmId&&item.nmId&&o.nmId!==item.nmId)||
     (o.chrtId&&item.chrtId&&o.chrtId!==item.chrtId)||
     (!o.chrtId&&o.barcode&&item.barcodes.length&&!item.barcodes.includes(o.barcode)))return null;
  // An exact present-day seller SKU is an existing explicit link, not an
  // inferred historical alias. A stale mirror doesn't override the catalog.
  if(mirror&&mirror!==item.id)return null;
  return {productId:item.id,linkSource:'sku-exact'};
 };
}
