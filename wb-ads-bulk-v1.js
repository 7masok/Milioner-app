(() => {
'use strict';
const style = document.createElement('style');
style.textContent = `
.wb-sections{display:flex;background:#e6ebee;padding:4px;border-radius:15px;margin:12px 0;gap:4px}
.wb-sections button{flex:1;border:none;background:transparent;color:#50606a;font-family:inherit;font-size:14px;font-weight:600;border-radius:12px;min-height:42px;min-width:0;padding:4px}
.wb-sections .wb-campaign-tab{flex:1;min-width:0;display:flex;align-items:center;border-radius:12px;color:#50606a}
.wb-sections .wb-campaign-tab.selected,.wb-sections>button[aria-pressed=true]{color:#07664b;background:white;box-shadow:0 1px 4px #1232}
.wb-sections .wb-campaign-tab button{color:inherit}
.wb-sections .wb-campaign-tab>button:first-child{white-space:nowrap;font-size:13px;padding-inline:3px}
.wb-sections .wb-campaign-search{flex:0 0 34px;display:grid;place-items:center;padding:0}
.wb-sections .wb-campaign-search[aria-expanded=true]{background:#e5f3ed;color:#07664b}
.wb-sections .wb-campaign-search svg{width:19px;height:19px;display:block}
.wb-sections b{margin-left:4px;background:#1049380d;padding:2px 7px;border-radius:10px;font-size:12px}
#adsWbPanel .ad-toolbar input{border:1px solid #dce3e4!important;border-radius:12px;background:white!important;color:#182521!important;box-shadow:none!important;padding:10px;min-height:44px}
#adsWbPanel .ad-toolbar input:focus{outline:2px solid #138459}
#adsWbPanel .ad-toolbar input::placeholder{color:#67727c!important}
#adsWbPanel .ad-summary-details{margin:4px 0}
#adsWbPanel .ad-filters{scrollbar-width:none}
#adsWbPanel .ad-filters::-webkit-scrollbar{display:none}
#adsWbPanel.wb-testing :is(.ad-toolbar,.wb-ad-filter-row){display:none!important}
#adsWbPanel.wb-testing .wb-ad-group{border-radius:18px;overflow:hidden;margin:12px 0;background:white}
#adsGroups .wb-test-note{padding:12px;margin:12px!important;border-radius:12px;background:#eff8f4;color:#205844;font-size:13px;line-height:1.55;overflow-wrap:anywhere}
#adsGroups .wb-test-note.warn{background:#fff6e6;color:#874809}
.wb-test-note progress{display:block;margin-top:10px;width:100%;height:7px;accent-color:#09865d}
.wb-testing .wb-ad-group>.ad-actions{margin:10px 12px}
.wb-testing .wb-ad-group>.ad-actions button{width:100%;color:#07664b;background:#eef8f4;border:none;min-height:42px}
.wb-past{display:block;text-align:left;width:100%;padding:14px;background:white;border:1px solid var(--line);border-radius:14px;margin:8px 0;font:inherit;color:inherit}

.wb-ad-bulk-form{display:grid;gap:7px;font-size:13px}
.wb-ad-bulk-form .wb-ad-bulk-options{display:grid;gap:5px 8px;grid-template-columns:repeat(2,minmax(0,1fr))}
.wb-ad-bulk-form .wb-ad-bulk-options label{display:grid;gap:3px;min-width:0;color:#53625d;font-size:12px}
.wb-ad-bulk-form :is(input:not([type=checkbox]),select){box-sizing:border-box;width:100%;min-width:0;height:36px;padding:5px 7px;border:1px solid #dae4df;background:#f7faf9;color:#18322a;border-radius:9px;font:inherit;appearance:auto}
.wb-ad-bulk-form input::placeholder{color:#7a8586}
.wb-ad-bulk-form .wb-ad-bulk-query{display:grid;grid-template-columns:minmax(0,.95fr) repeat(2,minmax(0,1fr));gap:5px;align-items:center;background:#f4f6f6;padding:7px;border-radius:10px}
.wb-ad-bulk-query>small{font-size:11px;text-align:center;color:#53625d}
.wb-ad-bulk-query>b{font-size:12px}
.wb-ad-bulk-query input{text-align:center}
.wb-ad-bulk-form .wb-ad-bulk-note{font-size:11px;color:#67727c;line-height:1.25;margin:0}
.wb-ad-bulk-form .wb-ad-bulk-list{max-height:36dvh;overflow:auto;margin:0}
.wb-ad-bulk-form .wb-ad-bulk-list label,.wb-ad-bulk-form .wb-ad-bulk-all{display:flex;align-items:center;gap:8px;padding:6px 2px;border-top:1px solid var(--line);font-size:13px;overflow-wrap:anywhere}
.wb-ad-bulk-form input[type=checkbox]{flex:none;width:17px;height:17px;margin:0;accent-color:#087355}
.wb-ad-bulk-form .wb-ad-bulk-list small{font-size:11px;line-height:1.2}
.wb-ad-bulk-form .wb-ad-bulk-apply{width:100%;margin:0;min-height:38px;padding:6px 9px;border-radius:10px;background:#078756;color:#fff;border:0;font-size:13px}
.wb-ad-bulk-form [data-bulk-error]:empty{display:none}
#adsWbPanel .wb-ad-filter-row{display:flex;align-items:center;gap:5px;margin:6px 0;min-width:0}
#adsWbPanel .wb-ad-filter-row .ad-filters{flex:1;min-width:0;margin:0}
#adsWbPanel .wb-ad-bulk-actions{flex:none;margin:0}
#adsWbPanel .wb-ad-bulk-actions[hidden]{display:none}
#adsWbPanel .wb-ad-bulk-actions>button{display:grid;place-items:center;width:34px;height:34px;min-height:34px;padding:0;margin:0;background:#e4f4ec;color:#08764e;border:1px solid #08764e;border-radius:9px}
#adsWbPanel .wb-ad-bulk-actions>button svg{width:19px;height:19px;display:block}
#adsWbPanel .wb-compact .ad-settings-grid{display:grid;grid-template-columns:minmax(0,1fr) minmax(110px,42%);gap:6px;align-items:center;padding:6px 0 0}
#adsWbPanel .wb-compact label:not([hidden]){display:flex;align-items:center;gap:5px;min-width:0;font-size:12px;min-height:36px;margin:0}
#adsWbPanel .wb-compact label:nth-child(odd){grid-column:1}
#adsWbPanel .wb-compact label:last-child{grid-column:1/-1;justify-content:space-between}
#adsWbPanel .wb-compact :is(input:not([type=checkbox]),select){box-sizing:border-box;min-width:0;width:100%;height:36px;border:1px solid #dae4df;background:#f7faf9;border-radius:9px;padding:4px 7px;font:inherit;color:#18322a}
#adsWbPanel .wb-compact label select{width:55%}
#adsWbPanel .wb-compact input[type=checkbox]{appearance:none;flex:none;width:32px;height:19px;padding:0;border:none;border-radius:14px;background:#c3ccca;margin:0 2px 0 0;cursor:pointer}
#adsWbPanel .wb-compact input[type=checkbox]:checked{background:#078756}
#adsWbPanel .wb-compact input[type=checkbox]:before{content:'';display:block;width:15px;height:15px;margin:2px;background:white;border-radius:50%}
#adsWbPanel .wb-compact input[type=checkbox]:checked:before{transform:translateX(13px)}
#adsWbPanel .wb-compact .btn.dark{flex:1;background:#078756;color:white;border:none}
#adsWbPanel .wb-compact .btn.danger{border:0;background:transparent}
#adsWbPanel .ad-card-body>.ad-actions{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:5px}
#adsWbPanel .ad-card-body .btn{margin:0;min-height:36px;padding:5px;font-size:12px;border-radius:10px}
#adsWbPanel.wb-testing .wb-ad-group-toggle:disabled{opacity:1;cursor:default;color:inherit}
#adsWbPanel.wb-testing .wb-ad-group>.ad-actions{display:flex;flex-wrap:nowrap;margin:6px 9px}
#adsWbPanel.wb-testing .wb-ad-group>.ad-actions button{flex:1;min-height:36px;padding:4px;font-size:12px}
#adsWbPanel.wb-testing .wb-test-note{margin:6px 9px!important;padding:9px;font-size:12px;line-height:1.4}
#adsWbPanel.wb-testing .wb-ad-group-body{padding:0 6px 5px;border:0}
#adsWbPanel .wb-ad-group-body>.ad-card{border-radius:11px}
`;
document.head.append(style);

window.openWbAdsBulkSettings=function(){
 const selected=adsMarket, campaigns=splitAds(adsDashboardData||{}).regular;
 if(selected==='Kaspi'||!campaigns.length)return;
 const name=selected==='WB'?'WB1':selected;
 const choices=campaigns.map(row=>{
  const id=Number(row.id),rule=row.rule||{};
  const limit=rule.enabled?wbAdsMoneyText(rule.dailyLimit):'без лимита';
  const time=rule.scheduleEnabled?esc(rule.startTime):'без расписания';
  return `<label><input type="checkbox" name="campaign" value="${id}"><span><b>${esc(row.name||('Кампания '+id))}</b><br><small class="muted">${limit} · ${time} · ${rule.lowStockMode==='pause'?'пауза при запасе < '+(rule.lowStockDays||5)+' дн.':'предупреждение при запасе < '+(rule.lowStockDays||5)+' дн.'}</small></span></label>`;
 }).join('');
 showSheet(`<h3 style="font-size:17px;margin:0 38px 10px 0">Массовые настройки · ${name}</h3><form class="wb-ad-bulk-form" data-market="${selected}" onsubmit="event.preventDefault();saveWbAdsBulkSettings(this)">
  <div class="wb-ad-bulk-options">
   <label>Лимит в день, ₸<input name="dailyLimit" type="number" min="0" step="1" inputmode="numeric" placeholder="—"></label>
   <label>Ежедневный запуск<select name="scheduleEnabled"><option value="">Без изменений</option><option value="on">Включить</option><option value="off">Выключить</option></select></label>
   <label>Запас, дней<input name="lowStockDays" type="number" min="1" max="365" step="1" inputmode="numeric" placeholder="—"></label>
   <label>Если запаса меньше<select name="lowStockMode"><option value="">Без изменений</option><option value="warn">Предупреждать</option><option value="pause">Ставить на паузу</option></select></label>
   <label>Запуск · Алматы<input name="startTime" type="time"></label>
   <label>Автоисключение<select name="queryAutoExclude"><option value="">Без изменений</option><option value="on">Включить</option><option value="off">Выключить</option></select></label>
  </div>
  <div class="wb-ad-bulk-query">
   <small></small><small>Каждые, пок.</small><small>Минимум, шт.</small>
   <b>Клики</b><input name="queryClickViews" aria-label="Показов для проверки кликов" type="number" inputmode="numeric" min="1" max="10000000" placeholder="—"><input name="queryMinClicks" aria-label="Минимум кликов" type="number" inputmode="numeric" min="0" max="10000000" placeholder="—">
   <b>Корзина</b><input name="queryCartViews" aria-label="Показов для проверки корзин" type="number" inputmode="numeric" min="1" max="10000000" placeholder="—"><input name="queryMinCarts" aria-label="Минимум корзин" type="number" inputmode="numeric" min="0" max="10000000" placeholder="—">
   <b>Иммунитет</b><input name="queryImmunity" aria-label="Показов после заказа" type="number" min="1" max="10000000" inputmode="numeric" placeholder="—"><span></span>
  </div>
  <p class="wb-ad-bulk-note">Пусто = без изменений. 0 отключает лимит или проверку кликов/корзин. Для старых процентных правил заполните все четыре порога.</p>
  <label class="wb-ad-bulk-all"><input type="checkbox" onchange="for(const input of this.form.querySelectorAll('[name=campaign]'))input.checked=this.checked"> Все кампании (${campaigns.length})</label>
  <div class="wb-ad-bulk-list" onchange="this.closest('form').querySelector('[data-bulk-error]').textContent=''">${choices}</div>
  <button class="btn wb-ad-bulk-apply" type="submit">Применить к выбранным</button>
  <div class="muted" data-bulk-error role="status"></div>
 </form>`);
};
window.saveWbAdsBulkSettings=async function(form){
 const selected=form.dataset.market,error=form.querySelector('[data-bulk-error]');
 if(selected!==adsMarket||form.dataset.saving)return;
 const values=new FormData(form),campaignIds=values.getAll('campaign').map(Number);
 const limit=String(values.get('dailyLimit')||'').trim(),startTime=values.get('startTime');
 const schedule=values.get('scheduleEnabled'),stock=values.get('lowStockMode'),stockDays=String(values.get('lowStockDays')||'').trim();
 const queryPatch={};
 for(const [key,name,min,label] of [['clickMinViews','queryClickViews',1,'Показы для кликов'],['minClicks','queryMinClicks',0,'Минимум кликов'],['minSamples','queryCartViews',1,'Показы для корзин'],['minCarts','queryMinCarts',0,'Минимум корзин'],['immunityViews','queryImmunity',1,'Иммунитет']]){
  const raw=String(values.get(name)??'').trim();if(!raw)continue;
  const value=Number(raw);if(!Number.isSafeInteger(value)||value<min||value>10000000){error.textContent=label+': целое число от '+min+' до 10 000 000.';return;}queryPatch[key]=value;
 }
 const auto=values.get('queryAutoExclude');
 if(auto)queryPatch.autoExclude=auto==='on';
 const hasQuery=Object.keys(queryPatch).length>0;
 if(!campaignIds.length||(!limit&&!startTime&&!schedule&&!stock&&!stockDays&&!hasQuery)){
  error.textContent=campaignIds.length?'Выберите настройки для изменения.':'Выберите кампании.';
  return;
 }
 const body={campaignIds};
 if(hasQuery)body.queryPatch=queryPatch;
 if(limit)body.dailyLimit=Number(limit);
 if(startTime)body.startTime=startTime;
 if(schedule)body.scheduleEnabled=schedule==='on';
 if(stock)body.lowStockMode=stock;
 if(stockDays){const days=Number(stockDays);if(!Number.isSafeInteger(days)||days<1||days>365){error.textContent='Запас: от 1 до 365 дней.';return;}body.lowStockDays=days;}
 if(queryPatch.autoExclude===true&&!confirm('Включить автоисключение для выбранных кампаний? Запросы ниже порогов будут исключаться автоматически.'))return;
 form.dataset.saving='1';
 const button=form.querySelector('button[type=submit]');
 button.disabled=true;
 error.textContent='Сохраняю…';
 try{
  await adsApi('/api/promotion/limits-bulk/'+selected,{method:'PUT',body:JSON.stringify(body)});
  if(form.isConnected)closeModal();
  if(selected===adsMarket)queueAdsRender();
 }catch(e){if(form.isConnected)error.textContent=adsErrorText(e.message);}
 finally{delete form.dataset.saving;button.disabled=false;}
};

function openCampaignName(row) {
 const selected=adsMarket;
 showSheet(`<h3>Название кампании в «Складе»</h3>
  <div class="muted">Текущее название · ${esc(row.name||'—')}</div>
  <form onsubmit="event.preventDefault();" data-wb-campaign-name>
   <div class="field"><label>Твоё название<input type="text" name="name" required maxlength="100" autocomplete="off"></label></div>
   <button class="btn dark" type="submit">Сохранить</button>
   <div role="status" data-name-status></div>
  </form>`);
 const form=document.querySelector('[data-wb-campaign-name]');
 if(!form)return;
 form.onsubmit=async event=>{
  event.preventDefault();
  if(form.dataset.saving||selected!==adsMarket)return;
  const name=new FormData(form).get('name').trim(),status=form.querySelector('[data-name-status]');
  if(!name){status.textContent='Укажи название.';return;}
  const button=form.querySelector('button[type=submit]');
  button.disabled=true;
  form.dataset.saving='1';
  try{
   await adsApi('/api/promotion/campaign-name/'+selected+'/'+Number(row.id),{method:'PUT',body:JSON.stringify({name})});
   if(form.isConnected)closeModal();
   if(selected===adsMarket)queueAdsRender();
  }catch(error){status.textContent=adsErrorText(error.message);}
  finally{delete form.dataset.saving;button.disabled=false;}
 };
}
let testMarket='',campaignSearchOpen=false;
function splitAds(data){
 const active=[],ordinary=[],history=[],ids=new Set();
 for(const group of data.groups||[]){
  const test=group.test;
  if(test?.enabled||test?.stopping){
   const selected=new Set((test.plan?.campaignIds||[]).map(Number));
   const participants=group.campaignIds.filter(id=>!selected.size||selected.has(Number(id)));
   participants.forEach(id=>ids.add(Number(id)));
   active.push({...group,campaignIds:participants});
   const rest=group.campaignIds.filter(id=>!ids.has(Number(id)));
   if(rest.length)ordinary.push({...group,campaignIds:rest,test:null});
  }else{
   ordinary.push({...group,test:null});
   if(test?.plan)history.push(group);
  }
 }
 const campaigns=data.campaigns||[];
 return {active,ordinary,history,regular:campaigns.filter(c=>!ids.has(Number(c.id))),testing:campaigns.filter(c=>ids.has(Number(c.id)))};
}
function compactTest(card,body,actions){
 body.hidden=false;
 const title=card.querySelector('.wb-ad-group-toggle');
 title.removeAttribute('onclick');
 title.removeAttribute('aria-expanded');
 title.disabled=true;
 title.querySelector('.ad-chevron').remove();
 const comparison=body.querySelector(':scope > details');
 if(comparison&&actions){
  const button=document.createElement('button');
  button.type='button';button.className='btn';button.textContent='Сравнить';
  button.onclick=()=>showSheet('<h3>Сравнение кампаний</h3>'+comparison.innerHTML);
  comparison.querySelector('summary').remove();
  comparison.remove();
  actions.append(button);
 }
}
function compactCampaign(detail){
 const settings=detail.querySelector('.ad-settings');
 const grid=settings.querySelector('.ad-settings-grid');
 const actions=detail.querySelector('.ad-actions');
 actions.querySelector('[onclick^="adsOpenSchedule"]')?.remove();
 const box=document.createElement('div');
 box.className='ad-settings wb-compact';
 settings.querySelector('summary').remove();
 box.append(...settings.childNodes);
 settings.replaceWith(box);
 const [schedule,time,limit,money,stockDays,stock]=grid.querySelectorAll('label');
 function pair(toggle,field,label,caption){
  const input=toggle.querySelector('input');
  toggle.lastChild.textContent=label;
  field.firstChild.textContent='';
  field.querySelector('input').setAttribute('aria-label',caption);
  const update=()=>{field.hidden=!input.checked;};
  input.addEventListener('change',update);
  update();
 }
 pair(schedule,time,'Запуск · Алматы','Время запуска по Алматы');
 pair(limit,money,'Лимит в день, ₸','Дневной лимит в тенге');
 stockDays.firstChild.textContent='Запас, дней';
 stock.firstChild.textContent='Если запаса меньше';
 grid.prepend(limit,money);
 const save=box.querySelector('.dark');
 save.textContent='Сохранить';
 box.querySelector('.ad-actions').prepend(save);
 const meta=detail.querySelector('.ad-meta');
 const stockList=detail.querySelector('.ad-stock');
 const extra=detail.querySelectorAll('.ad-meta')[1];
 const info=document.createElement('button');
 info.type='button';info.className='btn';info.textContent='Детали';
 info.onclick=()=>showSheet('<h3>Данные кампании</h3>'+extra.outerHTML+stockList.outerHTML);
 extra.remove();stockList.remove();
 actions.append(info);
 for(const warning of detail.querySelectorAll('.ad-warning')){
  const match=warning.textContent.match(/WB ограничил запросы.*?(\d{2})\.(\d{2})\.(\d{4})/);
  if(match&&match[3]+'-'+match[2]+'-'+match[1]<adsIsoDateOffset()){
   extra.append(document.createElement('br'),warning.textContent);
   warning.remove();
  }
 }
 if(meta&&!meta.textContent.trim())meta.remove();
}
function drawCampaignTabs(panel,regularCount,testCount,tests){
 const toolbar=panel.querySelector('#adsCampaignSearch'),input=toolbar.querySelector('input[type=search]');
 let nav=panel.querySelector('.wb-sections');
 if(!nav){
  nav=document.createElement('div');
  nav.className='wb-sections';
  panel.prepend(nav);
  nav.onclick=e=>{
   const button=e.target.closest('button');
   if(!button)return;
   if(button.value==='search'){
    const wasTesting=testMarket===adsMarket;
    campaignSearchOpen=wasTesting||!campaignSearchOpen;
    if(wasTesting){testMarket='';adsDashboardFilter='all';}
    if(!campaignSearchOpen){adsDashboardQuery='';input.value='';}
    drawAdsDashboard();
    if(campaignSearchOpen)input.focus();
    else nav.querySelector('.wb-campaign-search')?.focus();
    return;
   }
   testMarket=button.value==='tests'?adsMarket:'';
   campaignSearchOpen=false;
   adsDashboardFilter='all';
   adsDashboardQuery='';
   input.value='';
   drawAdsDashboard();
  };
 }
 const searchVisible=!tests&&campaignSearchOpen;
 toolbar.hidden=!searchVisible;
 nav.innerHTML='<div class="wb-campaign-tab'+(!tests?' selected':'')+'"><button type="button" value="campaigns" aria-pressed="'+!tests+'">Кампании <b>'+regularCount+'</b></button><button type="button" value="search" class="wb-campaign-search" aria-label="'+(searchVisible?'Закрыть поиск':'Найти кампанию')+'" aria-expanded="'+searchVisible+'" aria-controls="adsCampaignSearch"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><circle cx="10.5" cy="10.5" r="6.5"/><path d="m16 16 4.5 4.5"/></svg></button></div><button type="button" value="tests" aria-pressed="'+tests+'">Тесты <b>'+testCount+'</b></button>';
}
function drawSections(panel,data,parts,tests){
 const {active,regular,history}=parts;
 drawCampaignTabs(panel,regular.length,active.length,tests);
 panel.classList.toggle('wb-testing',tests);

 const groups=panel.querySelector('#adsGroups'),list=panel.querySelector('#adsList');
 if(!tests){
  if(groups.children.length&&list.querySelector('.empty'))list.replaceChildren();
  if(!groups.children.length&&!list.children.length)list.innerHTML='<div class="empty">'+(regular.length?'По этому фильтру кампаний нет':active.length?'Все кампании участвуют в тестах':'Нет кампаний')+'</div>';
  return;
 }
 list.replaceChildren();
 groups.querySelectorAll('.ad-card-body > .link-note').forEach(node=>node.remove());
 groups.querySelectorAll('.wb-ad-group').forEach((card,i)=>{
  const g=active[i],t=g.test,r=t.runtime||{};
  const body=card.querySelector('.wb-ad-group-body');
  const note=body.querySelector(':scope > .link-note');
  const actions=body.querySelector(':scope > .ad-actions');
  compactTest(card,body,actions);
  if(note){
   note.classList.add('wb-test-note');
   if(['blocked','error'].includes(r.state))note.classList.add('warn');
   if(r.day&&t.plan?.days){
    const bar=document.createElement('progress');
    bar.max=t.plan.days;bar.value=r.day;note.append(bar);
   }
   body.before(note);
  }
  if(actions){
   actions.querySelector('button').textContent='План и итоги';
   body.before(actions);
  }
 });
 if(!active.length)groups.innerHTML='<div class="empty">Нет активных тестов. В «Кампаниях» откройте группу и нажмите «Тест по дням».</div>';
 if(history.length){
  list.innerHTML='<h3>История тестов</h3>';
  for(const group of history){
   const button=document.createElement('button');
   button.type='button';button.className='wb-past';
   button.innerHTML='<b>'+esc(group.name)+' ›</b>'+wbAdTestStatus(group);
   button.onclick=()=>openWbAdTest(group.id);
   list.append(button);
  }
 }
}
const draw = drawAdsDashboard;
drawAdsDashboard = function(...args) {
 const data=adsDashboardData,panel=document.getElementById('adsWbPanel');
 const tests=testMarket===adsMarket,parts=splitAds(data||{});
 if(panel&&data&&adsMarket!=='Kaspi'){
  const query=adsDashboardQuery,filter=adsDashboardFilter;
  try{
   if(tests){adsDashboardQuery='';adsDashboardFilter='all';}
   adsDashboardData={...data,groups:tests?parts.active:parts.ordinary,campaigns:tests?parts.testing:parts.regular};
   draw(...args);
  }finally{adsDashboardData=data;adsDashboardQuery=query;adsDashboardFilter=filter;}
  drawSections(panel,data,parts,tests);
 }else draw(...args);
 const filters=document.getElementById('adsFilters');
 let controls=document.getElementById('wbAdBulkActions');
 if(!controls){
  controls=document.createElement('div');
  controls.id='wbAdBulkActions';
  controls.className='wb-ad-bulk-actions';
  const button=document.createElement('button');
  button.type='button';
  button.className='btn wb-ad-bulk-icon';
  button.setAttribute('aria-label','Выбрать кампании');
  button.title='Выбрать кампании';
  button.innerHTML='<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="3" width="18" height="18" rx="3"/><path d="m7.5 12 3 3 6-7"/></svg>';
  button.addEventListener('click',window.openWbAdsBulkSettings);
  controls.append(button);
  filters.before(controls);
 }
 const campaigns=adsDashboardData?.campaigns||[];
 controls.hidden=adsMarket==='Kaspi'||tests||!parts.regular.length;
 if(adsMarket==='Kaspi')return;
 for(const row of campaigns){
  const detail=document.getElementById('adsDetails_'+Number(row.id));
  const actions=detail?.querySelector('.ad-actions');
  if(!actions)continue;
  const button=document.createElement('button');
  button.type='button';
  button.className='btn';
  button.textContent=['default','missing'].includes(row.nameSource)?'Задать своё имя':'Изменить имя';
  button.addEventListener('click',()=>openCampaignName(row));
  actions.append(button);
  if(panel)compactCampaign(detail);
 }
};
})();
