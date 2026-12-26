(function(root){
'use strict';
const known=v=>v!==null&&v!==undefined&&v!==''&&Number.isFinite(Number(v));
const positive=v=>known(v)?Math.max(0,Number(v)):null;
const key=x=>x.clusterOverride?'name:'+x.cluster:x.clusterId?'id:'+x.clusterId:'name:'+(x.cluster||'Без кластера');
const reserves=data=>data.warehouse?.reservedDirections||[];
function same(a,b){return !b.clusterOverride&&a.clusterId&&b.clusterId?String(a.clusterId)===String(b.clusterId):a.cluster===b.cluster;}
function incoming(rows){const remote=new Set(rows.filter(s=>s.source==='Ozon API').map(s=>s.id));return rows.filter(s=>s.status==='in_transit'&&!s.unconfirmed&&!['COMPLETED','CANCELLED','REJECTED_AT_SUPPLY_WAREHOUSE','OVERDUE'].includes(s.ozonState)&&!(s.source!=='Ozon API'&&s.linkedOzonId&&remote.has(s.linkedOzonId)));}
function products(data){const shipments=incoming(data.shipments||[]);return(data.plans||[]).map(plan=>{
 const stock=positive(plan.item.stock),daily=positive(plan.r===null?null:plan.r??(plan.item.rateMode==='history'&&Number(plan.item.activeDays)>0?Number(plan.item.sales)/Number(plan.item.activeDays):plan.item.daily));
 const cover=stock!==null&&daily>0?stock/daily:null,own=shipments.filter(s=>String(s.sku)===String(plan.item.sku)&&same(plan.item,s)),transit=own.reduce((sum,s)=>sum+(positive(s.qty)||0),0),uncertain=own.filter(s=>!s.eta||s.category==='delayed'||!known(s.qty));
 const demandKnown=stock!==null&&daily!==null,need=plan.missing?null:positive(plan.qty),state=!demandKnown||plan.missing?'missing':(plan.lost>0||plan.routePending&&need>0)?'urgent':need>0?'need':'ok';
 return{...plan,stock,daily,cover,need,transit,shipments:own,transitUnknown:own.filter(s=>!known(s.qty)).length,uncertain:uncertain.length,clusterKey:key(plan.item),name:plan.warehouseName||data.productNames?.[plan.item.sku]||plan.item.name||plan.item.sku,state};
 });}
function clusters(data){const rows=products(data),groups=new Map();for(const p of rows){if(!groups.has(p.clusterKey))groups.set(p.clusterKey,{key:p.clusterKey,name:p.item.cluster||'Без кластера',products:[],stock:0,stockUnknown:0,transit:0,need:0,needUnknown:0,urgent:0,minCover:null,lead:null,route:null,uncertain:0});const c=groups.get(p.clusterKey);c.products.push(p);if(p.stock===null)c.stockUnknown++;else c.stock+=p.stock;c.transit+=p.transit;if(p.need===null)c.needUnknown++;else c.need+=p.need;if(p.state==='urgent')c.urgent++;if(p.cover!==null)c.minCover=c.minCover===null?p.cover:Math.min(c.minCover,p.cover);c.lead=p.lead??c.lead;c.route=p.route||c.route;c.uncertain+=p.uncertain;}
 // Keep reserve-only destinations visible, even without analytics or a remote order.
 for(const r of reserves(data)){const k=r.clusterKey;if(!groups.has(k))groups.set(k,{key:k,name:r.cluster||'Кластер уточняется',products:[],stock:null,stockUnknown:1,transit:0,need:null,needUnknown:1,urgent:0,minCover:null,lead:null,route:null,uncertain:0});}
 // Keep incoming directions visible even when Ozon has not returned product analytics.
 for(const s of incoming(data.shipments||[])){const k=key(s);if(!groups.has(k))groups.set(k,{key:k,name:s.cluster||'Без кластера',products:[],stock:null,stockUnknown:1,transit:positive(s.qty)||0,need:null,needUnknown:1,urgent:0,minCover:null,lead:null,route:null,uncertain:!s.eta?1:0});else if(!rows.some(p=>p.clusterKey===k&&String(p.item.sku)===String(s.sku)))groups.get(k).transit+=positive(s.qty)||0;}
 return[...groups.values()].sort((a,b)=>b.urgent-a.urgent||(a.minCover??Infinity)-(b.minCover??Infinity)||a.name.localeCompare(b.name,'ru'));}
function supplies(data){const remote=new Set((data.shipments||[]).filter(s=>s.source==='Ozon API').map(s=>s.id)),groups=new Map();for(const s of data.shipments||[]){if(s.source!=='Ozon API'&&s.linkedOzonId&&remote.has(s.linkedOzonId))continue;if(['archive'].includes(s.category))continue;const k=(s.source==='Ozon API'?'ozon:':'manual:')+(s.supplyId||s.orderId||s.id);if(!groups.has(k))groups.set(k,{key:k,rows:[],number:s.orderNumber||s.orderId||s.id});groups.get(k).rows.push(s);}return[...groups.values()].map(c=>({...c,qty:c.rows.every(s=>known(s.qty))?c.rows.reduce((n,s)=>n+Number(s.qty),0):null,eta:c.rows.every(s=>s.eta===c.rows[0].eta)?c.rows[0].eta:null}));}
function missingCatalog(data,clusterKey,clusterName=''){
 const present=new Set(products(data).filter(p=>p.clusterKey===clusterKey).map(p=>String(p.item.sku)));for(const s of supplies(data).flatMap(s=>s.rows).filter(s=>key(s)===clusterKey))present.add(String(s.sku));for(const r of reserves(data).filter(r=>r.clusterKey===clusterKey))present.add(String(r.sku));
 const seen=new Set();return(data.catalog||[]).filter(i=>!present.has(String(i.sku))&&!seen.has(String(i.sku))&&seen.add(String(i.sku))).map(i=>({...i,catalogOnly:true,item:{sku:String(i.sku),cluster:clusterName,ozonName:i.name},clusterKey,name:i.warehouseName||i.name||String(i.sku),stock:null,daily:null,cover:null,need:null,lead:null,transit:null,state:'missing',missing:'Ozon не вернул аналитику этого товара в выбранном кластере'}));
}
function clusterCheck(data,clusterKey,cluster=null){
 const c=cluster||clusters(data).find(c=>c.key===clusterKey);if(!c)return null;
 const shipments=supplies(data).flatMap(s=>s.rows).filter(s=>key(s)===clusterKey);
 const items=c.products.map(p=>({...p}));for(const s of shipments)if(s.sku&&!items.some(p=>String(p.item.sku)===String(s.sku))){items.push({catalogOnly:true,warehouseProductId:s.warehouseProductId||null,warehouseName:s.warehouseName||null,warehouseAvailable:(data.warehouse?.catalog||[]).find(p=>String(p.id)===String(s.warehouseProductId))?.available??null,item:{sku:s.sku,cluster:s.cluster,clusterId:s.clusterId},name:s.warehouseName||data.productNames?.[s.sku]||s.name||s.sku,stock:null,daily:null,cover:null,need:null,lead:null,clusterKey,state:'missing',missing:'Нет аналитики товара',transit:incoming(shipments).filter(x=>String(x.sku)===String(s.sku)).reduce((n,x)=>n+(positive(x.qty)||0),0)})}
 const localReserves=reserves(data).filter(r=>r.clusterKey===clusterKey);
 for(const r of localReserves){
  const match=items.find(p=>String(p.item.sku)===String(r.sku));
  if(match){if(!known(match.reservedQty))match.reservedQty=r.qty;if(!known(match.reservedEligibleQty))match.reservedEligibleQty=r.creditQty;continue;}
  items.push({catalogOnly:true,warehouseProductId:r.warehouseProductId,warehouseName:r.warehouseName,warehouseAvailable:(data.warehouse?.catalog||[]).find(p=>String(p.id)===String(r.warehouseProductId))?.available??null,item:{sku:r.sku,cluster:r.cluster},name:r.warehouseName||r.sku,stock:null,daily:null,cover:null,need:null,lead:null,clusterKey,state:'missing',missing:'Нет аналитики товара',transit:0,reservedQty:r.qty,reservedEligibleQty:r.creditQty,reservedCoveredQty:0});
 }
 const leads=c.products.map(p=>positive(p.lead)).filter(x=>x!==null),today=data.calculatedDay||new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Almaty'}).format(new Date()),day=v=>/^\d{4}-\d{2}-\d{2}$/.test(String(v||''))?Date.parse(v+'T00:00:00Z')/86400000:null;
 return {...c,unavailableItems:missingCatalog(data,clusterKey,c.name),needUnknown:c.needUnknown+items.length-c.products.length,stockUnknown:c.stockUnknown+items.length-c.products.length,items:items.sort((a,b)=>(b.state==='urgent')-(a.state==='urgent')||(b.need??-1)-(a.need??-1)||a.name.localeCompare(b.name,'ru')),leadMin:leads.length?Math.min(...leads):null,leadMax:leads.length?Math.max(...leads):null,shipments:shipments.map(s=>({...s,remainingDays:day(s.eta)!==null&&day(today)!==null?day(s.eta)-day(today):null,plannedTravelDays:day(s.eta)!==null&&day(s.timeslotDay)!==null&&day(s.eta)>=day(s.timeslotDay)?day(s.eta)-day(s.timeslotDay):null})),transitUnknown:incoming(shipments).filter(s=>!known(s.qty)).length};
}
function productIndex(data,directions=clusters(data),plans=products(data)){
 const bySku=new Map(),names=new Map(directions.map(c=>[c.key,c.name]));
 const add=(sku,name)=>{
  sku=String(sku??'').trim();
  if(!sku)return null;
  if(!bySku.has(sku))bySku.set(sku,{sku,name:name||sku,targets:new Map(),reserves:new Map()});
  return bySku.get(sku);
 };
 for(const item of data.catalog||[]){
  const group=add(item.sku,item.warehouseName||item.name);
  if(group)Object.assign(group,{warehouseAvailable:positive(item.warehouseAvailable),ozonName:item.name,warehouseProductId:item.warehouseProductId});
 }
 for(const plan of plans){
  const group=add(plan.item.sku,plan.name);
  if(!group)continue;
  if(plan.warehouseName||group.name===group.sku)group.name=plan.name;
  if(known(plan.warehouseAvailable))group.warehouseAvailable=positive(plan.warehouseAvailable);
  if(plan.warehouseProductId)group.warehouseProductId=plan.warehouseProductId;if(known(plan.warehouseReserved))group.warehouseReserved=positive(plan.warehouseReserved);
  group.targets.set(plan.clusterKey,plan);
 }
 for(const r of reserves(data)){
  const group=add(r.sku,r.warehouseName);if(!group)continue;
  group.reserves.set(r.clusterKey,r);if(!group.warehouseProductId)group.warehouseProductId=r.warehouseProductId;
  if(!known(group.warehouseAvailable))group.warehouseAvailable=positive((data.warehouse?.catalog||[]).find(p=>String(p.id)===String(r.warehouseProductId))?.available);
  if(!names.has(r.clusterKey))names.set(r.clusterKey,r.cluster||'Кластер уточняется');
 }
 const byTarget=new Map();
 for(const shipment of supplies(data).flatMap(s=>s.rows)){
  const group=add(shipment.sku,shipment.warehouseName||data.productNames?.[shipment.sku]||shipment.name);
  if(!group)continue;
  const clusterKey=key(shipment);
  if(!names.has(clusterKey))names.set(clusterKey,shipment.cluster||'Кластер уточняется');
  if(!byTarget.has(group.sku))byTarget.set(group.sku,new Map());
  const targets=byTarget.get(group.sku);
  if(!targets.has(clusterKey))targets.set(clusterKey,[]);
  targets.get(clusterKey).push(shipment);
 }
 return {groups:[...bySku.values()],names,byTarget};
}
function productDirections(group,index,clusterKey='',includeUnknown=false){
 const shipments=index.byTarget.get(group.sku)||new Map();
 const keys=clusterKey?[clusterKey]:includeUnknown?[...index.names.keys()]:[...new Set([...group.targets.keys(),...shipments.keys(),...group.reserves.keys()])];
 return keys.map(k=>{
  const plan=group.targets.get(k),supplyRows=shipments.get(k)||[],onRoad=incoming(supplyRows),reserve=group.reserves.get(k);
  return {...(plan||{
   catalogOnly:true,item:{sku:group.sku,cluster:index.names.get(k),ozonName:group.ozonName},clusterKey:k,name:group.name,
   warehouseProductId:group.warehouseProductId,warehouseAvailable:group.warehouseAvailable,
   stock:null,need:null,daily:null,cover:null,lead:null,state:'missing',missing:'Нет аналитики по товару в этом кластере'
  }),reservedQty:reserve?.qty??plan?.reservedQty??0,reservedEligibleQty:reserve?.creditQty??plan?.reservedEligibleQty??plan?.reservedQty??0,reservedCoveredQty:plan?.reservedCoveredQty??0,shipments:onRoad,supplyRows,transit:supplyRows.length||plan||reserve?onRoad.reduce((sum,s)=>sum+(positive(s.qty)||0),0):null,
  transitUnknown:onRoad.filter(s=>!known(s.qty)).length};
 }).sort((a,b)=>(b.state==='urgent')-(a.state==='urgent')||(b.need??-1)-(a.need??-1)||String(a.item.cluster||'').localeCompare(String(b.item.cluster||''),'ru'));
}
function productTotals(rows){
 const out={need:null,stock:null,transit:null,needUnknown:0,stockUnknown:0,transitUnknown:0,reserved:0,eligible:0,covered:0,deadline:null,urgent:false};
 for(const row of rows){
  for(const field of ['need','stock','transit']){
   if(known(row[field]))out[field]=(out[field]??0)+row[field];else out[field+'Unknown']++;
  }
  out.transitUnknown+=row.transitUnknown||0;out.reserved+=positive(row.reservedQty)||0;out.eligible+=positive(row.reservedEligibleQty??row.reservedQty)||0;out.covered+=positive(row.reservedCoveredQty)||0;
  if(row.need>0&&row.deadline&&(!out.deadline||row.deadline<out.deadline))out.deadline=row.deadline;
  if(row.state==='urgent')out.urgent=true;
 }
 return out;
}
root.FboDashboardModel={known,key,same,incoming,products,clusters,supplies,clusterCheck,missingCatalog,productIndex,productDirections,productTotals};
})(typeof window==='object'?window:globalThis);
