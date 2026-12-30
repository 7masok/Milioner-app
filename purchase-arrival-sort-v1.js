(function(){
'use strict';

let shipmentNumbers=new Map();
window.setPurchaseShipmentNumbers=function(values){
  if(!values||typeof values!=='object')return false;
  const next=new Map(Object.entries(values));
  const changed=next.size!==shipmentNumbers.size||[...next].some(([key,value])=>shipmentNumbers.get(key)!==value);
  shipmentNumbers=next;
  return changed;
};
window.purchaseShipmentNumber=function(key){
  const number=shipmentNumbers.get(String(key));
  return Number.isSafeInteger(number)&&number>=101?String(number):'';
};
const shipmentDate=new Intl.DateTimeFormat('ru-RU',{
  timeZone:'Asia/Almaty',day:'2-digit',month:'2-digit',year:'numeric'
});
window.purchaseShipmentHeading=function(key,orderedAt,fallback='Поставка'){
  const number=window.purchaseShipmentNumber(key);
  const date=Number(orderedAt);
  const title=date>0&&Number.isFinite(new Date(date).getTime())?shipmentDate.format(date):fallback;
  return number?'№ '+number+' · '+title:title;
};

function installPurchaseArrivalSort(){
  const select=document.getElementById('purchaseSort');
  if(!select||select.querySelector('option[value="arrival"]'))return;
  const option=document.createElement('option');
  option.value='arrival';
  option.textContent='По дате поступления на склад';
  select.appendChild(option);
}

createArrival=function(){
  if(!requireWarehouseEditReady())return;
  if(document.getElementById('arrivalBuyTotal')?.dataset?.pendingTotal==='1'){
    return alert('Распределите общую сумму по количеству или отмените её.');
  }
  const rows=arrivalDraftRows().filter(row=>row.productId||row.qty||row.buy);
  if(!rows.length||rows.some(row=>!prod(row.productId)||!Number.isSafeInteger(row.qty)||row.qty<=0||!Number.isFinite(row.buy)||row.buy<0)){
    return alert('Выберите товар и укажите количество и сумму по каждой позиции.');
  }
  if(new Set(rows.map(row=>row.productId)).size!==rows.length)return alert('Объедините одинаковые товары в одну строку.');
  const date=localDateStart(document.getElementById('ar')?.value);
  const delivery=Number(document.getElementById('ad')?.value||0);
  if(!(date>0)||!Number.isFinite(delivery)||delivery<0)return alert('Проверьте дату и стоимость доставки.');
  const batch=document.getElementById('ab')?.value||'',shipmentId='ship-'+id(),now=Date.now();
  const totalBuy=rows.reduce((sum,row)=>sum+row.buy,0);
  const totalQty=rows.reduce((sum,row)=>sum+row.qty,0);
  for(const row of rows){
    const unitCost=row.buy/row.qty;
    const deliveryShare=delivery*(totalBuy>0?row.buy/totalBuy:row.qty/totalQty);
    state.purchases.unshift({
      id:id(),shipmentId,status:'at_warehouse',productId:row.productId,qty:row.qty,remainingQty:0,
      receiptRecordedAt:now,warehouseReceivedAt:date,receivedAt:0,orderedAt:date,date:now,batch,
      buyTotal:row.buy,unitCost,delivery:deliveryShare,landedUnitCost:(row.buy+deliveryShare)/row.qty,
      shipmentPurchaseTotal:totalBuy,shipmentDeliveryTotal:delivery
    });
  }
  save();closeModal();render();
};

function canReturnArrivalToWarehouse(rows){
  if(!rows.length||rows.some(row=>row.status!=='received'||!Number.isSafeInteger(row.qty)||row.qty<=0
    ||row.remainingQty!==row.qty||row.warehouseWrittenOffQty||row.returnAdjustment||row.relocation||row.inventoryAdjustment))return false;
  const ids=new Set(rows.map(row=>String(row.id))),latestArrival=new Map();
  for(const row of rows){
    const arrival=Number(row.receiptRecordedAt||0);
    latestArrival.set(String(row.productId),Math.min(latestArrival.get(String(row.productId))??Infinity,arrival));
  }
  const usesLot=lots=>(Array.isArray(lots)?lots:[]).some(lot=>lot&&(ids.has(String(lot.purchaseId))||usesLot(lot.lots)));
  if((state.sales||[]).some(row=>usesLot(row.fifoLots))||(state.movements||[]).some(row=>usesLot(row.fifoLots)))return false;
  const needed=new Map();
  for(const row of rows)needed.set(row.productId,(needed.get(row.productId)||0)+row.qty);
  return [...needed].every(([pid,qty])=>{
    const product=prod(pid);
    if(!product||productAvailableStock(product)<qty)return false;
    const arrival=latestArrival.get(String(pid));
    const noLaterDebits=arrival>0&&!(state.movements||[]).some(row=>String(row.productId)===String(pid)
      &&Number(row.date)>=arrival&&Number(row.qty)<0);
    return noLaterDebits||fifoLots(pid).reduce((sum,lot)=>sum+Number(lot.remainingQty||0),0)===Number(product.stock);
  });
}

window.returnArrivalToWarehouse=function(key){
  if(!requireWarehouseEditReady())return;
  const rows=purchaseShipmentRows(key);
  if(!canReturnArrivalToWarehouse(rows))return alert('Проверьте свободный остаток. Переместить можно только целую неиспользованную поставку.');
  if(!confirm('Переместить эту поставку из продажи на склад?'))return;
  for(const row of rows){
    const product=prod(row.productId);
    product.stock-=row.qty;
    row.status='at_warehouse';
    row.warehouseReceivedAt=row.warehouseReceivedAt||row.receivedAt||Date.now();
    row.receivedAt=0;
    row.remainingQty=0;
    const movement=log('снятие с продажи',product.id,-row.qty,'Поставка на склад');
    movement.shipmentId=row.shipmentId||row.id;
    refreshProductAverageCost(product);
  }
  save();closeModal();render();
};

const editPurchaseShipment=openEditPurchaseShipment;
openEditPurchaseShipment=function(key,...args){
  const result=editPurchaseShipment(key,...args);
  const sheet=document.getElementById('sheet');
  const totalActions=sheet?.querySelector('#editPorBuyTotalActions, #correctPorBuyTotalActions');
  const distribute=totalActions?.querySelector('button[onclick^="applyPurchaseGrandTotal("]');
  if(distribute)totalActions.before(distribute);
  const remove=sheet?.querySelector('button[onclick^="deletePurchaseShipment("]');
  if(remove&&canReturnArrivalToWarehouse(purchaseShipmentRows(key))){
    const button=document.createElement('button');
    button.type='button';
    button.className='btn full';
    button.textContent='Переместить на склад';
    button.onclick=()=>window.returnArrivalToWarehouse(key);
    remove.after(button);
  }
  return result;
};

purchaseSortChanged=function(){
  const value=document.getElementById('purchaseSort')?.value;
  purchaseSortMode=['date','stage','arrival'].includes(value)?value:'date';
  purchasePage=1;
  renderPurchases({listOnly:true});
};

sortPurchaseGroups=function(groups){
  const direction=purchaseSortDirection==='asc'?1:-1,workflow=purchaseWorkflow();
  return [...groups].sort((a,b)=>{
    if(purchaseSortMode==='stage'){
      const ai=workflow.findIndex(x=>x.id===purchaseWorkflowStage(a.rows[0]));
      const bi=workflow.findIndex(x=>x.id===purchaseWorkflowStage(b.rows[0]));
      const stage=(ai-bi)*direction;
      if(stage)return stage;
    }
    if(purchaseSortMode==='arrival'){
      const ad=Number(a.receivedAt||a.warehouseReceivedAt)||0;
      const bd=Number(b.receivedAt||b.warehouseReceivedAt)||0;
      const arrival=(ad-bd)*direction;
      if(arrival)return arrival;
    }
    const ad=Number(a.orderedAt)||0,bd=Number(b.orderedAt)||0;
    return (ad-bd)*direction;
  });
};

if(typeof inventoryForm==='function'){
  const baseInventoryForm=inventoryForm,baseSizeForm=sizeInventoryForm,baseSync=syncInventoryFields,baseCount=applyInventoryCount,baseSave=doInventory;
  const editableMovement=movementIsStockAdjustment;
  let countScope='sale',loadedCount=null,loadedCorrection=null;
  function warehouseCountLots(p){
    return (state.purchases||[]).filter(lot=>String(lot.productId)===String(p.id)&&purchaseWarehouseQty(lot)>0)
      .sort((a,b)=>Number(a.warehouseReceivedAt||a.date||0)-Number(b.warehouseReceivedAt||b.date||0));
  }
  function reservedWarehouseLots(){
    const lots=new Map();
    for(const r of state.reservations||[]){
      if(r.active!==true||r.source!=='FBO')continue;
      for(const entry of r.warehouseLots||[]){
        const key=String(entry.purchaseId);
        lots.set(key,(lots.get(key)||0)+(Number(entry.qty)||0));
      }
    }
    return lots;
  }
  function warehouseCountFields(p){
    const lots=warehouseCountLots(p),reservedLots=reservedWarehouseLots();
    const total=lots.reduce((n,lot)=>n+purchaseWarehouseQty(lot),0);
    const reserved=lots.reduce((n,lot)=>n+(reservedLots.get(String(lot.id))||0),0);
    const cost=total?lots.reduce((n,lot)=>n+purchaseWarehouseQty(lot)*purchaseDisplayUnitCost(lot),0)/total:Number(p.cost)||0;
    return {total,reserved,cost:Math.round(Math.max(0,cost)*100)/100};
  }
  function scopeField(){
    return '<div class="field"><label for="inventoryCountScope">Где пересчитать</label><select id="inventoryCountScope" onchange="changeInventoryCountScope(this.value)"><option value="sale" '+(countScope==='sale'?'selected':'')+'>В продаже</option><option value="at_warehouse" '+(countScope==='at_warehouse'?'selected':'')+'>На складе</option></select></div>';
  }
  function warehouseCountSignature(p){
    const lots=warehouseCountLots(p),reservedLots=reservedWarehouseLots();
    return JSON.stringify(lots.map(lot=>[lot.id,purchaseWarehouseQty(lot),reservedLots.get(String(lot.id))||0,purchaseDisplayUnitCost(lot)]));
  }
  function applyWarehouseCount(p,actual,unit,correctsMovementId='',voidsMovementId=''){
    const {total,reserved}=warehouseCountFields(p),delta=actual-total;
    if(!delta){window.recordWarehouseCountMatch?.(p,actual);return;}
    if(delta<0&&actual<reserved)throw Error('На складе зарезервировано для FBO '+reserved+' шт. Сначала освободите резерв для недостающего товара.');
    if(!Number.isFinite(actual*unit))throw Error('Проверьте себестоимость.');
    const used=[],now=Date.now();
    if(delta<0){
      let need=-delta;
      const reservedLots=reservedWarehouseLots();
      for(const lot of warehouseCountLots(p)){
        const qty=Math.min(need,Math.max(0,purchaseWarehouseQty(lot)-(reservedLots.get(String(lot.id))||0)));
        if(qty>0){used.push({lot,qty});need-=qty;}
        if(!need)break;
      }
      if(need)throw Error('Складские партии изменились. Откройте инвентаризацию заново.');
    }
    const movement=log('инвентаризация',p.id,delta,'На складе · было '+total+', стало '+actual+' шт.'+(voidsMovementId?' · отмена инвентаризации':correctsMovementId?' · исправление предыдущей инвентаризации':''));
    movement.stockScope='at_warehouse';if(correctsMovementId)movement.correctsMovementId=correctsMovementId;if(voidsMovementId)movement.voidsMovementId=voidsMovementId;movement.countProductName=String(p.name||'')+(p.variantLabel?' · '+String(p.variantLabel):'');
    if(delta>0){
      const lot={id:id(),productId:p.id,status:'at_warehouse',qty:delta,remainingQty:0,
        unitCost:unit,landedUnitCost:unit,buyTotal:unit*delta,delivery:0,date:now,warehouseReceivedAt:now,
        batch:'Инвентаризация · на складе',inventoryAdjustment:true,adjustmentMovementId:movement.id};
      state.purchases.unshift(lot);
      movement.warehouseLots=[{purchaseId:String(lot.id),qty:delta,unitCost:unit}];
    }else{
      movement.warehouseLots=used.map(({lot,qty})=>{
        lot.warehouseWrittenOffQty=(Number(lot.warehouseWrittenOffQty)||0)+qty;
        return {purchaseId:String(lot.id),qty,unitCost:purchaseDisplayUnitCost(lot)};
      });
    }
    captureMovementBalance(movement,actual,'at_warehouse');
  }
  movementIsStockAdjustment=function(m){return m?.stockScope!=='at_warehouse'&&editableMovement(m);};
  // Warehouse write-offs are immutable because their exact FIFO lot allocations
  // are part of the audit trail. Correct the current warehouse quantity by a
  // new inventory movement instead of changing a historical lot or sale stock.
  window.canCorrectWarehouseMovement=function(m){
    const product=m&&prod(m.productId);
    return m?.type==='инвентаризация'&&m.stockScope==='at_warehouse'&&Number(m.qty)!==0&&!!product&&!isBundleProduct(product)&&!m.voidsMovementId&&!(state.movements||[]).some(row=>String(row.voidsMovementId||'')===String(m.id));
  };
  window.openWarehouseMovementCorrection=function(encodedId){
    if(!requireWarehouseEditReady())return;
    const movementId=decodeURIComponent(String(encodedId||'')),m=(state.movements||[]).find(x=>String(x.id)===movementId);
    if(!window.canCorrectWarehouseMovement(m))return alert('Складская инвентаризация не найдена.');
    const p=prod(m.productId),f=warehouseCountFields(p),allocations=Array.isArray(m.warehouseLots)?m.warehouseLots:[],
      originalQty=allocations.reduce((sum,x)=>sum+Math.max(0,Number(x.qty)||0),0),
      originalCost=originalQty?allocations.reduce((sum,x)=>sum+Math.max(0,Number(x.qty)||0)*Math.max(0,Number(x.unitCost)||0),0)/originalQty:f.cost;
    loadedCorrection={movementId,productId:p.id,signature:warehouseCountSignature(p),movementQty:Number(m.qty)};
    const title=Number(m.qty)<0?'Исправить списание':'Исправить инвентаризацию';
    showSheet('<h3>'+title+'</h3><div class="field"><label>Товар</label><input value="'+esc(p.name)+'" disabled></div>'+
      '<div class="link-note">Исходная операция: '+(Number(m.qty)>0?'+':'')+Number(m.qty)+' шт. · '+esc(new Date(Number(m.date)).toLocaleString('ru-RU'))+'<br>Сейчас на складе: <b>'+f.total+' шт.</b> · резерв FBO: '+f.reserved+' шт.<br>Укажи фактический остаток именно на складе. В продаже ничего не изменится. Исходная запись сохранится, исправление появится отдельно.</div>'+
      '<div class="field"><label>Фактический остаток на складе, шт.</label><input id="warehouseCorrectionQty" type="number" min="0" step="1" value="'+f.total+'"></div>'+
      '<div class="field"><label>Себестоимость восстановленных единиц, ₸/шт.</label><input id="warehouseCorrectionCost" type="number" min="0" step="0.01" value="'+Math.round(originalCost*100)/100+'"></div>'+
      '<button type="button" class="btn dark full" onclick="saveWarehouseMovementCorrection()">Сохранить исправление</button><button type="button" class="btn danger full" onclick="deleteWarehouseMovementCorrection()">Удалить запись</button>');
  };
  // Cancel the entry and its entire quantity, keeping an immutable inverse
  // movement for the server's audit. A positive inventory can only be undone
  // from its own unused, unreserved lot (never from another purchase).
  window.deleteWarehouseMovementCorrection=function(){
    if(!requireWarehouseEditReady())return;
    const draft=loadedCorrection,m=draft&&(state.movements||[]).find(x=>String(x.id)===draft.movementId);
    if(!draft||!window.canCorrectWarehouseMovement(m)||String(m.productId)!==String(draft.productId)||Number(m.qty)!==draft.movementQty)return alert('Операция изменилась. Откройте исправление заново.');
    const p=prod(draft.productId),rows=state.movements||[],qty=Number(m.qty),balance=warehouseCountFields(p);
    if(typeof warehouseLastCloudSnapshot!=='undefined'&&warehouseLastCloudSnapshot&&!warehouseLastCloudSnapshot.movements?.some(x=>String(x.id)===draft.movementId))return alert('Дождитесь сохранения исходной записи.');
    if(draft.signature!==warehouseCountSignature(p))return alert('Склад изменился. Откройте исправление заново.');
    const cancelled=new Set(rows.map(row=>String(row.voidsMovementId||'')).filter(Boolean));
    if(rows.some(row=>row.stockScope==='at_warehouse'&&row.type==='инвентаризация'&&String(row.productId)===String(p.id)&&String(row.id)!==draft.movementId&&!row.voidsMovementId&&!cancelled.has(String(row.id))&&(Number(row.date)>Number(m.date)||String(row.correctsMovementId||'')===draft.movementId)))return alert('После этой записи была другая складская инвентаризация. Сначала исправьте или удалите более позднюю запись.');
    const allocations=Array.isArray(m.warehouseLots)?m.warehouseLots:[],total=allocations.reduce((sum,x)=>sum+Number(x.qty),0);
    if(!Number.isSafeInteger(qty)||!qty||total!==Math.abs(qty)||allocations.some(x=>!Number.isSafeInteger(Number(x.qty))||Number(x.qty)<=0||!Number.isFinite(Number(x.unitCost))||Number(x.unitCost)<0))return alert('Не удалось проверить исходные партии. Используйте исправление фактического остатка.');
    const next=balance.total-qty;
    let lot=null;
    if(qty>0){
      const entry=allocations[0];lot=(state.purchases||[]).find(x=>String(x.id)===String(entry?.purchaseId));
      if(allocations.length!==1||!lot||lot.status!=='at_warehouse'||!lot.inventoryAdjustment||String(lot.adjustmentMovementId)!==draft.movementId||String(lot.productId)!==String(p.id)||Number(lot.qty)!==qty||purchaseWarehouseQty(lot)!==qty||reservedWarehouseLots().get(String(lot.id))>0)return alert('Часть товара этой записи уже использована или зарезервирована. Удалять нельзя; исправьте фактический остаток.');
    }
    if(next<balance.reserved||!Number.isSafeInteger(next))return alert('После удаления остаток будет меньше резерва FBO.');
    if(!confirm('Удалить запись и отменить её влияние на склад? Остаток: '+balance.total+' → '+next+' шт. Остаток в продаже не изменится.'))return;
    if(qty>0){
      const inverse=log('инвентаризация',p.id,-qty,'На складе · было '+balance.total+', стало '+next+' шт. · отмена инвентаризации');
      inverse.stockScope='at_warehouse';inverse.voidsMovementId=draft.movementId;inverse.countProductName=String(p.name||'');
      inverse.warehouseLots=[{purchaseId:String(lot.id),qty,unitCost:Number(allocations[0].unitCost)}];
      lot.warehouseWrittenOffQty=(Number(lot.warehouseWrittenOffQty)||0)+qty;
      captureMovementBalance(inverse,next,'at_warehouse');
    }else{
      const cost=allocations.reduce((sum,x)=>sum+Number(x.qty)*Number(x.unitCost),0)/total;
      try{applyWarehouseCount(p,next,cost,'',draft.movementId);}catch(error){return alert(error.message);}
    }
    loadedCorrection=null;save();closeModal();render();
  };
  window.saveWarehouseMovementCorrection=function(){
    if(!requireWarehouseEditReady())return;
    const draft=loadedCorrection,m=draft&&(state.movements||[]).find(x=>String(x.id)===draft.movementId);
    if(!draft||!window.canCorrectWarehouseMovement(m)||String(m.productId)!==String(draft.productId)||Number(m.qty)!==draft.movementQty)return alert('Операция изменилась. Откройте исправление заново.');
    const p=prod(draft.productId),qty=document.getElementById('warehouseCorrectionQty')?.value,cost=document.getElementById('warehouseCorrectionCost')?.value,actual=Number(qty),unit=Number(cost);
    if(!String(qty??'').trim()||!Number.isSafeInteger(actual)||actual<0||!String(cost??'').trim()||!Number.isFinite(unit)||unit<0||!Number.isFinite(actual*unit))return alert('Укажите целый фактический остаток от 0 и себестоимость от 0.');
    if(draft.signature!==warehouseCountSignature(p))return alert('Склад изменился. Откройте исправление заново.');
    if(actual===warehouseCountFields(p).total){loadedCorrection=null;closeModal();return;}
    try{applyWarehouseCount(p,actual,unit,draft.movementId);}catch(error){return alert(error.message);}
    loadedCorrection=null;save();closeModal();render();
  };

  applyInventoryCount=function(p,actual,unit){
    if(document.getElementById('inventoryCountScope')?.value==='at_warehouse')return applyWarehouseCount(p,actual,unit);
    return baseCount(p,actual,unit);
  };
  sizeInventoryForm=function(groupId){
    const html=baseSizeForm(groupId).replace('</h3>','</h3>'+scopeField());
    if(countScope!=='at_warehouse')return html;
    const fields=sizeInventoryRows(groupId).map(warehouseCountFields);
    let i=0;
    return html.replace(/Учтено [\d.]+ · резерв [\d.]+/g,()=>{const f=fields[i++];return 'На складе '+f.total+' · резерв FBO '+f.reserved;})
      .replace(/(id="sizeInventoryQty(\d+)"[^>]*?value=")\d+/g,(_m,head,i)=>head+fields[i].total)
      .replace(/(id="sizeInventoryCost(\d+)"[^>]*?value=")[\d.]+/g,(_m,head,i)=>head+fields[i].cost)
      .replace(/<div class="link-note">.*?<\/div>/,'<div class="link-note">Укажите фактическое количество на складе, включая резерв FBO.</div>');
  };
  inventoryForm=function(pid,scope){
    const target=prod(pid),group=target?.kind==='variant-group'?target:prod(target?.variantGroupId);
    const selected=target&&!isBundleProduct(target)?target:stockProducts()[0];
    const rows=group?sizeInventoryRows(group.id):[selected].filter(Boolean);
    countScope=scope||((rows.some(p=>purchaseAtWarehouseQty(p.id)>0)&&rows.every(p=>!Number(p.stock)))?'at_warehouse':'sale');
    if(group)return sizeInventoryForm(group.id);
    const html=baseInventoryForm(pid).replace('</h3>','</h3>'+scopeField());
    if(countScope!=='at_warehouse'||!rows.length)return html;
    const p=rows[0],f=warehouseCountFields(p);
    loadedCount={productId:p.id,signature:warehouseCountSignature(p)};
    return html.replace(/(id="iq"[^>]*?value=")\d+/,(_m,head)=>head+f.total)
      .replace(/(id="icost"[^>]*?value=")[\d.]+/,(_m,head)=>head+f.cost)
      .replace(/<div id="inventoryReserveNote"[\s\S]*?<button/,'<div id="inventoryReserveNote" class="link-note">На складе учтено '+f.total+' шт. · резерв FBO '+f.reserved+' шт.</div><div class="link-note">Себестоимость применяется к новым складским единицам.</div><button');
  };
  window.changeInventoryCountScope=function(scope){
    if(document.getElementById('sizeInventoryStatus')&&(sizeInventorySession?.applied||sizeInventorySession?.busy)){
      const input=document.getElementById('inventoryCountScope');
      if(input)input.value=countScope;
      return;
    }
    const pid=document.getElementById('ip')?.value||sizeInventorySession?.groupId;
    if(pid)showSheet(inventoryForm(pid,scope));
  };
  syncInventoryFields=function(){
    if(document.getElementById('inventoryCountScope')?.value==='at_warehouse')return window.changeInventoryCountScope('at_warehouse');
    return baseSync();
  };
  doInventory=function(close=true){
    if(document.getElementById('inventoryCountScope')?.value!=='at_warehouse')return baseSave(close);
    if(!requireWarehouseEditReady())return;
    const p=prod(document.getElementById('ip')?.value);
    const qty=document.getElementById('iq')?.value,cost=document.getElementById('icost')?.value,actual=Number(qty),unit=Number(cost);
    if(!p||isBundleProduct(p)||!String(qty??'').trim()||!Number.isSafeInteger(actual)||actual<0||!String(cost??'').trim()||!Number.isFinite(unit)||unit<0||!Number.isFinite(actual*unit))return alert('Укажите целое количество от 0 и себестоимость от 0.');
    if(loadedCount?.productId!==p.id||loadedCount.signature!==warehouseCountSignature(p))return alert('Склад изменился. Откройте инвентаризацию заново.');
    try{applyWarehouseCount(p,actual,unit);}catch(error){return alert(error.message);}
    save();if(close){closeModal();render();}
  };
}

if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',installPurchaseArrivalSort,{once:true});
else installPurchaseArrivalSort();
window.addEventListener('load',installPurchaseArrivalSort,{once:true});
})();
