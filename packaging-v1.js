(function(){
'use strict';
const M=PackagingModel,el=id=>document.getElementById(id),e=v=>esc(String(v??''));
const arg=v=>"'"+encodeURIComponent(String(v)).replace(/'/g,'%27')+"'";
const decode=v=>decodeURIComponent(String(v||''));
const exactMoney=n=>Number(n).toLocaleString('ru-RU',{maximumFractionDigits:2})+' ₸';
let itemForm=null,recipeForm=null,groupForm=null,photoToken=0;
function packagingWarehouseChoice(p){return window.unifiedWarehouseEnabled&&!p?'<div class="field"><label>Склад учёта</label><select id="packWarehouse"><option value="main">Основной</option><option value="WB3" '+(typeof productWarehouseFilter!=='undefined'&&productWarehouseFilter==='inferno'?'selected':'')+'>Инферно</option></select></div>':'';}
function db(){return state.settings?.packagingV1||{items:[],movements:[]}}
function item(id){return M.catalog(state).find(p=>p.id===id)}
function sig(value){return JSON.stringify(value??null)}
function write(items,movements=db().movements||[]){state.settings.packagingV1={...db(),items,movements};save();window.renderPackagingAlerts?.();window.paintPackagingBell?.()}
function error(fn){try{return fn()}catch(err){alert(err.message||String(err))}}
function back(){return '<button type="button" class="btn" onclick="openPackagingCatalog()">‹ Упаковка</button>'}
function image(p){return p.photo?'<img class="pack-photo" src="'+e(p.photo)+'" alt="" loading="lazy">':'<span class="pack-photo pack-placeholder" aria-hidden="true">□</span>'}
window.openPackagingCatalog=function(){
 showSheet('<div class="row"><h3 class="grow">Упаковка</h3><button type="button" class="btn dark" onclick="editPackagingItem()">+ Добавить</button></div><input class="search" id="packSearch" placeholder="Поиск упаковки" oninput="renderPackagingCatalog()"><div id="packCatalogRows" class="list" style="margin-top:12px"></div>');renderPackagingCatalog();
};
window.renderPackagingCatalog=function(){
 const target=el('packCatalogRows');if(!target)return;
 // Packaging belongs to accounting warehouses, not selected marketplace cabinets.
 const query=(el('packSearch')?.value||'').trim().toLocaleLowerCase('ru'),all=M.catalog(state).slice().sort((a,b)=>a.name.localeCompare(b.name,'ru'));
 target.innerHTML=all.filter(p=>p.name.toLocaleLowerCase('ru').includes(query)).map(p=>'<button type="button" class="item pack-list-row" onclick="openPackagingItem('+arg(p.id)+')">'+image(p)+'<span class="grow"><b>'+e(p.name)+'</b><span class="muted pack-line">'+fmt(p.unitCost)+' / шт.'+e(warehouseLabel(p))+'</span></span><span class="right"><b>'+e(p.stock)+' шт.</b><span class="muted pack-line">Открыть ›</span></span></button>').join('')||'<div class="empty">'+(all.length?'Ничего не найдено':typeof warehouseEditReady==='function'&&!warehouseEditReady()?'Загружаем упаковку…':'В справочнике нет упаковок')+'</div>';
};
window.refreshOpenPackagingCatalog=function(){if(el('packSearch')&&el('packCatalogRows')&&el('modal')?.classList.contains('open'))window.renderPackagingCatalog()};
function photoField(value){return '<div class="field"><label>Фото</label><input id="packPhoto" value="'+e(value)+'" placeholder="Ссылка на фото"><input type="file" accept="image/*" aria-label="Загрузить фото" style="margin-top:8px" onchange="loadPackagingPhoto(this)"><div id="packPhotoStatus" class="muted" role="status"></div></div>'}
window.loadPackagingPhoto=async function(input){
 const file=input.files?.[0];if(!file)return;const token=++photoToken,target=el('packPhoto');
 if(!file.type.startsWith('image/')||file.size>20000000)return alert('Выберите изображение до 20 МБ.');
 el('packPhotoStatus').textContent='Подготавливаю фото…';
 try{const bitmap=await createImageBitmap(file),scale=Math.min(1,480/Math.max(bitmap.width,bitmap.height)),canvas=document.createElement('canvas');canvas.width=Math.max(1,Math.round(bitmap.width*scale));canvas.height=Math.max(1,Math.round(bitmap.height*scale));canvas.getContext('2d').drawImage(bitmap,0,0,canvas.width,canvas.height);bitmap.close();const data=canvas.toDataURL('image/jpeg',.72);if(token!==photoToken||target!==el('packPhoto'))return;if(data.length>350000)throw Error('Фото слишком большое. Выберите другое.');target.value=data;el('packPhotoStatus').textContent='Фото готово. Сохраните изменения.'}catch(err){if(target===el('packPhoto')){el('packPhotoStatus').textContent='Не удалось загрузить фото';alert(err.message||'Выберите другое изображение.')}}
};
function reorderFields(p){return '<div class="two"><div class="field"><label>Напомнить за, дней</label><input id="packReorderDays" type="number" min="1" max="365" step="1" placeholder="Выкл." value="'+e(p?.reorderDays??'')+'"></div><div class="field"><label>Расход / день</label><input id="packReorderDaily" type="number" min="0.01" step="any" placeholder="Авто" value="'+e(p?.reorderDaily??'')+'"></div></div>'}
function readPhoto(){const photo=el('packPhoto').value.trim();if(photo&&(!/^https?:\/\//i.test(photo)&&!/^data:image\/(jpeg|png|webp);base64,/i.test(photo)||photo.length>350000))throw Error('Для фото используйте загрузку или ссылку http/https.');return photo}
window.editPackagingItem=function(encoded=''){
 if(!requireWarehouseEditReady())return;const p=item(decode(encoded));itemForm={id:p?.id||'',signature:sig(p)};photoToken++;
 showSheet(back()+'<h3>'+(p?'Редактировать упаковку':'Новая упаковка')+'</h3>'+packagingWarehouseChoice(p)+'<div class="field"><label>Название</label><input id="packName" maxlength="120" value="'+e(p?.name)+'" placeholder="Например: Коробочка для кольца"></div>'+photoField(p?.photo||'')+reorderFields(p)+(p?'':'<div class="two"><div class="field"><label>Начальный остаток, шт.</label><input id="packInitialStock" type="number" min="0" step="1" value="0"></div><div class="field"><label>Стоимость 1 шт., ₸</label><input id="packInitialCost" type="number" min="0" step="0.01" value="0"></div></div>')+'<button type="button" class="btn dark full" onclick="savePackagingItem()">Сохранить</button>');
};
window.savePackagingItem=function(){error(()=>{
 if(!requireWarehouseEditReady()||!itemForm)return;const old=item(itemForm.id);if(sig(old)!==itemForm.signature)throw Error('Упаковка изменилась на другом устройстве. Откройте её заново.');
 const name=el('packName').value.trim(),photo=readPhoto();if(!name||name.length>120)throw Error('Введите название упаковки.');
 if(M.catalog(state).some(p=>p.id!==old?.id&&(!window.unifiedWarehouseEnabled||String(p.id).startsWith('inferno:')===Boolean(String(old?.id||'').startsWith('inferno:')||!old&&el('packWarehouse')?.value==='WB3'))&&p.name.trim().toLocaleLowerCase('ru')===name.toLocaleLowerCase('ru')))throw Error('Упаковка с таким названием уже есть.');
 if(el('packReorderDays').validity?.badInput||el('packReorderDaily').validity?.badInput)throw Error('Проверьте настройки запаса.');
 const config=M.reorderSettings(el('packReorderDays').value,el('packReorderDaily').value);
 const now=Date.now(),p={...(old||{}),...config,id:old?.id||((window.unifiedWarehouseEnabled&&el('packWarehouse')?.value==='WB3'?'inferno:':'')+id()),name,photo,updatedAt:now};if((old?.reorderDays??null)!==config.reorderDays||(old?.reorderDaily??null)!==config.reorderDaily)delete p.reorderAck;let movements=db().movements||[];
 if(!old){const stock=Number(el('packInitialStock').value),cost=Number(el('packInitialCost').value);if(!Number.isSafeInteger(stock)||stock<0||stock>100000000||!Number.isFinite(cost)||cost<0||cost>1e9)throw Error('Проверьте остаток и стоимость.');p.stock=stock;p.unitCost=cost;p.createdAt=now;movements=[...movements,{id:id(),packagingId:p.id,type:'initial',qty:stock,before:0,after:stock,unitCost:cost,date:now,note:'Начальный остаток'}]}
 write([...M.catalog(state).filter(x=>x.id!==p.id),p],movements);itemForm=null;openPackagingItem(encodeURIComponent(p.id));
})};
window.openPackagingItem=function(encoded){
 const p=item(decode(encoded));if(!p)return openPackagingCatalog();
 const direct=(state.products||[]).filter(x=>Array.isArray(x.packagingRecipe)&&x.packagingRecipe.some(r=>r.packagingId===p.id));
 const forecast=M.reorderRows(state).find(r=>r.p.id===p.id);
 const history=(db().movements||[]).filter(x=>x.packagingId===p.id).slice().reverse().slice(0,30),labels={receipt:'Приход',inventory:'Инвентаризация',writeoff:'Списание',initial:'Начальный остаток'};
 showSheet(back()+'<div class="row" style="margin-top:12px">'+image(p)+'<h3 class="grow">'+e(p.name)+e(warehouseLabel(p))+'</h3></div><div class="item row"><div class="grow"><div class="muted">Остаток</div><div class="num">'+e(p.stock)+' шт.</div></div><div class="right"><div class="muted">Средняя стоимость</div><b>'+fmt(p.unitCost)+' / шт.</b></div></div><div class="pack-actions"><button class="btn dark" onclick="openPackagingAdjustment('+arg(p.id)+',\'receipt\')">+ Приход</button><button class="btn" onclick="openPackagingAdjustment('+arg(p.id)+',\'writeoff\')">Списать</button><button class="btn" onclick="openPackagingAdjustment('+arg(p.id)+',\'inventory\')">Пересчитать</button></div><button class="btn full" onclick="editPackagingItem('+arg(p.id)+')">Настройки</button>'+(forecast?.days?'<div class="item">'+forecastText(forecast)+'</div>':'')+(direct.length?'<div class="item" style="margin-top:10px"><b>Назначена товарам</b>'+direct.map(x=>'<button class="btn full" onclick="openProduct(decodeURIComponent('+arg(x.id)+'))">'+e(x.name)+'</button>').join('')+'</div>':'')+'<h3 style="margin-top:16px">Последние операции</h3>'+history.map(m=>'<div class="item"><div class="row"><b class="grow">'+e(labels[m.type]||m.type)+'</b><b>'+(m.qty>0?'+':'')+e(m.qty)+' шт.</b></div><div class="muted">'+e(new Date(m.date).toLocaleString('ru-RU',{timeZone:'Asia/Almaty'}))+' · остаток '+e(m.after)+' шт.</div>'+(m.type==='receipt'&&m.buyTotal!==undefined?'<div class="muted">Закупка: '+exactMoney(m.buyTotal)+' · доставка: '+exactMoney(m.delivery||0)+'<br>Всего: '+exactMoney(m.totalCost)+' · '+exactMoney(m.unitCost)+' / шт.</div>':'')+(m.note?'<div>'+e(m.note)+'</div>':'')+'</div>').join(''));
};
function forecastText(r){
 const fmtN=n=>Number(n).toLocaleString('ru-RU',{maximumFractionDigits:1});
 return '<b>'+ (r.low?'Закупить упаковку':'Запас упаковки')+'</b><div class="muted">'+(r.daysLeft===null?'Нет данных о расходе': 'Хватит на '+fmtN(r.daysLeft)+' дн.')+' · порог '+e(r.days)+' дн.'+(r.daily? ' · '+fmtN(r.daily)+' шт./д.':'')+'</div>';
}
window.packagingAlertRows=function(){return M.reorderRows(state).filter(r=>r.low)};
function warehouseLabel(p){return window.unifiedWarehouseEnabled?(String(p.id).startsWith('inferno:')?' · Инферно':' · Основной'):''}
function alertRow(r,gate=false){return '<div class="item pack-alert-row"><div class="row"><div class="grow"><b>'+e(r.p.name)+'</b><div class="muted">'+e(r.stock)+' шт.'+warehouseLabel(r.p)+'</div>'+forecastText(r)+'</div>'+(gate?'': '<div class="pack-alert-actions"><button class="btn" onclick="openPackagingItem('+arg(r.p.id)+')">Открыть</button>'+(!r.acknowledged?'<button class="btn dark" onclick="ackPackagingAlert('+arg(r.p.id)+')">Ок</button>':'<span class="muted">Просмотрено</span>')+'</div>')+'</div></div>'}
let gateIds=[],gateSignature='';
window.packagingAlertPanel=function(){
 const alerts=window.packagingAlertRows();
 return '<label class="pack-block-toggle"><input type="checkbox" '+(state.settings.packagingAlertBlock===true?'checked':'')+' onchange="setPackagingAlertBlock(this.checked)"> Блокировать до подтверждения</label>'+(alerts.length?alerts.map(r=>alertRow(r)).join(''):'<div class="empty">Нет упаковки к закупке</div>')+'<button class="btn full" onclick="openPackagingCatalog()">Упаковка и настройки</button>';
};
window.setPackagingAlertBlock=function(enabled){
 if(!requireWarehouseEditReady()){window.openStockAlerts?.('packaging');return}
 state.settings.packagingAlertBlock=enabled===true;save();window.renderPackagingAlerts();window.paintPackagingBell?.();
};
function acknowledge(ids){
 if(!requireWarehouseEditReady())return false;
 const current=new Map(window.packagingAlertRows().filter(r=>!r.acknowledged).map(r=>[String(r.p.id),r]));
 const wanted=new Set(ids),now=Date.now();
 if(![...wanted].some(id=>current.has(id)))return true;
 write(M.catalog(state).map(p=>wanted.has(String(p.id))&&current.has(String(p.id))?{...p,reorderAck:{at:now,zero:Number(p.stock)===0},updatedAt:now}:p));
 return true;
}
window.ackPackagingAlert=function(encoded){if(acknowledge([decode(encoded)]))window.openStockAlerts?.('packaging')};
window.ackPackagingGate=function(){acknowledge(gateIds.slice());window.renderPackagingAlerts()};
window.renderPackagingAlerts=function(){
 const banner=el('packagingAlertBanner'),gate=el('packagingAlertGate');
 if(!banner&&!gate)return;
 const alerts=window.packagingAlertRows(),pending=alerts.filter(r=>!r.acknowledged);
 if(banner){banner.hidden=!alerts.length;const count=el('packagingAlertCount');if(count)count.textContent=String(alerts.length)}
 if(!gate)return;
 const shouldBlock=state.settings.packagingAlertBlock===true&&pending.length>0&&typeof warehouseEditReady==='function'&&warehouseEditReady();
 if(!shouldBlock){if(gate.open)gate.close();gateIds=[];gateSignature='';return}
 // Do not interrupt an in-flight editor or other existing blocking dialog.
 if(!gate.open&&(el('modal')?.classList.contains('open')||document.querySelector('dialog[open]:not(#packagingAlertGate)')))return;
 const content=el('packagingGateRows'),signature=JSON.stringify(pending.map(r=>[r.p.id,r.stock,r.days,r.daysLeft]));
 if(signature!==gateSignature){gateIds=pending.map(r=>String(r.p.id));gateSignature=signature;if(content)content.innerHTML=pending.map(r=>alertRow(r,true)).join('')}
 if(!gate.open){gate.addEventListener('cancel',preventGateCancel,{once:false});gate.showModal()}
};
function preventGateCancel(event){event.preventDefault()}
window.openPackagingAdjustment=function(encoded,type){
 if(!requireWarehouseEditReady())return;const p=item(decode(encoded));if(!p)return;itemForm={id:p.id,signature:sig(p),type};
 const title={receipt:'Приход упаковки',writeoff:'Списание упаковки',inventory:'Пересчитать упаковку'}[type];if(!title)return;
 showSheet('<h3>'+title+'</h3><div class="item"><b>'+e(p.name)+'</b><div class="muted">Сейчас: '+e(p.stock)+' шт.</div></div><div class="field"><label>'+(type==='inventory'?'Фактически осталось, шт.':'Количество, шт.')+'</label><input id="packAdjustQty" oninput="updatePackagingReceiptCalculator()" type="number" step="1" min="'+(type==='inventory'?0:1)+'" value="'+(type==='inventory'?p.stock:1)+'"></div>'+(type==='receipt'?'<div class="field"><label>Сумма закупки, ₸</label><input id="packAdjustBuyTotal" type="number" inputmode="decimal" min="0" step="0.01" placeholder="За всё количество" oninput="updatePackagingReceiptCalculator()"></div><div class="field"><label>Доставка, ₸</label><input id="packAdjustDelivery" type="number" inputmode="decimal" min="0" step="0.01" value="0" oninput="updatePackagingReceiptCalculator()"></div><div id="packReceiptCalc" class="link-note" aria-live="polite">Укажите количество и общую сумму закупки. Доставка войдёт в себестоимость.</div>':'')+'<div class="field"><label>Комментарий</label><input id="packAdjustNote" maxlength="300" placeholder="Необязательно"></div><button class="btn dark full" onclick="savePackagingAdjustment()">Сохранить</button><button class="btn full" onclick="openPackagingItem('+arg(p.id)+')">Отмена</button>');
};
window.updatePackagingReceiptCalculator=function(){const target=el('packReceiptCalc');if(!target)return;try{const r=M.receiptCosts(el('packAdjustQty').value,el('packAdjustBuyTotal').value,el('packAdjustDelivery').value);target.innerHTML='Всего с доставкой: <b>'+exactMoney(r.totalCost)+'</b><br>Себестоимость 1 шт.: <b>'+exactMoney(r.unitCost)+'</b>'}catch(err){target.textContent=err.message}};
window.savePackagingAdjustment=function(){error(()=>{
 if(!requireWarehouseEditReady()||!itemForm)return;const p=item(itemForm.id);if(!p||sig(p)!==itemForm.signature)throw Error('Остаток изменился. Откройте упаковку заново.');
 const input={type:itemForm.type,qty:el('packAdjustQty').value,note:el('packAdjustNote').value};if(itemForm.type==='receipt'){input.buyTotal=el('packAdjustBuyTotal').value;input.delivery=el('packAdjustDelivery').value}const result=M.adjust(p,input,Date.now(),id());
 write(M.catalog(state).map(x=>x.id===p.id?result.item:x),[...(db().movements||[]),result.movement]);itemForm=null;openPackagingItem(encodeURIComponent(p.id));
})};
window.packagingProductBlock=function(p){
 const recipe=M.recipe(state,p),parent=(state.products||[]).find(x=>String(x.id)===String(p.variantGroupId||'')),inherited=parent&&!Array.isArray(p.packagingRecipe),cost=M.costs(state,p);
 return '<div class="item" style="margin-top:10px"><div class="row"><b class="grow">Упаковка</b><button type="button" class="btn" onclick="openProductPackaging('+arg(p.id)+')">Настроить</button></div>'+(inherited?'<div class="muted">Общая для всех размеров</div>':'')+(recipe.length?recipe.map(r=>{const pack=item(r.packagingId);return '<div class="row" style="margin-top:9px"><span class="grow">'+e(pack?.name||'Упаковка не найдена')+'<span class="muted pack-line">'+(r.scope==='order'?'на заказ':'на 1 товар')+'</span></span><b>× '+e(r.qty)+'</b></div>'}).join('')+'<div class="muted" style="margin-top:10px">Стоимость: '+fmt(cost.item)+' / товар'+(cost.order?' + '+fmt(cost.order)+' / заказ':'')+'</div>':'<div class="muted" style="margin-top:8px">Пока не назначена</div>')+(parent?'<button type="button" class="btn full" style="margin-top:8px" onclick="openVariantGroupEditor('+arg(parent.id)+')">Общая карточка всех размеров ›</button>':'')+'</div>';
};
window.openProductPackaging=function(encoded){
 if(!requireWarehouseEditReady())return;const p=prod(decode(encoded));if(!p)return;recipeForm={id:p.id,signature:sig(p.packagingRecipe),parentSignature:sig(M.recipe(state,p)),childrenSignature:sig(state.products.filter(x=>String(x.variantGroupId||'')===String(p.id)).map(x=>[x.id,x.packagingRecipe])),rows:structuredClone(M.recipe(state,p))};renderRecipeEditor();
};
function renderRecipeEditor(){
 if(!recipeForm)return;const p=prod(recipeForm.id);if(!p)return;const all=M.catalog(state).filter(item=>!window.unifiedWarehouseEnabled||String(item.id).startsWith('inferno:')===String(p.id).startsWith('inferno:')).slice().sort((a,b)=>a.name.localeCompare(b.name,'ru'));
 const rows=recipeForm.rows.map((r,index)=>'<div class="item pack-recipe-row"><div class="row"><select class="grow" aria-label="Вид упаковки" onchange="changePackagingRow('+index+',\'packagingId\',this.value)"><option value="">Выберите упаковку</option>'+all.map(x=>'<option value="'+e(x.id)+'"'+(r.packagingId===x.id?' selected':'')+'>'+e(x.name)+'</option>').join('')+'</select><button type="button" class="btn" aria-label="Убрать упаковку" onclick="removePackagingRow('+index+')">×</button></div><div class="row" style="margin-top:8px"><input style="width:90px;min-width:0" aria-label="Количество" type="number" min="1" step="1" value="'+e(r.qty)+'" oninput="changePackagingRow('+index+',\'qty\',this.value)"><select class="grow" aria-label="Расход" onchange="changePackagingRow('+index+',\'scope\',this.value)"><option value="item"'+(r.scope!=='order'?' selected':'')+'>На каждый товар</option><option value="order"'+(r.scope==='order'?' selected':'')+'>На весь заказ</option></select></div></div>').join('');
 showSheet('<h3>Упаковка товара</h3><div class="muted" style="margin-bottom:12px">'+e(p.name)+'</div>'+(!all.length?'<div class="empty">Сначала создайте коробочки или пакеты.</div><button class="btn full" onclick="editPackagingItem()">+ Создать упаковку</button>':rows+'<button type="button" class="btn full" onclick="addPackagingRow()">+ Добавить упаковку</button>')+(p.kind==='variant-group'?'<div class="link-note">Общая упаковка применяется ко всем размерам без индивидуальной настройки.</div><label class="pack-check"><input id="packReplaceOverrides" type="checkbox">Заменить также индивидуальную упаковку всех размеров</label>':'')+'<button type="button" class="btn dark full" style="margin-top:12px" onclick="saveProductPackaging()">Сохранить</button>'+(p.variantGroupId?'<button type="button" class="btn full" onclick="inheritProductPackaging()">Использовать общую упаковку размеров</button>':'')+'<div class="link-note">В этой версии состав и стоимость упаковки сохраняются в карточке. Приход и списание упаковки ведутся вручную в разделе «Упаковка».</div>');
}
window.changePackagingRow=function(index,key,value){if(recipeForm?.rows[index]&&['packagingId','qty','scope'].includes(key))recipeForm.rows[index][key]=value};
window.addPackagingRow=function(){if(!recipeForm)return;if(recipeForm.rows.length>=30)return alert('Не больше 30 видов упаковки.');recipeForm.rows.push({packagingId:'',qty:1,scope:'item'});renderRecipeEditor()};
window.removePackagingRow=function(index){recipeForm?.rows.splice(index,1);renderRecipeEditor()};
function currentRecipeProduct(){const p=prod(recipeForm?.id);if(!p||sig(p.packagingRecipe)!==recipeForm.signature||sig(M.recipe(state,p))!==recipeForm.parentSignature)throw Error('Упаковка товара изменилась. Откройте настройку заново.');return p}
window.saveProductPackaging=function(){error(()=>{
 if(!requireWarehouseEditReady()||!recipeForm)return;const p=currentRecipeProduct(),recipe=M.validateRecipe(state,recipeForm.rows),replace=el('packReplaceOverrides')?.checked;
 if(replace&&sig(state.products.filter(x=>String(x.variantGroupId||'')===String(p.id)).map(x=>[x.id,x.packagingRecipe]))!==recipeForm.childrenSignature)throw Error('Индивидуальная упаковка размеров изменилась. Откройте настройку заново.');
 p.packagingRecipe=recipe;
 if(p.kind==='variant-group'&&replace)for(const child of state.products.filter(x=>String(x.variantGroupId||'')===String(p.id)))delete child.packagingRecipe;
 save();recipeForm=null;openProduct(p.id);
})};
window.inheritProductPackaging=function(){error(()=>{if(!requireWarehouseEditReady()||!recipeForm)return;const p=currentRecipeProduct();if(!p.variantGroupId)return;delete p.packagingRecipe;save();recipeForm=null;openProduct(p.id)})};
window.openVariantGroupEditor=function(encoded){
 if(!requireWarehouseEditReady())return;const p=prod(decode(encoded));if(p?.kind!=='variant-group')return;groupForm={id:p.id,signature:sig([p,...state.products.filter(x=>String(x.variantGroupId||'')===String(p.id))])};photoToken++;
 const count=state.products.filter(x=>String(x.variantGroupId||'')===String(p.id)).length;
 showSheet('<h3>Общая карточка</h3><div class="muted">'+count+' размеров</div><div class="field"><label>Общее название</label><input id="packGroupName" maxlength="200" value="'+e(p.name)+'"></div>'+categoryPickerHtml('packGroupCategory','packGroupNewCategory',p.category||'')+photoField(p.photo||'')+'<label class="pack-check"><input id="packRenameChildren" type="checkbox">Обновить названия всех размеров, сохранив размер</label><label class="pack-check"><input id="packShareDetails" type="checkbox" checked>Применить фото и категорию ко всем размерам</label><button type="button" class="btn dark full" style="margin-top:12px" onclick="saveVariantGroupEditor()">Сохранить общую карточку</button><button type="button" class="btn full" onclick="openProductPackaging('+arg(p.id)+')">Настроить общую упаковку</button>');
};
window.saveVariantGroupEditor=function(){error(()=>{
 if(!requireWarehouseEditReady()||!groupForm)return;const p=prod(groupForm.id),children=state.products.filter(x=>String(x.variantGroupId||'')===String(p?.id));if(!p||sig([p,...children])!==groupForm.signature)throw Error('Карточка или размеры изменились. Откройте редактирование заново.');
 const category=readCategoryPicker('packGroupCategory','packGroupNewCategory');
 if(el('packGroupCategory').value==='__new__'&&!category)throw Error('Введите название новой категории.');
 const updates=M.updateGroup(state,p.id,{name:el('packGroupName').value,category,photo:readPhoto(),renameChildren:el('packRenameChildren').checked,shareDetails:el('packShareDetails').checked}),map=new Map(updates.map(x=>[x.id,x]));state.products=state.products.map(x=>map.get(x.id)||x);rememberCategory(prod(p.id).category);save();render();groupForm=null;openProduct(p.id);
})};
})();
