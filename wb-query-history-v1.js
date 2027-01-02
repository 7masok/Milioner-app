let wbQueryView=null,wbQuerySearchTimer=0,wbQueryRequest=0,wbQueryPollTimer=0,wbQueryOpenPending=null;
async function openWbQueryHistory(id,button){
 cancelWbQueryOpen();clearTimeout(wbQueryPollTimer);clearTimeout(wbQuerySearchTimer);
 const market=adsMarket,request=++wbQueryRequest,controller=new AbortController();
 const pending={market,id:Number(id),request,controller,button,timer:setTimeout(()=>controller.abort(),20000)};
 wbQueryOpenPending=pending;wbQueryView=null;setWbQueryOpenLoading(pending,true);
 try{
  let data=await adsApi('/api/promotion/queries/'+market+'/'+Number(id),{signal:controller.signal});
  if(!wbQueryCanOpen(pending))return;
  finishWbQueryOpen(pending);
  wbQueryView={market,id:Number(id),data,dirty:false};
  showSheet('<h3 style="font-size:17px;margin:0 38px 12px 0">Поисковые кластеры · '+(market==='WB3'||globalThis.WB3_ONLY?'WB 3':market==='WB2'?'WB 2':'WB 1')+'</h3><div id="wbQueryPanel"></div>');
  paintWbQueryHistory();
  const box=document.getElementById('wbQueryPanel');box.oninput=box.onchange=updateWbQueryDirty;
  box.onpointerdown=event=>{const sort=document.getElementById('wbQuerySort');if(sort?.open&&!sort.contains(event.target))sort.open=false;};
  box.onkeydown=event=>{const sort=document.getElementById('wbQuerySort');if(event.key==='Escape'&&sort?.open){event.preventDefault();event.stopPropagation();sort.open=false;sort.querySelector('summary')?.focus();}};
  if(!data.tracked){data=await adsApi('/api/promotion/queries/'+market+'/'+Number(id)+'/collect',{method:'POST',body:'{}'});if(request!==wbQueryRequest||!document.getElementById('wbQueryPanel')||document.getElementById('modal')?.classList.contains('open')===false)return;if(!wbQueryView.dirty){wbQueryView.data=data;paintWbQueryHistory();}}
 }catch(e){
  if(wbQueryCanOpen(pending))alert('Не удалось загрузить запросы: '+(e.name==='AbortError'?'сервер не ответил':e.message));
  else if(request===wbQueryRequest&&wbQueryView?.data&&document.getElementById('wbQueryPanel')&&document.getElementById('modal')?.classList.contains('open')!==false){
   const note=document.createElement('div');note.className='ad-warning';note.textContent='Не удалось загрузить кластеры: '+e.message;document.getElementById('wbQueryPanel').prepend(note);
  }
 }finally{finishWbQueryOpen(pending);if(request===wbQueryRequest&&wbQueryView?.data&&document.getElementById('wbQueryPanel')&&document.getElementById('modal')?.classList.contains('open')!==false)scheduleWbQueryPoll(request);}
}
function isWbQueryOpening(market,id){return wbQueryOpenPending?.market===market&&wbQueryOpenPending?.id===Number(id);}
function setWbQueryOpenLoading(pending,active){
 const current=pending.market===adsMarket?document.querySelector?.('#adsCard_'+pending.id+' .wb-ad-shortcut'):null;
 for(const button of new Set([pending.button,current])){if(!button)continue;button.classList.toggle('query-loading',active);button.disabled=active;if(active)button.setAttribute('aria-busy','true');else button.removeAttribute('aria-busy');}
}
function finishWbQueryOpen(pending){
 if(wbQueryOpenPending!==pending)return;
 wbQueryOpenPending=null;clearTimeout(pending.timer);setWbQueryOpenLoading(pending,false);
}
function cancelWbQueryOpen(){const pending=wbQueryOpenPending;if(!pending)return;finishWbQueryOpen(pending);pending.controller.abort();}
function wbQueryCanOpen(pending){
 const view=document.getElementById('ads'),modal=document.getElementById('modal');
 return wbQueryOpenPending===pending&&pending.request===wbQueryRequest&&adsMarket===pending.market&&(!view||view.classList.contains('active'))&&!modal?.classList.contains('open');
}
const WB_QUERY_FORM_FIELDS=['wbQueryClickViews','wbQueryMinClicks','wbQueryMinimum','wbQueryCarts','wbQueryImmunity','wbQueryAuto'];
function wbQueryFormSignature(){
 return JSON.stringify(WB_QUERY_FORM_FIELDS.map(id=>{
  const input=document.getElementById(id);
  if(!input)return null;
  if(id==='wbQueryAuto')return Boolean(input.checked);
  const raw=String(input.value??'').trim();
  return raw&&Number.isFinite(Number(raw))?Number(raw):raw;
 }));
}
function updateWbQueryDirty(event){
 const v=wbQueryView;if(!v||v.saving||!WB_QUERY_FORM_FIELDS.includes(event.target?.id))return;
 v.dirty=wbQueryFormSignature()!==v.formBaseline;
 const note=document.getElementById('wqSaveStatus');
 if(note){note.textContent=v.dirty?'Сохраните изменения':v.data?.rule?.mode!=='counts'&&v.data?.tracked?'Сохраните новые пороги':'';note.style.color=note.textContent?'#895400':'';}
}
const WB_QUERY_SORT_CHOICES={viewsAsc:['Показы','asc'],viewsDesc:['Показы','desc'],clicksAsc:['Клики','asc'],clicksDesc:['Клики','desc'],ordersDesc:['Заказы','desc']};
function wbQuerySortIcon(direction){
 const up=direction==='asc';
 return '<span class="wqSortDirection" aria-hidden="true"><svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="'+(up?'M6 16V4m-3 3 3-3 3 3':'M6 4v12m-3-3 3 3 3-3')+'"/><path d="'+(up?'M12 5h2m-2 5h4m-4 5h6':'M12 5h6m-6 5h4m-4 5h2')+'"/></svg></span>';
}
function wbQuerySortName(key){const [label,direction]=WB_QUERY_SORT_CHOICES[key]||WB_QUERY_SORT_CHOICES.viewsAsc;return label+', '+(direction==='asc'?'по возрастанию':'по убыванию');}
function wbQuerySortLabel(key){const [label,direction]=WB_QUERY_SORT_CHOICES[key]||WB_QUERY_SORT_CHOICES.viewsAsc;return '<span class="wqSortLabel">'+label+'</span>'+wbQuerySortIcon(direction);}
function wbQuerySortSummary(key){return wbQuerySortLabel(key)+'<svg class="wqSortChevron" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m5 8 5 5 5-5"/></svg>';}
function wbQuerySortMarkup(key){
 if(!Object.hasOwn(WB_QUERY_SORT_CHOICES,key))key='viewsAsc';
 return '<details id="wbQuerySort" class="wqSortPicker"><summary aria-label="Сортировка: '+wbQuerySortName(key)+'">'+wbQuerySortSummary(key)+'</summary><div class="wqSortMenu" role="group" aria-label="Сортировка">'+Object.keys(WB_QUERY_SORT_CHOICES).map(choice=>'<button type="button" data-sort="'+choice+'" aria-label="'+wbQuerySortName(choice)+'" aria-pressed="'+(choice===key)+'" onclick="chooseWbQuerySort(this.dataset.sort)">'+wbQuerySortLabel(choice)+'<svg class="wqSortCheck" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m4 10 4 4 8-8"/></svg></button>').join('')+'</div></details>';
}
function chooseWbQuerySort(key){
 if(!Object.hasOwn(WB_QUERY_SORT_CHOICES,key)||!wbQueryView)return;
 const sort=document.getElementById('wbQuerySort'),summary=sort?.querySelector('summary');
 if(summary){summary.innerHTML=wbQuerySortSummary(key);summary.setAttribute('aria-label','Сортировка: '+wbQuerySortName(key));}
 sort?.querySelectorAll('button[data-sort]').forEach(button=>button.setAttribute('aria-pressed',String(button.dataset.sort===key)));
 if(sort){sort.open=false;summary?.focus();}
 changeWbQueryList('sort',key);
}
function scheduleWbQueryPoll(request){
 clearTimeout(wbQueryPollTimer);wbQueryPollTimer=setTimeout(async()=>{if(request!==wbQueryRequest||!wbQueryView||!document.getElementById('modal')?.classList.contains('open')||!document.getElementById('wbQueryPanel'))return;
  if(document.visibilityState!=='hidden'&&!wbQueryView.saving&&!WB_QUERY_FORM_FIELDS.includes(document.activeElement?.id)){await reloadWbQueryHistory(true);return;}
  scheduleWbQueryPoll(request);
 },60000);
}

function wbQueryHistoryUrl(v){
 const params=new URLSearchParams({filter:v.filter||'',sort:v.sort||(v.data?.rule?.basis==='clicks'?'clicksAsc':'viewsAsc'),page:String(v.page||1)});
 return '/api/promotion/queries/'+v.market+'/'+v.id+'?'+params;
}
function paintWbQueryHistory(){
 const view=wbQueryView,box=document.getElementById('wbQueryPanel');if(!box||!view?.data)return;
 const r=view.data.rule;
 const options=(items,value)=>Object.entries(items).map(([key,label])=>'<option value="'+key+'" '+(key===value?'selected':'')+'>'+esc(label)+'</option>').join('');
 const opened=box.querySelector?.('#wqSettings')?.open??true;
 box.innerHTML=`<style>
 #wbQueryPanel{font-size:13px;line-height:1.35;overflow-wrap:anywhere}
 #wbQueryPanel .two{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px;margin:6px 0}
 #wbQueryPanel .field{margin:0;min-width:0}
 #wbQueryPanel .field label,#wbQueryProgress{font-size:11px;color:#616a70;margin:3px 0}
 #wbQueryPanel select,#wbQueryPanel input[type=number]{box-sizing:border-box;min-width:0;width:100%;height:36px;background:white;border:1px solid #d9dede;border-radius:10px;padding:0 8px;font-size:14px;color:#171919}
 #wbQueryPanel .btn{min-height:38px;padding:7px 12px;font-size:13px}
 #wqSettings{background:#f4f6f6;border-radius:12px;padding:0 10px;margin:9px 0}
 #wqSettings[open]{padding-bottom:10px}
 #wqSettings summary{display:flex;align-items:center;gap:6px;min-height:42px;cursor:pointer;font-weight:600}
 #wqSettings summary::-webkit-details-marker{display:none}
 #wqSettings summary:after{content:"⌄";margin-left:auto}
 #wqSettings[open] summary:after{transform:rotate(180deg)}
 #wqSettings small{color:#07694d;font-weight:500}
 #wqSettings .wqToggle{display:flex;gap:8px;align-items:center;min-height:36px}
 #wqSettings input[type=checkbox]{width:18px;height:18px;accent-color:#087355;margin:0}
 #wqSettings [hidden]{display:none!important}
 #wbQueryResults .wqCard{padding:7px 9px;border-radius:10px;margin-top:5px}
 #wbQueryResults .wqHead{display:flex;align-items:baseline;justify-content:space-between;gap:6px;line-height:1.2}
 #wbQueryResults .wqHead>b{min-width:0;overflow-wrap:anywhere}
 #wbQueryResults .wqSpend{font-size:11px;white-space:nowrap;color:#60686a;flex:none;font-variant-numeric:tabular-nums}
 #wbQueryResults .wqStats{display:flex;align-items:baseline;justify-content:space-between;flex-wrap:wrap;gap:3px 7px;margin:4px 0;font-variant-numeric:tabular-nums}
 #wbQueryResults .wqStats span{font-size:11px;color:#60686a;white-space:nowrap}
 #wbQueryResults .wqStats b{display:inline;color:#171919;font-size:12px;margin-left:2px}
 #wbQueryResults .wqFoot{display:flex;align-items:center;justify-content:space-between;gap:5px;font-size:11px;line-height:1.2}
 #wbQueryResults .wqFoot .wqInfo{display:flex;align-items:center;flex-wrap:wrap;gap:2px 7px;min-width:0}
 #wbQueryResults .wqFoot .wqExclude{flex:none;min-height:32px;padding:3px 8px;font-size:11px;margin:0}
 #wbQueryResults .wqError{color:#a71919;font-size:11px;margin:3px 0 0}
 #wbQueryPanel .wqFilters{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:5px}
 #wbQuerySort{position:relative;min-width:0;margin:0}
 #wbQuerySort summary{box-sizing:border-box;display:flex;align-items:center;gap:6px;height:36px;padding:0 9px;border:1px solid #d9dede;border-radius:10px;background:#fff;color:#171919;font-size:14px;cursor:pointer;list-style:none}
 #wbQuerySort summary::-webkit-details-marker{display:none}
 #wbQuerySort[open] summary{border-color:#7da79a}
 #wbQuerySort .wqSortLabel{white-space:nowrap}
 #wbQuerySort .wqSortDirection{display:grid;place-items:center;width:23px;height:23px;flex:none;border-radius:7px;background:#e8f5ef;color:#087355}
 #wbQuerySort .wqSortDirection svg{width:17px;height:17px}
 #wbQuerySort .wqSortChevron{width:16px;height:16px;margin-left:auto;flex:none;color:#54616a}
 #wbQuerySort[open] .wqSortChevron{transform:rotate(180deg)}
 #wbQuerySort .wqSortMenu{position:absolute;top:calc(100% + 5px);right:0;min-width:100%;width:max-content;max-width:min(260px,85vw);padding:4px;border:1px solid #d9dede;border-radius:12px;background:#fff;box-shadow:0 8px 24px #17252a25;z-index:9}
 #wbQuerySort .wqSortMenu button{display:flex;align-items:center;gap:8px;width:100%;min-height:38px;padding:5px 9px;border:0;border-radius:8px;background:transparent;font:inherit;font-size:13px;color:var(--text,#171919);text-align:left;white-space:nowrap}
 #wbQuerySort .wqSortMenu button[aria-pressed="true"]{background:#e8f5ef;color:#087355;font-weight:650}
 #wbQuerySort .wqSortCheck{width:16px;height:16px;margin-left:auto;color:#087355;visibility:hidden}
 #wbQuerySort .wqSortMenu button[aria-pressed="true"] .wqSortCheck{visibility:visible}
 #wbQuerySort summary:focus-visible,#wbQuerySort button:focus-visible{outline:2px solid #087355;outline-offset:1px}
 @media(max-width:340px){#wbQuerySort summary{gap:4px;padding:0 6px;font-size:12px}#wbQuerySort .wqSortDirection{width:21px;height:21px}#wbQuerySort .wqSortChevron{width:14px;height:14px}}
 #wqSettings{margin:6px 0;padding:0 8px}
 #wqSettings[open]{padding-bottom:7px}
 #wqSettings[open] small{display:none}
 #wqSettings summary{min-height:33px}
 #wqSettings .wqGrid{display:grid;grid-template-columns:1fr 1fr 1.15fr;gap:6px;align-items:center;font-size:13px}
 #wqSettings .wqGrid span{font-size:11px;text-align:center;color:#53625d}
 #wqSettings .wqGrid input{text-align:center}
 #wqSettings .wqActions{display:flex;align-items:center;justify-content:space-between;gap:5px;margin-top:6px;flex-wrap:wrap;font-size:12px}
 #wqSaveStatus:empty,#wbQueryProgress[hidden]{display:none!important}
 #wqSaveStatus{font-size:11px}
 #wbQueryProgress summary{cursor:pointer;display:inline-flex;align-items:center;gap:5px;font-size:11px;color:#895400;list-style:none}
 #wbQueryProgress summary::-webkit-details-marker{display:none}
 #wbQueryProgress summary:after{content:'⌄'}
 #wbQueryProgress details[open] summary:after{transform:rotate(180deg)}
 #wbQueryProgress .wqHistoryDetail{font-size:11px;color:#616a70;margin:3px 0;overflow-wrap:anywhere}
 </style>`+
 '<div class="wqFilters">'+
 '<select aria-label="Фильтр" id="wbQueryFilter" onchange="changeWbQueryList(\'filter\',this.value)">'+options({'':'Все запросы',active:'Активные',collecting:'Копят данные',ready:'Набрали порог',poor:'Мало корзин',poorClicks:'Мало кликов',unknown:'Нет данных для оценки',excluded:'Исключённые'},view.filter||'')+'</select>'+
 wbQuerySortMarkup(view.sort||(r.basis==='clicks'?'clicksAsc':'viewsAsc'))+'</div>'+
 '<details id="wqSettings" '+(opened?'open':'')+'><summary>Автонастройка <small id="wqBrief"></small></summary>'+

 `<div class="wqGrid"><span></span><span>Каждые, пок.</span><span>Минимум, шт.</span>
 <b>Клики</b>
 <input id="wbQueryClickViews" aria-label="Показов для проверки кликов" type="number" inputmode="numeric" min="1" max="10000000" value="${r.clickMinViews??100}">
 <input id="wbQueryMinClicks" aria-label="Минимум кликов" type="number" inputmode="numeric" min="0" max="10000000" value="${r.mode==='counts'?r.minClicks:r.clickEnabled?Math.ceil((r.clickMinViews??100)*(r.minClickPercent??1)/100):0}">
 <b>Корзина</b>
 <input id="wbQueryMinimum" aria-label="Показов для проверки корзин" type="number" inputmode="numeric" min="1" max="10000000" value="${r.basis==='clicks'?'':r.minSamples}">
 <input id="wbQueryCarts" aria-label="Минимум добавлений в корзину" type="number" inputmode="numeric" min="0" max="10000000" value="${r.mode==='counts'?r.minCarts:r.basis==='clicks'?'':Math.ceil(r.minSamples*r.minCartPercent/100)}">
 <b>Иммунитет</b>
 <input id="wbQueryImmunity" aria-label="Показов после заказа" type="number" inputmode="numeric" min="1" max="10000000" value="${r.immunityViews??1000}"><span>—</span>
 </div><div class="wqActions"><label class="wqToggle"><input id="wbQueryAuto" type="checkbox" ${r.autoExclude?'checked':''}> Автоисключение</label>
 <button type="button" class="btn dark" onclick="saveWbQueryHistory(this)">Сохранить</button></div></details>`+
 '<div id="wqSaveStatus" role="status" aria-live="polite" style="font-weight:600;margin:5px 0"></div>'+
 '<div id="wbQueryProgress" aria-live="polite"></div>'+



 '<div id="wbQueryResults"></div>';
 view.formBaseline=wbQueryFormSignature();
 if(r.mode!=='counts'&&view.data.tracked){const msg=document.getElementById('wqSaveStatus');if(msg){msg.textContent='Сохраните новые пороги';msg.style.color='#895400'}}
 paintWbQueryResults();
}
function paintWbQueryResults(){
 const view=wbQueryView,progress=document.getElementById('wbQueryProgress'),results=document.getElementById('wbQueryResults');if(!progress||!results||!view?.data)return;
 const data=view.data,r=data.rule,h=data.history||{},numbers=new Intl.NumberFormat('ru-RU',{maximumFractionDigits:2}),n=x=>x===null||x===undefined?'—':numbers.format(Number(x)),basis=r.basis==='views'?'показов':'кликов';
 const labels={collecting:'Копим данные',poor:'Мало корзин',poorClicks:'Мало кликов',good:'Норма',unknown:'Нет данных для оценки'};
 const page=data.page||1,pages=data.pages||1;view.page=page;
 const brief=document.getElementById('wqBrief');
 if(brief)brief.textContent=r.mode==='counts'?'Клики '+n(r.minClicks)+'/'+n(r.clickMinViews)+' · Корзина '+n(r.minCarts)+'/'+n(r.minSamples):n(r.minSamples)+' '+basis+' · '+n(r.minCartPercent)+'%'+(r.clickEnabled?' · CTR':'')+(r.autoExclude?' · Авто':'');
 // Keep the normal list uncluttered. The archive remains on the server;
 // only show a compact, expandable warning while history is incomplete.
 const historyPending=Number(h.pending)||0,needsHistory=Boolean(h.error||historyPending>0||!h.syncedAt);
 progress.hidden=!needsHistory;
 if(needsHistory){
  const opened=progress.querySelector?.('details')?.open??false;
  const headline=h.error?'История: ошибка загрузки':historyPending>0?'История: осталось '+n(historyPending)+' периодов':'История загружается';
  const savedRange=h.savedFrom?'Сохранено: '+esc(String(h.savedFrom).slice(0,10))+(h.savedTo?' — '+esc(String(h.savedTo).slice(0,10)):''):'';
  const last=h.syncedAt?'Обновлено '+esc(new Date(h.syncedAt).toLocaleString('ru-RU',{timeZone:'Asia/Almaty',day:'2-digit',month:'2-digit',hour:'2-digit',minute:'2-digit'})):'';
  const detail=[last,savedRange,h.error?esc(h.error):''].filter(Boolean).join('<br>');
  progress.innerHTML=detail?'<details '+(opened?'open':'')+'><summary>'+headline+'</summary><div class="wqHistoryDetail">'+detail+'</div></details>':headline;
 }else progress.innerHTML='';
 results.innerHTML='<div class="muted">'+n(data.total)+(data.allTotal!=null&&data.allTotal!==data.total?' из '+n(data.allTotal):'')+' запросов</div>'+
 data.rows.map((row,i)=>{
  const e=row.exclusion,state=e?.state,immune=row.state==='immune'&&!['confirmed','pending','checking','error','restore_pending','restore_checking','restore_error','restored'].includes(state);
  const unconfirmedLegacy=state==='error'&&e?.lastError==='WB не подтвердил текущий список минус-фраз';
  const waiting=['pending','checking','restore_pending','restore_checking'].includes(state)||unconfirmedLegacy;
  const retrying=waiting&&e?.lastError==='Временный сбой связи с WB · повторим';
  const oldConnectionError=['fetch failed','This operation was aborted','The operation was aborted','The operation was aborted.'].includes(e?.lastError);
  const errorText=oldConnectionError?'Сбой связи с WB · прежняя попытка не подтверждена':e?.lastError;
  const verifying=waiting&&String(e?.lastError||'').startsWith('WB не подтвердил текущий список минус-фраз:');
  const txt=retrying?e.lastError:verifying?(state.startsWith('restore_')?'Сверка с WB · возврат не подтверждён':'Сверка с WB · исключение не подтверждено'):waiting?'':state==='restore_error'?(e?.lastError?'':'Ошибка возврата'):state==='restored'?'Возвращён вручную · без авто':state==='confirmed'?'Исключён':state==='error'?(e?.lastError?'':'Ошибка исключения'):immune?'<b style="color:#087355" title="После заказа '+n(row.sinceOrder)+' показов">🛡 Иммунитет · '+n(row.remaining)+' пок. осталось</b>':labels[row.state];
  const spend=n(row.spend)+(row.spend==null?'':row.currency==='KZT'?' ₸':row.currency?' '+esc(row.currency):'');
  const stats=[['Показы','Пок.',row.views],['Клики','Кл.',row.clicks],['Корзины','Корз.',row.cartAdds],['Заказы','Зак.',row.orders]].map(([label,short,value])=>'<span title="'+label+'" aria-label="'+label+': '+n(value)+'">'+short+'<b>'+n(value)+'</b></span>').join('');
  const metrics=[row.sinceOrder==null||immune?'':'После заказа '+n(row.sinceOrder)+' пок.',row.clickPercent==null?'':'CTR '+n(row.clickPercent)+'%',row.percent==null?'':'Корз. '+n(row.percent)+'% от '+(basis==='показов'?'пок.':'кл.')].filter(Boolean).map(t=>'<span class="muted">'+t+'</span>').join('');
  const status=txt?'<span class="'+(['poor','poorClicks'].includes(row.state)?'warn':'muted')+'">'+txt+(row.state==='collecting'?' · '+n(row.samples)+' / '+(row.nextAt??r.minSamples)+' '+basis:'')+'</span>':'';
  return '<div class="item wqCard"><div class="wqHead"><b>'+esc(row.query)+'</b><span class="wqSpend" title="Расход">'+spend+'</span></div><div class="wqStats">'+stats+'</div><div class="wqFoot"><div class="wqInfo">'+status+metrics+'</div>'+(['confirmed','restore_error'].includes(state)?'<button type="button" class="btn wqExclude" style="color:#087355" onclick="restoreWbQueryHistory('+i+',this)">Вернуть</button>':!e||['error','cancelled','restored'].includes(state)?'<button type="button" class="btn wqExclude" onclick="excludeWbQueryHistory('+i+',this)">Исключить</button>':'')+'</div>'+(e?.lastError&&!waiting&&['error','restore_error'].includes(state)?'<div class="wqError">'+esc(errorText)+'</div>':'')+'</div>';
 }).join('')+(data.rows.length?'':'<div class="empty">'+(data.allTotal?'По выбранным условиям запросов нет.':'Запросов пока нет. Статистика поступает в фоне.')+'</div>')+
 (pages>1?'<div class="row" style="justify-content:space-between;margin-top:10px"><button type="button" class="btn" '+(page===1?'disabled':'')+' onclick="changeWbQueryList(\'page\','+(page-1)+')">Назад</button><span class="muted">'+page+' / '+pages+'</span><button type="button" class="btn" '+(page===pages?'disabled':'')+' onclick="changeWbQueryList(\'page\','+(page+1)+')">Дальше</button></div>':'');
}
async function reloadWbQueryHistory(silent=false){
 const v=wbQueryView;if(!v)return;const key=++wbQueryRequest;
 try{const data=await adsApi(wbQueryHistoryUrl(v));if(key!==wbQueryRequest||wbQueryView!==v)return;const ruleChanged=JSON.stringify(v.data?.rule)!==JSON.stringify(data.rule);v.data=data;if(ruleChanged&&!v.dirty&&!v.saving)paintWbQueryHistory();else paintWbQueryResults();}
 catch(e){if(key===wbQueryRequest&&!silent)alert(e.message);}
 finally{if(key===wbQueryRequest)scheduleWbQueryPoll(key);}
}
function changeWbQueryList(key,value){
 if(!wbQueryView)return;
 clearTimeout(wbQuerySearchTimer);
 wbQueryView[key]=value;
 if(key!=='page')wbQueryView.page=1;
 void reloadWbQueryHistory();
}
async function saveWbQueryHistory(button){
 const v=wbQueryView;if(!v)return;const rule={mode:'counts',basis:'views',autoExclude:document.getElementById('wbQueryAuto').checked};
 for(const [key,id,min] of [['clickMinViews','wbQueryClickViews',1],['minClicks','wbQueryMinClicks',0],['minSamples','wbQueryMinimum',1],['minCarts','wbQueryCarts',0],['immunityViews','wbQueryImmunity',1]]){
   const el=document.getElementById(id),value=Number(el.value);
   if(!String(el.value).trim()||!Number.isSafeInteger(value)||value<min||value>10000000){el.focus();return alert(el.getAttribute('aria-label')+' — целое число от '+min+' до 10 000 000')}
   rule[key]=value;
 }
 if(rule.autoExclude&&!rule.minClicks&&!rule.minCarts)return alert('Укажите минимум кликов или корзин');
 if(rule.autoExclude&&(!v.data.rule.autoExclude||v.data.rule.mode!=='counts')&&!confirm('Применять пороги в штуках? Достаточно не пройти одну проверку. После заказа защита действует '+rule.immunityViews+' показов.'))return;
 if(v.saving)return;
 const settings=document.getElementById('wqSettings'),note=document.getElementById('wqSaveStatus');
 const controls=settings.querySelectorAll('input,select');
 const status=(text,color)=>{note.textContent=text;note.style.color=color};
 v.saving=true;v.dirty=true;button.disabled=true;button.textContent='Сохраняю…';
 controls.forEach(el=>el.disabled=true);
 status('Сохраняю…','#495465');
 const request=++wbQueryRequest;
 try{
   const saved=await adsApi(wbQueryHistoryUrl(v),{method:'PUT',body:JSON.stringify(rule),signal:AbortSignal.timeout(30000)});
   if(wbQueryView!==v)return;
   if(!saved?.rule||Object.keys(rule).some(k=>saved.rule[k]!==rule[k]))throw Error('Сервер не подтвердил настройки');
   v.data=request===wbQueryRequest?saved:{...v.data,rule:saved.rule};
   v.dirty=false;v.formBaseline=wbQueryFormSignature();settings.open=true;
   status('✓ Сохранено','#087355');
   paintWbQueryResults();
   if(request!==wbQueryRequest)void reloadWbQueryHistory(true);
 }catch(e){
   if(wbQueryView===v){settings.open=true;v.dirty=true;status('Сохранение не подтверждено. '+(e.name==='TimeoutError'?'Сервер не ответил. Повторите попытку.':e.message),'#ae2222')}
 }finally{
   controls.forEach(el=>el.disabled=false);v.saving=false;button.disabled=false;
   button.textContent=v.dirty?'Повторить':'Сохранить';
   if(wbQueryView===v&&request===wbQueryRequest)scheduleWbQueryPoll(request);
 }
}
async function excludeWbQueryHistory(index,button){const v=wbQueryView,row=v?.data?.rows?.[index];if(!row||!confirm('Исключить поисковый кластер «'+row.query+'» для артикула '+row.nmId+'?'))return;button.disabled=true;try{await adsApi('/api/promotion/queries/'+v.market+'/'+v.id+'/exclude',{method:'POST',body:JSON.stringify({nmId:row.nmId,query:row.query})});if(wbQueryView===v)await reloadWbQueryHistory();}catch(e){alert(e.message);}finally{button.disabled=false;}}

async function restoreWbQueryHistory(index,button){
 const v=wbQueryView,row=v?.data?.rows?.[index];if(!row||!['confirmed','restore_error'].includes(row.exclusion?.state))return;
 if(!confirm('Вернуть «'+row.query+'»? Склад больше не будет автоматически исключать этот запрос. При необходимости можно исключить вручную.'))return;
 button.disabled=true;
 try{
  await adsApi('/api/promotion/queries/'+v.market+'/'+v.id+'/restore',{method:'POST',body:JSON.stringify({nmId:row.nmId,query:row.query})});
  if(wbQueryView===v)await reloadWbQueryHistory();
 }catch(e){alert(e.message);}finally{button.disabled=false;}
}
