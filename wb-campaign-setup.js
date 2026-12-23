(()=>{
 let started=false,checking=false,saving=false,current,dialog,again=false;
 const queues=new Map();
 const path=m=>'/api/promotion/setup/'+m;
 const key=c=>c.market+':'+c.id;
 function display(){
  const items=Array.from(queues.values()).flat();
  if(current&&items.some(c=>key(c)===key(current)))return;
  if(dialog){dialog.close();dialog.remove();dialog=null}
  current=items[0];if(!current)return;
  const c=current,d=document.createElement('dialog');
  dialog=d;d.id='wbSetup';d.setAttribute('aria-labelledby','wbSetupTitle');
  d.addEventListener('cancel',e=>e.preventDefault());
  const input=(name,value,min,label)=>'<input type="number" inputmode="numeric" required step="1" min="'+min+'" max="10000000" name="'+name+'" value="'+value+'" aria-label="'+label+'">';
  d.innerHTML=`<style>
 #wbSetup{width:min(94vw,420px);margin:auto;padding:18px;border:none;border-radius:20px;color:#191919;background:white;max-height:90dvh;overflow:auto;overscroll-behavior:contain;box-sizing:border-box}
 #wbSetup::backdrop{background:#1119}
 #wbSetup h2{font-size:21px;margin:4px 0 10px}
 #wbSetup form{display:grid;gap:12px;font-size:14px}
 #wbSetup input:not([type=checkbox]){width:100%;min-width:0;min-height:40px;padding:6px;text-align:center;border-radius:10px;box-sizing:border-box;border:1px solid #ccd5d1;font-size:16px}
 #wbSetup label{display:flex;gap:8px;align-items:center;margin:0;color:inherit;font-size:14px}
 #wbSetup label input:not([type=checkbox]){width:43%;margin-left:auto}
 #wbSetup input[type=checkbox]{width:20px;height:20px;accent-color:#087554}
 #wbSetup .thresholds{display:grid;grid-template-columns:1.2fr 1fr 1fr;gap:6px;align-items:center}
 #wbSetup small{color:#52665e;text-align:center}
 #wbSetup strong{display:block;overflow-wrap:anywhere}
 #wbSetup [role=alert]{color:#a11}#wbSetup [role=alert]:empty{display:none}
 #wbSetup [hidden]{display:none!important}
 </style>
 <small></small><h2 id="wbSetupTitle">Настройте новую кампанию</h2>
 <form><div><strong></strong><div class="muted"></div></div>
 <label>Лимит в день, ₸ ${input('dailyLimit','',1,'Лимит в день, ₸')}</label>
 ${c.byPrice?'<div>Автозапуск по цене · задан в «Ценах»</div>':'<label><input type="checkbox" name="scheduleEnabled"> Автозапуск <input type="time" hidden name="startTime" value="09:00" aria-label="Время запуска"></label>'}
 <div class="thresholds"><span></span><small>Каждые, пок.</small><small>Мин., шт.</small>
 <b>Клики</b>${input('clickMinViews',100,1,'Показы для кликов')}${input('minClicks',1,0,'Минимум кликов')}
 <b>Корзина</b>${input('minSamples',200,1,'Показы для корзин')}${input('minCarts',1,0,'Минимум корзин')}
 <b>Иммунитет</b>${input('immunityViews',1000,1,'Показы после заказа')}<small>—</small></div>
 <label><input type="checkbox" name="autoExclude"> Автоисключение</label>
 <div role="alert"></div><button class="btn dark" type="submit">Сохранить и продолжить</button></form>`;
  const f=d.querySelector('form'),a=f.elements,b=f.querySelector('button'),note=f.querySelector('[role=alert]');
  d.querySelector('small').textContent=(window.WB3_ONLY?'WB3':c.market==='WB'?'WB1':c.market)+' · № '+c.id+(items.length>1?' · Осталось '+items.length:'');
  f.querySelector('strong').textContent=c.name||'Кампания № '+c.id;
  f.querySelector('.muted').textContent=[...(c.codes||[]),...(c.articles||[]),Number(c.status)===9?'Уже работает в WB':''].filter(Boolean).join(' · ');
  if(a.scheduleEnabled)a.scheduleEnabled.onchange=()=>{a.startTime.hidden=!a.scheduleEnabled.checked;a.startTime.required=a.scheduleEnabled.checked};
  f.onsubmit=async e=>{
   e.preventDefault();if(saving)return;
   const body={scheduleEnabled:!!a.scheduleEnabled?.checked,startTime:a.startTime?.value,autoExclude:a.autoExclude.checked};
   for(const n of f.querySelectorAll('input[type=number]'))body[n.name]=n.valueAsNumber;
   saving=true;b.disabled=true;b.textContent='Сохраняю…';note.textContent='';
   try{
    const result=await adsApi(path(c.market)+'/'+c.id,{method:'PUT',body:JSON.stringify(body),signal:AbortSignal.timeout(20000)});
    if(result.ok!==true)throw Error('Сохранение не подтверждено');
    queues.set(c.market,queues.get(c.market).filter(x=>key(x)!==key(c)));
    display();
    if(document.querySelector('#ads.active')&&adsMarket===c.market)queueAdsRender();
   }catch(err){note.textContent=err.message||'Не удалось сохранить';b.disabled=false;b.textContent='Повторить сохранение'}
   finally{saving=false;void check()}
  };
  document.body.append(d);d.showModal();
 }
 async function check(){
  if(!started||document.hidden||saving)return;
  if(checking){again=true;return}
  checking=true;
  const markets=window.WB3_ONLY?['WB']:window.unifiedWarehouseEnabled?['WB','WB2','WB3']:['WB','WB2'];
  try{
   await Promise.allSettled(markets.map(async market=>{
    const r=await adsApi(path(market),{cache:'no-store',signal:AbortSignal.timeout(12000)});
    if(saving||!Array.isArray(r.items))return;
    queues.set(market,r.items.map(item=>({...item,market})));
    display();
   }));
  }finally{checking=false;if(again){again=false;void check()}}
 }
 window.checkWbSetup=check;
 window.startWbSetup=()=>{
  if(started)return;started=true;
  document.addEventListener('visibilitychange',check);window.addEventListener('online',check);
  setInterval(check,30000);void check();
 };
})();
