let wbQueryView=null,wbQuerySearchTimer=0,wbQueryRequest=0,wbQueryPollTimer=0;
async function openWbQueryHistory(id){
 clearTimeout(wbQueryPollTimer);clearTimeout(wbQuerySearchTimer);
 const market=adsMarket,request=++wbQueryRequest;wbQueryView={market,id:Number(id),data:null,dirty:false};
 showSheet('<h3 style="font-size:17px;margin:0 38px 12px 0">Поисковые кластеры · '+(market==='WB3'||globalThis.WB3_ONLY?'WB 3':market==='WB2'?'WB 2':'WB 1')+'</h3><div id="wbQueryPanel">Загрузка сохранённой статистики…</div>');
 try{
  let data=await adsApi('/api/promotion/queries/'+market+'/'+Number(id));if(request!==wbQueryRequest||!document.getElementById('wbQueryPanel'))return;
  wbQueryView.data=data;paintWbQueryHistory();
  const box=document.getElementById('wbQueryPanel');box.oninput=box.onchange=event=>{if(['wbQueryBasis','wbQueryMinimum','wbQueryPercent','wbQueryAuto','wbQueryClickEnabled','wbQueryClickViews','wbQueryClickPercent'].includes(event.target?.id)&&wbQueryView){wbQueryView.dirty=true;const note=document.getElementById('wqSaveStatus');if(note){note.textContent='Есть несохранённые изменения';note.style.color='#895400';}}};
  if(!data.tracked){data=await adsApi('/api/promotion/queries/'+market+'/'+Number(id)+'/collect',{method:'POST',body:'{}'});if(request!==wbQueryRequest||!document.getElementById('wbQueryPanel'))return;if(!wbQueryView.dirty){wbQueryView.data=data;paintWbQueryHistory();}}
 }catch(e){if(request===wbQueryRequest&&document.getElementById('wbQueryPanel')){if(wbQueryView.data){const note=document.createElement('div');note.className='ad-warning';note.textContent='Не удалось загрузить кластеры: '+e.message;document.getElementById('wbQueryPanel').prepend(note);}else document.getElementById('wbQueryPanel').textContent='Не удалось загрузить: '+e.message;}}
 finally{if(request===wbQueryRequest)scheduleWbQueryPoll(request);}
}
function scheduleWbQueryPoll(request){
 clearTimeout(wbQueryPollTimer);wbQueryPollTimer=setTimeout(async()=>{if(request!==wbQueryRequest||!wbQueryView||!document.getElementById('modal')?.classList.contains('open')||!document.getElementById('wbQueryPanel'))return;
  if(document.visibilityState!=='hidden'&&!wbQueryView.dirty&&!document.getElementById('wbQueryPanel').contains(document.activeElement)){await reloadWbQueryHistory(true);return;}
  scheduleWbQueryPoll(request);
 },15000);
}

function wbQueryHistoryUrl(v){
 const params=new URLSearchParams({q:v.q||'',filter:v.filter||'',sort:v.sort||'samplesAsc',page:String(v.page||1)});
 return '/api/promotion/queries/'+v.market+'/'+v.id+'?'+params;
}
function paintWbQueryHistory(){
 const view=wbQueryView,box=document.getElementById('wbQueryPanel');if(!box||!view?.data)return;
 const r=view.data.rule;
 const options=(items,value)=>Object.entries(items).map(([key,label])=>'<option value="'+key+'" '+(key===value?'selected':'')+'>'+esc(label)+'</option>').join('');
 const opened=box.querySelector?.('#wqSettings')?.open;
 box.innerHTML=`<style>
 #wbQueryPanel{font-size:13px;line-height:1.35;overflow-wrap:anywhere}
 #wbQueryPanel .two{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px;margin:6px 0}
 #wbQueryPanel .field{margin:0;min-width:0}
 #wbQueryPanel .field label,#wbQueryProgress{font-size:11px;color:#616a70;margin:3px 0}
 #wbQueryPanel select,#wbQueryPanel input:not([type=checkbox]){box-sizing:border-box;min-width:0;width:100%;height:40px;background:white;border:1px solid #d9dede;border-radius:10px;padding:0 8px;font-size:14px;color:#171919}
 #wbQueryPanel .btn{min-height:38px;padding:7px 12px;font-size:13px}
 #wbQueryPanel .wqSearch{display:grid;grid-template-columns:minmax(0,1fr) 42px;gap:6px}
 #wbQueryPanel .wqSearch button{font-size:19px;padding:0}
 #wqSettings{background:#f4f6f6;border-radius:12px;padding:0 10px;margin:9px 0}
 #wqSettings[open]{padding-bottom:10px}
 #wqSettings summary{display:flex;align-items:center;gap:6px;min-height:42px;cursor:pointer;font-weight:600}
 #wqSettings summary::-webkit-details-marker{display:none}
 #wqSettings summary:after{content:"⌄";margin-left:auto}
 #wqSettings[open] summary:after{transform:rotate(180deg)}
 #wqSettings small{color:#07694d;font-weight:500}
 #wqSettings .wqToggle{display:flex;gap:8px;align-items:center;min-height:40px}
 #wqSettings input[type=checkbox]{width:18px;height:18px;accent-color:#087355;margin:0}
 #wqSettings [hidden]{display:none!important}
 #wbQueryResults .item{padding:10px;border-radius:12px}
 #wbQueryResults .wqStats{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:3px;margin:8px 0;font-variant-numeric:tabular-nums}
 #wbQueryResults .wqStats span{font-size:11px;color:#60686a}
 #wbQueryResults .wqStats b{display:block;color:#171919;font-size:14px}
 #wbQueryResults .wqFoot{display:flex;align-items:center;justify-content:space-between;gap:6px}
 </style>`+
 '<div class="wqSearch"><input type="search" id="wbQuerySearch" class="grow" placeholder="Запрос или артикул WB" aria-label="Поиск по запросу или артикулу WB" value="'+esc(view.q||'')+'" oninput="searchWbQueryHistory(this.value)"><button type="button" class="btn" aria-label="Обновить список" onclick="reloadWbQueryHistory()">↻</button></div>'+
 '<div class="two"><div class="field"><label for="wbQueryFilter">Фильтр</label><select id="wbQueryFilter" onchange="changeWbQueryList(\'filter\',this.value)">'+options({'':'Все запросы',collecting:'Копят данные',ready:'Набрали порог',poor:'Мало корзин',poorClicks:'Мало кликов',unknown:'Нет данных для оценки',excluded:'Исключённые'},view.filter||'')+'</select></div>'+
 '<div class="field"><label for="wbQuerySort">Сортировка</label><select id="wbQuerySort" onchange="changeWbQueryList(\'sort\',this.value)">'+options({samplesAsc:'Показы / клики ↑',samplesDesc:'Показы / клики ↓',viewsAsc:'Показы ↑',viewsDesc:'Показы ↓',clicksAsc:'Клики ↑',clicksDesc:'Клики ↓',ordersDesc:'Заказы ↓'},view.sort||'samplesAsc')+'</select></div></div>'+
 '<details id="wqSettings" '+(opened?'open':'')+'><summary>Настройки оценки <small id="wqBrief"></small></summary>'+
 '<div class="muted">За всё время сбора. Для CPC без показов выберите клики.</div>'+
 '<div class="two"><div class="field"><label>Считать по</label><select id="wbQueryBasis"><option value="views" '+(r.basis==='views'?'selected':'')+'>Показам</option><option value="clicks" '+(r.basis==='clicks'?'selected':'')+'>Кликам</option></select></div><div class="field"><label>Минимум</label><input id="wbQueryMinimum" type="number" min="1" max="10000000" step="1" value="'+r.minSamples+'"></div></div>'+
 '<div class="field"><label>Минимум корзин, %</label><input id="wbQueryPercent" type="number" inputmode="decimal" min="0" max="100" step="0.01" value="'+r.minCartPercent+'"></div>'+
 '<label class="wqToggle"><input id="wbQueryClickEnabled" type="checkbox" aria-controls="wqCtr" onchange="document.getElementById(\'wqCtr\').hidden=!this.checked"  '+(r.clickEnabled?'checked':'')+'> Проверять CTR</label>'+
 '<div class="two" id="wqCtr" '+(r.clickEnabled?'':'hidden')+'><div class="field"><label for="wbQueryClickViews">Мин. показов</label><input id="wbQueryClickViews" type="number" min="1" max="10000000" step="1" value="'+(r.clickMinViews??100)+'"></div>'+
 '<div class="field"><label for="wbQueryClickPercent">Мин. CTR, %</label><input id="wbQueryClickPercent" type="number" inputmode="decimal" min="0" max="100" step="0.01" value="'+(r.minClickPercent??1)+'"></div></div>'+

 '<label class="wqToggle"><input id="wbQueryAuto" type="checkbox" '+(r.autoExclude?'checked':'')+'> Автоисключение ниже порога</label><div class="muted" style="margin:6px 0">Только без заказов при полной свежей статистике. Минус-фразы сохраняются.</div>'+
 '<button type="button" class="btn dark full" onclick="saveWbQueryHistory(this)">Сохранить настройки</button></details>'+
 '<div id="wqSaveStatus" role="status" aria-live="polite" style="font-weight:600;margin:5px 0"></div>'+
 '<div id="wbQueryProgress" role="status"></div>'+



 '<div id="wbQueryResults"></div>';
 paintWbQueryResults();
}
function paintWbQueryResults(){
 const view=wbQueryView,progress=document.getElementById('wbQueryProgress'),results=document.getElementById('wbQueryResults');if(!progress||!results||!view?.data)return;
 const data=view.data,r=data.rule,h=data.history||{},n=x=>x===null||x===undefined?'—':Number(x).toLocaleString('ru-RU',{maximumFractionDigits:2}),basis=r.basis==='views'?'показов':'кликов';
 const labels={collecting:'Копим данные',poor:'Мало корзин',poorClicks:'Мало кликов',good:'Норма',unknown:'Нет данных для оценки'};
 const page=data.page||1,pages=data.pages||1;view.page=page;
 const brief=document.getElementById('wqBrief');
 if(brief)brief.textContent=n(r.minSamples)+' '+basis+' · '+n(r.minCartPercent)+'%'+(r.clickEnabled?' · CTR':'')+(r.autoExclude?' · Авто':'');
 progress.innerHTML=(h.syncedAt?'Обновлено '+esc(new Date(h.syncedAt).toLocaleString('ru-RU',{timeZone:'Asia/Almaty',day:'2-digit',month:'2-digit',hour:'2-digit',minute:'2-digit'})):'Загрузка истории')+(h.pending?' · осталось периодов '+n(h.pending):'')+(h.error?'<br>'+esc(h.error):'');
 results.innerHTML='<div class="muted">'+n(data.total)+(data.allTotal!=null&&data.allTotal!==data.total?' из '+n(data.allTotal):'')+' запросов</div>'+
 data.rows.map((row,i)=>{const e=row.exclusion,state=e?.state,txt=state==='confirmed'?'Исключён':state==='pending'?'В очереди WB':state==='checking'?'Проверяем в WB':state==='error'?'Исключение не подтверждено':state==='cancelled'?'Исключение отменено':labels[row.state];return '<div class="item" style="margin-top:8px"><b>'+esc(row.query)+'</b><div class="muted">WB '+esc(row.nmId)+' · Расход '+n(row.spend)+' '+esc(row.currency||'')+'</div><div class="wqStats">'+[['Показы',row.views],['Клики',row.clicks],['Корзины',row.cartAdds],['Заказы',row.orders]].map(([label,value])=>'<span>'+label+'<b>'+n(value)+'</b></span>').join('')+'</div><div class="muted">'+[row.clickPercent==null?'':'CTR '+n(row.clickPercent)+'%',row.percent==null?'':'Корзины '+n(row.percent)+'% от '+basis].filter(Boolean).join(' · ')+'</div><div class="wqFoot"><div class="'+(['poor','poorClicks'].includes(row.state)?'warn':'muted')+'">'+txt+(row.state==='collecting'?' · '+n(row.samples)+' / '+r.minSamples+' '+basis:'')+'</div>'+(e?.lastError?'<div class="muted">'+esc(e.lastError)+'</div>':'')+(!e||['error','cancelled'].includes(e.state)?'<button type="button" class="btn" style="margin-top:7px" onclick="excludeWbQueryHistory('+i+',this)">Исключить</button>':'')+'</div></div>';}).join('')+(data.rows.length?'':'<div class="empty">'+(data.allTotal?'По выбранным условиям запросов нет.':'Запросов пока нет. Статистика поступает в фоне.')+'</div>')+
 (pages>1?'<div class="row" style="justify-content:space-between;margin-top:10px"><button type="button" class="btn" '+(page===1?'disabled':'')+' onclick="changeWbQueryList(\'page\','+(page-1)+')">Назад</button><span class="muted">'+page+' / '+pages+'</span><button type="button" class="btn" '+(page===pages?'disabled':'')+' onclick="changeWbQueryList(\'page\','+(page+1)+')">Дальше</button></div>':'');
}
async function reloadWbQueryHistory(silent=false){
 const v=wbQueryView;if(!v)return;const key=++wbQueryRequest;
 try{const data=await adsApi(wbQueryHistoryUrl(v));if(key!==wbQueryRequest||wbQueryView!==v)return;v.data=data;paintWbQueryResults();}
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
function searchWbQueryHistory(q){
 if(!wbQueryView)return;
 wbQueryView.q=q;wbQueryView.page=1;++wbQueryRequest;
 clearTimeout(wbQuerySearchTimer);wbQuerySearchTimer=setTimeout(()=>reloadWbQueryHistory(),450);
}
async function saveWbQueryHistory(button){
 const v=wbQueryView;if(!v)return;const rule={basis:document.getElementById('wbQueryBasis').value,minSamples:Number(document.getElementById('wbQueryMinimum').value),minCartPercent:Number(document.getElementById('wbQueryPercent').value),autoExclude:document.getElementById('wbQueryAuto').checked,clickEnabled:document.getElementById('wbQueryClickEnabled').checked,clickMinViews:Number(document.getElementById('wbQueryClickViews').value),minClickPercent:Number(document.getElementById('wbQueryClickPercent').value)};
 if(rule.autoExclude&&(!v.data.rule.autoExclude||rule.clickEnabled&&!v.data.rule.clickEnabled)&&!confirm('Применять автоисключение по включённым правилам? Запросы с заказами останутся.'))return;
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
   v.dirty=false;settings.open=false;
   status('✓ Сохранено · '+new Date().toLocaleTimeString('ru-RU',{hour:'2-digit',minute:'2-digit',timeZone:'Asia/Almaty'}),'#087355');
   paintWbQueryResults();
   if(request!==wbQueryRequest)void reloadWbQueryHistory(true);
 }catch(e){
   if(wbQueryView===v){settings.open=true;v.dirty=true;status('Сохранение не подтверждено. '+(e.name==='TimeoutError'?'Сервер не ответил. Повторите попытку.':e.message),'#ae2222')}
 }finally{
   controls.forEach(el=>el.disabled=false);v.saving=false;button.disabled=false;
   button.textContent=v.dirty?'Повторить сохранение':'Сохранить настройки';
   if(wbQueryView===v&&request===wbQueryRequest)scheduleWbQueryPoll(request);
 }
}
async function excludeWbQueryHistory(index,button){const v=wbQueryView,row=v?.data?.rows?.[index];if(!row||!confirm('Исключить поисковый кластер «'+row.query+'» для артикула '+row.nmId+'?'))return;button.disabled=true;try{await adsApi('/api/promotion/queries/'+v.market+'/'+v.id+'/exclude',{method:'POST',body:JSON.stringify({nmId:row.nmId,query:row.query})});if(wbQueryView===v)await reloadWbQueryHistory();}catch(e){alert(e.message);}finally{button.disabled=false;}}
