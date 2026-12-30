import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const source = readFileSync(new URL('../../kaspi-campaign-workbench.js',import.meta.url),'utf8');
const html = readFileSync(new URL('../../index.html',import.meta.url),'utf8');
const linkSource = html.slice(html.indexOf('function kaspiAdLinkKey('),html.indexOf('function kaspiAdsMatchProduct('));
const at = Date.parse('2026-11-18T15:00:00+05:00'), day = 86400000;
class Clock extends Date { static now() { return at; } }
const product = {id:'p',name:'Брелок',kaspi:'A',cost:120};
const other = {id:'q',name:'Без рекламы',kaspi:'B',cost:120};
function mount(batches, tests = {}, orders = [], connection = {}, extra = {}, startView = 'campaigns', viewNode = null) {
  const handlers = {}, docHandlers={};
  let hidden = Boolean(startView);
  const panel = Object.assign(viewNode||{},{innerHTML:'',closest:()=>hidden ? {} : null,contains:node=>!!node,querySelectorAll:()=>[],
    addEventListener(type,handler){handlers[type]=handler},
    input(target){handlers.input({target})},
    pointer(type,target){handlers[type]({target})},
    browserEvent(type){docHandlers[type]?.({})},
    pick(campaign,sku){handlers.change({target:{dataset:{kaCampaignProduct:campaign},value:'sku:'+sku}})},
    inspect(campaign='42:19',sku='A'){this.pick(campaign,sku);return this.expand({kaCampaign:campaign})},
    change(kaChoice,value){handlers.change({target:{dataset:{kaChoice},value}})},
    querySelector(){return this.content ||= {innerHTML:''}},
    click(dataset){handlers.click({preventDefault(){},target:{closest:()=>({dataset})}})},
    submit(form,submitter){return handlers.submit({preventDefault(){},target:form,submitter})},
    expand(dataset) {
      const body = {innerHTML:'',hasAttribute:()=>false,setAttribute(){}};
      handlers.toggle({target:{open:true,dataset,querySelector:()=>body,querySelectorAll:()=>[]}});
      return body.innerHTML;
    },
  });
  const c = {
    Date:Clock, URLSearchParams, window:{}, MILLIONER_API:'', requireWarehouseEditReady:()=>true,
    document:{head:{append(){}},createElement:()=>({}),getElementById:id=>id==='kaspiCampaignWorkbench'?panel:null,addEventListener(type,handler){docHandlers[type]=handler}},
    state:{settings:{kaspiPriceTests:tests},kaspiAdExpenses:batches,products:[product,other]}, esc:String,
    prod:id=>[product,other].find(item=>item.id===id), kaspiAdsMatchProduct:line=>line.sku==='A'?product:null,
    apiJson:async()=>({orders,historyCoverage:[{market:'Kaspi',from:at-40*day,to:at-4*3600000}]}),
    ...extra,
  };
  vm.runInNewContext(linkSource+source,c);
  c.window.renderKaspiCampaignWorkbench(connection);
  hidden = false;
  if (startView) panel.change('view',startView);
  panel.redraw = () => c.window.renderKaspiCampaignWorkbench(connection);
  return panel;
}

test('live campaign metrics fill orders and bid by SKU and the selected dates while preserving an explicit zero', async () => {
  let calls=0;
  const panel=mount([batch(19,1,[{date:'2026-11-17',sku:'A',amount:40,clicks:2}])],{},[],{},{
    adsApi:async url=>{
      if(url.endsWith('/identities'))return {items:[],pending:0};
      calls++;
      const query=new URL(url,'https://warehouse.example').searchParams;
      assert.equal(query.get('from'),'2026-10-19');
      assert.equal(query.get('to'),'2026-11-17');
      return {accountId:'42',campaignId:'19',from:query.get('from'),to:query.get('to'),
        products:[{sku:'A',orders:0,bid:15,clicks:3}]};
    },
  });
  await new Promise(resolve=>setImmediate(resolve));
  const html=panel.inspect();
  assert.match(html,/<small>Заказы<\/small><b>0<\/b>/);
  assert.match(html,/<small>Ставка ✎<\/small><b>15<\/b>/);
  assert.match(html,/<small>Клики<\/small><b>3<\/b>/);
  panel.click({kaSort:'clicks'});
  assert.equal(calls,1);
});

test('live order statistics refresh a recommendation without changing the bid', async () => {
  let supplyStats;
  const panel=mount([batch(19,1,[{date:'2026-11-17',sku:'A',amount:400,clicks:30}])],{},[],{},{
    adsApi:async url=>{
      if(url.endsWith('/identities')) return {items:[],pending:0};
      return new Promise(resolve=>{supplyStats=resolve;});
    },
  });
  const campaign={kaCampaign:'42:19'};
  assert.match(panel.inspect(),/class="kaw-name"><b>Брелок/);
  supplyStats({accountId:'42',campaignId:'19',from:'2026-10-19',to:'2026-11-17',
    products:[{sku:'A',orders:0,clicks:30,bid:15}]});
  await new Promise(resolve=>setImmediate(resolve));
  assert.match(panel.inspect(),/class="kaw-name kaw-review"><b>Брелок/);
  const details=panel.expand({kaProduct:JSON.stringify(['42:19','A','p',product.name])});
  assert.match(details,/Снизить ставку/);
  assert.match(details,/Ставка <b>15 ₸/);
});

test('review and unlinked names have different styling, and a price edit opens a prefilled test',async()=>{
  const item={...product,kaspiPrice:1200};
  let saved=0;
  const panel=mount([batch(19,1,[
    {date:'2026-11-17',sku:'A',name:'Market title',amount:40,views:1000,clicks:2},
    {date:'2026-11-17',sku:'unmatched',name:'Long external marketplace title',amount:10},
  ])],{},[],{},{
    prod:id=>id===item.id?item:null,
    window:{kaspiAdvertisingPrices:{
      load:async()=>({rows:[{productId:'p',price:1200}]}),
      save:async(id,price)=>{saved++;assert.equal(id,'p');item.kaspiPrice=price;return {previous:1200,price}},
    }},
    FormData:class {constructor(form){this.values=form.values}get(key){return this.values[key]}},
  });
  await new Promise(resolve=>setImmediate(resolve));
  const html=panel.inspect();
  assert.match(html,/class="kaw-name kaw-review"><b>Брелок/);
  assert.doesNotMatch(html,/Проверить карточку/);
  assert.match(panel.inspect('42:19','unmatched'),/class="kaw-name kaw-unlinked"><small>Нужна привязка<\/small><b>Long external marketplace title<\/b>/);
  const unlinked=panel.expand({kaProduct:JSON.stringify(['42:19','unmatched','','Нет привязки · unmatched'])});
  assert.match(unlinked,/Long external marketplace title/);
  assert.doesNotMatch(unlinked,/data-ka-price=/);
  const key=JSON.stringify(['42:19','A','p',item.name]);
  panel.inspect();
  panel.click({kaPrice:key});
  assert.match(panel.innerHTML,/name="price".*value="1200"/);
  const status={textContent:''};
  const form={dataset:{kaPriceForm:key},values:{price:'1100'},querySelector:()=>status,querySelectorAll:()=>[]};
  await panel.submit(form);
  assert.equal(saved,1);
  assert.match(panel.innerHTML,/data-ka-test="p"/);
  assert.match(panel.innerHTML,/name="before".*value="1200"/);
  assert.match(panel.innerHTML,/name="after".*value="1100"/);
  assert.match(panel.innerHTML,/Начни тест после обновления цены в магазине/);
});

function batch(campaign, importedAt, lines, date = '2026-11-17') {
  return {id:'kaspi-auto-42-'+campaign+'-'+date,sourceKey:'same name',campaignName:'Одинаковое название',fromDate:date,toDate:date,importedAt,lines};
}

test('column buttons sort cached metrics both ways with unknown profit after signed and zero values', async () => {
  let financeReads=0;
  const panel=mount([batch(19,1,[
    {date:'2026-11-17',sku:'A',name:'Alpha',amount:200,clicks:10,orders:1,bid:20},
    {date:'2026-11-17',sku:'B',name:'Beta',amount:100,clicks:20,orders:1,bid:10},
    {date:'2026-11-17',sku:'C',name:'Gamma',amount:50},
    {date:'2026-11-17',sku:'D',name:'Delta',amount:0,clicks:0,orders:0,bid:3},
  ])],{},[],{},{
    kaspiAdsMatchProduct:line=>({id:line.sku,name:line.name}),
    prod:id=>({id,name:id,kaspi:id,cost:120}),
    window:{kaspiAdOrderModel:async()=>{
      financeReads++;
      return {byCode:new Map([['111',{code:'111',lines:[{productId:'A',profit:300}]}],
        ['222',{code:'222',lines:[{productId:'B',profit:0}]}]]),products:[{productId:'A',profit:100,qty:2},{productId:'B',profit:-100,qty:1},{productId:'C',profit:500,qty:2,unknownCost:true},{productId:'D',profit:0,qty:0}]};
    }},
  });
  await new Promise(resolve=>setImmediate(resolve));
  const names=()=>[...panel.expand({kaCampaign:'42:19'}).matchAll(/<option value="sku:[^"]+"(?: selected)?>([^<]*)<\/option>/g)].map(match=>match[1]);
  assert.deepEqual(names(),['Alpha','Beta','Gamma','Delta']);
  for (const key of ['spend','clicks','orders','bid','profit']) assert.match(panel.innerHTML,new RegExp('data-ka-sort="'+key+'"'));
  panel.click({kaSort:'clicks'});
  assert.deepEqual(names(),['Beta','Alpha','Delta','Gamma']);
  panel.click({kaSort:'clicks'});
  assert.deepEqual(names(),['Delta','Alpha','Beta','Gamma']);
  panel.click({kaSort:'orders'});
  assert.deepEqual(names(),['Alpha','Beta','Delta','Gamma']);
  panel.click({kaSort:'bid'});
  assert.deepEqual(names(),['Alpha','Beta','Delta','Gamma']);
  panel.click({kaSort:'profit'});
  assert.deepEqual(names(),['Alpha','Delta','Beta','Gamma']);
  panel.click({kaSort:'profit'});
  assert.deepEqual(names(),['Beta','Delta','Alpha','Gamma']);
  assert.match(panel.inspect('42:19','C'),/<small>Прогноз ≈<\/small><b>—<\/b>/);
  assert.equal(financeReads,1);
});

test('one campaign snapshot replaces its earlier rows while campaigns with the same name stay separate', () => {
  const panel = mount([
    batch(18,1,[{date:'2026-11-17',sku:'A',amount:100}]),
    batch(18,2,[]),
    batch(19,3,[{date:'2026-11-17',sku:'A',amount:40}]),
    batch(20,4,[{date:'2026-11-17',sku:'A',amount:10}]),
  ]);
  assert.equal((panel.innerHTML.match(/class="kaw-campaign"/g)||[]).length,2);
  assert.match(panel.innerHTML,/Расход 50 ₸/);
  assert.doesNotMatch(panel.innerHTML,/140 ₸|Снизить ставку/);
});

test('past campaigns and Kaspi products without ads are reachable without preparing closed cards', () => {
  const panel = mount([
    batch(18,1,[{date:'2026-11-16',sku:'A',amount:100}], '2026-11-16'),
    batch(19,2,[{date:'2026-11-17',sku:'A',amount:40,views:12,clicks:2}]),
  ]);
  assert.match(panel.innerHTML,/data-ka-campaign="42:19"/);
  assert.doesNotMatch(panel.innerHTML,/data-ka-campaign="42:18"|data-ka-product=/);
  const closedProduct = panel.inspect();
  assert.match(closedProduct, /data-ka-product=/);
  assert.match(closedProduct, /<small>Расход<\/small><b>40<\/b>/);
  assert.match(closedProduct, /<small>Клики<\/small><b>2<\/b>/);
  assert.match(closedProduct, /<small>Заказы<\/small><b>—<\/b>/);
  assert.match(closedProduct, /<small>Ставка ✎<\/small>/);
  assert.doesNotMatch(closedProduct, /Цена клика/);
  panel.click({kaBid:JSON.stringify(['42:19','A','p',product.name])});
  assert.match(panel.innerHTML,/data-ka-bid-form=/);
  assert.match(panel.innerHTML,/name="bid" type="number" min="3"/);
  panel.click({kaBidCancel:JSON.stringify(['42:19','A','p',product.name])});
  assert.doesNotMatch(panel.innerHTML,/data-ka-bid-form=/);
  const body = panel.expand({kaProduct:JSON.stringify(['42:19','A','p',product.name])});
  assert.match(body, /Клики <b>2<\/b>/);
  assert.match(body, /нет полной статистики рекламных заказов/);
  panel.click({kaHistory:'history'});
  assert.match(panel.innerHTML,/data-ka-campaign="42:18"/);
  assert.doesNotMatch(panel.innerHTML,/data-ka-campaign="42:19"/);
  assert.doesNotMatch(panel.expand({kaCampaign:'42:18'}), /data-ka-bid=/);
  panel.click({kaMode:'catalog'});
  assert.match(panel.innerHTML,/<b>Без рекламы<\/b>/);
  assert.doesNotMatch(panel.innerHTML,/<b>Брелок<\/b>/);
  assert.match(panel.expand({kaProduct:JSON.stringify(['catalog','B','q',other.name])}), /data-ka-open-test="q"/);
});

test('an empty confirmed day keeps campaigns from the previous report in history', () => {
  const panel = mount([batch(18,1,[{date:'2026-11-16',sku:'A',amount:100}], '2026-11-16')], {}, [], {confirmedDays:['2026-11-17']});
  assert.doesNotMatch(panel.innerHTML,/data-ka-campaign="42:18"/);
  panel.click({kaHistory:'history'});
  assert.match(panel.innerHTML,/data-ka-campaign="42:18"/);
});

test('an active test shows the first day and compares six orders with four over matching hours', async () => {
  const startedAt = at-6*3600000, orders = [];
  for(let i=0;i<6;i++) orders.push({market:'Kaspi',productId:'p',orderId:'new'+i,creationDate:startedAt+3600000+i});
  for(let i=0;i<4;i++) orders.push({market:'Kaspi',productId:'p',orderId:'old'+i,creationDate:startedAt-14*day+3600000+i});
  orders.push({...orders[0],entryId:'second line'});
  orders.push({market:'Kaspi',productId:'p',orderId:'outside',creationDate:at-14*day+100});
  const panel=mount([batch(18,1,[{date:'2026-11-17',sku:'A',amount:100,clicks:80,orders:1,score:5}])],
    {p:{productId:'p',startedAt,days:14,before:5990,after:5490}},orders);
  await new Promise(resolve=>setImmediate(resolve));
  panel.click({kaMode:'tests'});
  assert.doesNotMatch(panel.innerHTML,/День 1\/14/);
  const details=panel.expand({kaProduct:JSON.stringify(['tests','','p',product.name])});
  assert.match(details,/День 1\/14/);
  assert.match(details,/Заказы: 4 → 6 · \+50%/);
  assert.doesNotMatch(panel.innerHTML,/Попробуй ставку/);
});

test('total profit uses the selected report period without advertising order IDs or repeated ad deduction',async()=>{
  const calls=[];
  const panel=mount([
    batch(19,1,[{date:'2026-11-17',sku:'A',amount:40,orders:3}]),
    batch(20,1,[{date:'2026-11-17',sku:'A',amount:60,orders:1}]),
  ],{},[],{},{window:{kaspiAdOrderModel:async (orders,range)=>{
    calls.push(range);
    return {products:[{productId:'p',profit:450,qty:7}],byCode:new Map()};
  }}});
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(calls.length,1);
  assert.equal(calls[0].from,'2026-10-19');assert.equal(calls[0].to,'2026-11-17');
  assert.match(panel.inspect(),/<small>Прогноз ≈<\/small><b>450<\/b>/);
  assert.match(panel.inspect('42:20'),/<small>Прогноз ≈<\/small><b>450<\/b>/);
  assert.match(panel.innerHTML,/Прогноз по заказам ≈ 450/);
  assert.doesNotMatch(panel.innerHTML,/Прогноз по заказам ≈ 900|номера рекламных заказов/);
  const body=panel.expand({kaProduct:JSON.stringify(['42:19','A','p',product.name])});
  assert.match(body,/Расчёт по всем заказам Kaspi/);
  assert.doesNotMatch(body,/Окупается до <b>(?!—)/);
  panel.click({kaDays:'7'});
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(calls[1].from,'2026-11-11');assert.equal(calls[1].to,'2026-11-17');
});

test('incomplete order history stays unknown and unallocated operations mark product profit preliminary',async()=>{
  for(const snapshot of [
    {historyIncomplete:true,products:[],returns:[]},
    {products:[{productId:'p',profit:-40,qty:0}],incomplete:true},
    {products:[{productId:'p',profit:200,qty:2,unknownCost:true}],returns:[]},
  ]){
    const panel=mount([batch(19,1,[{date:'2026-11-17',sku:'A',amount:40,orders:0}])],{},[],{},
      {window:{kaspiAdOrderModel:async()=>snapshot}});
    await new Promise(resolve=>setImmediate(resolve));
    const html=panel.inspect();
    if(snapshot.incomplete){assert.match(html,/<small>Прогноз ≈<\/small><b>-40\*<\/b>/);assert.match(panel.innerHTML,/Прогноз предварительный/)}
    else assert.match(html,/<small>Прогноз ≈<\/small><b>—<\/b>/);
  }
});

test('starting a test records before and after but never changes the product price',async()=>{
  const tests={};let saved=0,priceWrites=0;
  const panel=mount([batch(19,1,[{date:'2026-11-17',sku:'A',amount:40}])],tests,[],{},{
    save:()=>{saved++},
    window:{kaspiAdvertisingPrices:{load:async()=>({rows:[]}),save:async()=>{priceWrites++;}}},
    FormData:class{constructor(form){this.values=form.values}get(key){return this.values[key]}},
  });
  panel.inspect();
  panel.click({kaOpenTest:'p'});
  const body=panel.expand({kaProduct:JSON.stringify(['42:19','A','p',product.name])});
  assert.match(body,/Кнопка «Начать» не меняет цену/);
  await panel.submit({dataset:{kaTest:'p'},values:{before:'690',after:'590',days:'14'}});
  assert.equal(saved,1);assert.equal(priceWrites,0);
  assert.equal(tests.p.before,690);assert.equal(tests.p.after,590);assert.equal(tests.p.days,14);
});

test('an active price test warns when its target differs from the warehouse price without changing either',async()=>{
 const item={...product,kaspiPrice:690};
 const t={productId:'p',name:item.name,startedAt:at-3600000,days:14,before:690,after:590};
 const panel=mount([], {p:t},[],{}, {prod:()=>item});
 panel.click({kaMode:'tests'});
 const body=panel.expand({kaProduct:JSON.stringify(['tests','','p',item.name])});
 assert.match(body,/В прайсе склада 690 ₸, в тесте 590 ₸/);
 assert.match(body,/заверши тест и начни заново/);
 assert.equal(item.kaspiPrice,690);assert.equal(t.after,590);
});

test('confirmed code evidence refreshes previously unlinked campaign rows without saving warehouse products',async()=>{
 let saved=0;
 const panel=mount([batch(19,1,[{date:'2026-11-17',sku:'186427214',name:'Цветочные кошки ЦКЧ',amount:20}])],{},[],{}, {
  kaspiAdsMatchProduct:line=>line.kaspiMerchantSkus?.includes('897281226')?product:null,
  adsApi:async url=>url.endsWith('/identities')?{items:[{productCode:'186427214',merchantSkus:['897281226']}],pending:0}
    :{accountId:'42',campaignId:'19',from:'2026-10-19',to:'2026-11-17',products:[]},
  save:()=>{saved++},
 });
 await new Promise(resolve=>setImmediate(resolve));
 const html=panel.inspect('42:19','186427214');
 assert.match(html,/class="kaw-name"><b>Брелок/);assert.doesNotMatch(html,/Нет привязки/);
 const body=panel.expand({kaProduct:JSON.stringify(['42:19','186427214','p',product.name])});
 assert.match(body,/Код рекламы Kaspi · 186427214/);assert.match(body,/Артикул продавца · 897281226/);
 assert.equal(saved,0);assert.equal(product.kaspi,'A');
});

test('an unlinked Kaspi ad can be assigned and removed from the campaign without editing the product',async () => {
  const state={settings:{},products:[product,other],kaspiAdExpenses:[batch(19,1,[
    {date:'2026-11-17',sku:'186427214',name:'Цветочные кошки ЦКЧ',amount:20},
  ])]};
  let saves=0;
  const panel=mount([],{},[],{},{
    state,save:()=>saves++,kaspiAdsMatchProduct:line=>{
      const chosen=state.settings.kaspiAdProductLinks?.[JSON.stringify(['sku',line.sku])];
      return state.products.find(item=>item.id===chosen)||null;
    },
  });
  const campaign={kaCampaign:'42:19'};
  assert.match(panel.inspect('42:19','186427214'),/Нужна привязка<\/small><b>Цветочные кошки ЦКЧ<\/b>/);
  const details=panel.expand({kaProduct:JSON.stringify(['42:19','186427214','','Нет привязки · 186427214'])});
  assert.match(details,/name="product"/);
  assert.match(details,/data-ka-link-search/);
  assert.match(details,/data-ka-link-pick="q" aria-pressed="false">Без рекламы · B<\/button>/);
  const key=JSON.stringify(['sku','186427214']);
  const form={dataset:{kaLinkForm:key},elements:{product:{value:'q'}}};
  await panel.submit(form);
  assert.equal(state.settings.kaspiAdProductLinks[key],'q');
  assert.match(panel.innerHTML,/<b>Без рекламы<\/b>/);
  assert.equal(other.kaspi,'B');
  const linked=panel.expand({kaProduct:JSON.stringify(['42:19','186427214','q','Без рекламы'])});
  assert.match(linked,/Снять ручную привязку/);
  await panel.submit(form,{value:'remove'});
  assert.equal(Object.hasOwn(state.settings.kaspiAdProductLinks,key),false);
  assert.match(panel.innerHTML,/Нужна привязка<\/small><b>Цветочные кошки ЦКЧ<\/b>/);
  assert.equal(saves,2);
});


test('campaign search matches article, and the inline picker filters warehouse names',()=>{
  const panel=mount([batch(19,1,[
    {date:'2026-11-17',sku:'A',amount:40,orders:0},
    {date:'2026-11-17',sku:'186427214',name:'Кошки',amount:20,orders:0},
  ])]);
  panel.input({value:'186427214',matches:selector=>selector==='.kaw-search'});
  assert.match(panel.content.innerHTML,/>Нужна привязка · Кошки<\/option>/);
  assert.doesNotMatch(panel.content.innerHTML,/<b>Брелок<\/b>/);
  const results={},confirm={},form={elements:{product:{value:'p'}},
    querySelector:selector=>selector==='[data-ka-link-results]'?results:confirm};
  panel.input({form,value:'без рекламы',matches:selector=>selector==='[data-ka-link-search]'});
  assert.match(results.innerHTML,/data-ka-link-pick="q"/);
  assert.doesNotMatch(results.innerHTML,/Брелок/);
  assert.equal(form.elements.product.value,'');
  assert.equal(confirm.disabled,true);
});

test('expensive zero-order ads recommend a bid change before a price cut and show unit costs',async()=>{
  const item={...product,kaspiPrice:990};
  const panel=mount([batch(19,1,[{date:'2026-11-17',sku:'A',amount:678.63,clicks:22,orders:0,score:5.05}])],{},[],{},{
    prod:id=>id==='p'?item:null,
    window:{kaspiAdOrderModel:async()=>({returns:[],products:[
      {productId:'p',qty:1,revenue:990,cost:600,fees:246.78,delivery:92.45,ads:678.63,profit:-535.41},
    ]})},
  });
  await new Promise(resolve=>setImmediate(resolve));
  const rows=panel.inspect();
  assert.match(rows,/class="kaw-name kaw-review"><b>Брелок<\/b><\/span>/);
  assert.doesNotMatch(rows,/Снизить ставку|kaw-progress/);
  const body=panel.expand({kaProduct:JSON.stringify(['42:19','A','p',product.name])});
  assert.match(body,/Снизить ставку/);
  assert.match(body,/Себестоимость \/ шт\. <b>600 ₸/);
  assert.match(body,/Цена без убытка с рекламой/);
  assert.match(body,/Оценка конверсии ниже 7/);
  assert.doesNotMatch(body,/можно протестировать снижение/);
});

test('positive submitted orders can show provisional profit while missing costs stay explicitly unknown',async()=>{
  for(const unknownCost of [false,true]){
    const panel=mount([batch(19,1,[{date:'2026-11-17',sku:'A',amount:40,orders:1}])],{},[],{},{
      window:{kaspiAdOrderModel:async()=>({historyIncomplete:true,incomplete:true,products:[
        {productId:'p',qty:2,profit:200,unknownCost},
      ]})},
    });
    await new Promise(resolve=>setImmediate(resolve));
    const rows=panel.inspect();
    const body=panel.expand({kaProduct:JSON.stringify(['42:19','A','p',product.name])});
    if(unknownCost){
      assert.match(rows,/<small>Прогноз ≈<\/small><b>—<\/b>/);
      assert.match(body,/неизвестна себестоимость/);
    }else{
      assert.match(rows,/<small>Прогноз ≈<\/small><b>200\*<\/b>/);
      assert.match(body,/только загруженные заказы/);
    }
  }
});

test('a negative product without ad spend keeps its name visible and explains the context inside',async()=>{
  const panel=mount([batch(19,1,[
    {date:'2026-11-16',sku:'A',amount:0,clicks:0,orders:0},
    {date:'2026-11-17',sku:'B',amount:40,clicks:2,orders:0},
  ])],{},[],{},{
    window:{kaspiAdOrderModel:async()=>({returns:[],products:[{productId:'p',qty:1,profit:-20}]})},
  });
  await new Promise(resolve=>setImmediate(resolve));
  const rows=panel.inspect();
  assert.match(rows,/class="kaw-name"><b>Брелок<\/b><\/span>/);
  assert.doesNotMatch(rows,/Мало данных|kaw-progress/);
  const body=panel.expand({kaProduct:JSON.stringify(['42:19','A','p',product.name])});
  assert.match(body,/Мало данных/);
  assert.match(body,/нет расхода и кликов/);
});

test('weekly price uses half the unit cost with a 100 ₸ minimum and rejects a lower price',async()=>{
  const days=Array.from({length:7},(_,i)=>'2026-11-'+(11+i));
  const cases=[
    {cost:120,current:990,price:356,profit:100},
    {cost:500,current:990,price:945,profit:250},
    {cost:500,current:945,price:null,profit:250},
  ];
  for (const {cost,current,price,profit} of cases) {
    const item={...product,kaspiPrice:current,cost};
    let writes=0;
    const panel=mount(days.map(date=>batch(19,1,[{
      date,sku:'A',amount:10,views:90,clicks:8,orders:0,bid:3,score:8,
    }],date)),{},[],{confirmedDays:days},{
      prod:id=>id==='p'?item:null,
      productAvailableStock:()=>20,
      FormData:class {constructor(form){this.values=form.values}get(key){return this.values[key]}},
      window:{
        kaspiAdvertisingPrices:{load:async()=>({rows:[]}),save:async()=>{writes++;}},
        kaspiAdOrderModel:async()=>({returns:[],products:[
          {productId:'p',qty:2,revenue:2000,cost:200,fees:400,delivery:200,ads:70,profit:1330},
        ]}),
      },
    });
    panel.click({kaMode:'tests'});
    await new Promise(resolve=>setImmediate(resolve));
    if (price==null) {
      assert.doesNotMatch(panel.innerHTML,/>Тест на 14 дней</);
      continue;
    }
    assert.match(panel.innerHTML,/>Тест на 14 дней</);
    const key=JSON.stringify(['42:19','A','p',product.name]);
    assert.ok(panel.expand({kaProduct:key}).includes(current+' ₸ → '+price+' ₸ · ≥'+profit+' ₸'));
    panel.click({kaPrice:key});
    assert.match(panel.innerHTML,new RegExp('name="price"[^>]+value="'+price+'"'));
    const status={};
    await panel.submit({dataset:{kaPriceForm:key},values:{price:String(price-1)},querySelector:()=>status});
    assert.ok(status.textContent.includes(price+' ₸'));
    assert.ok(status.textContent.includes(profit+' ₸'));
    item.cost=0;
    await panel.submit({dataset:{kaPriceForm:key},values:{price:String(price)},querySelector:()=>status});
    assert.match(status.textContent,/себестоимость.*равна нулю/);
    assert.equal(writes,0);
  }
});

test('missing warehouse cost lights up just the name, explains the block and prevents a lower price',async()=>{
  const days=Array.from({length:7},(_,i)=>'2026-11-'+(11+i));
  const item={...product,kaspiPrice:990,cost:0};
  let writes=0;
  const panel=mount(days.map(date=>batch(19,1,[{date,sku:'A',amount:10,views:90,clicks:8,orders:0,bid:3}],date)),{},[],{confirmedDays:days},{
    prod:id=>id==='p'?item:null,
    productAvailableStock:()=>20,
    FormData:class {constructor(form){this.values=form.values}get(key){return this.values[key]}},
    window:{
      kaspiAdvertisingPrices:{load:async()=>({rows:[]}),save:async()=>{writes++;}},
      kaspiAdOrderModel:async()=>({returns:[],products:[
        {productId:'p',qty:2,revenue:2000,cost:240,fees:400,delivery:200,ads:70,profit:1290},
      ]}),
    },
  });
  panel.click({kaMode:'tests'});
  await new Promise(resolve=>setImmediate(resolve));
  const key=JSON.stringify(['42:19','A','p',product.name]);
  assert.match(panel.innerHTML,/class="kaw-name kaw-cost-error"><b>Брелок<\/b><\/span>/);
  assert.doesNotMatch(panel.innerHTML,/>Тест на 14 дней</);
  const detail=panel.expand({kaProduct:key});
  assert.match(detail,/равна нулю или не указана/);
  assert.doesNotMatch(detail,/data-ka-open-test/);
  const status={};
  await panel.submit({dataset:{kaPriceForm:key},values:{price:'590'},querySelector:()=>status});
  assert.match(status.textContent,/снижение цены для теста заблокировано/);
  assert.equal(writes,0);
});

test('bid history excludes a confirmed switch day and calculates daily views and the actual CPC',()=>{
  const days=['2026-11-16','2026-11-17'];
  const panel=mount(days.map((date,i)=>batch(19,1,[{
    date,sku:'A',amount:i?100:45,views:i?900:180,clicks:i?20:5,bid:i?30:24,
  }],date)),{},[],{
    confirmedDays:days,bidChanges:[{accountId:'42',campaignId:'19',sku:'A',bid:30,at:at-day}],
  });
  panel.inspect();
  const body=panel.expand({kaProduct:JSON.stringify(['42:19','A','p',product.name])});
  assert.match(body,/24 ₸<\/b> · дней 1 · показы\/день 180 · клики\/день 5 · расход 45 ₸ · клик 9 ₸/);
  assert.match(body,/Дней вне сравнения[^:]*: 1/);
  assert.match(body,/подтверждена ставка 30 ₸/);
  assert.doesNotMatch(body,/показы\/день 900/);
});

test('weekly bid suggestion uses the live bid and stops proposing changes after a confirmed adjustment',async()=>{
  const days=Array.from({length:7},(_,i)=>'2026-11-'+(11+i));
  let writes=0;
  const panel=mount(days.map(date=>batch(19,1,[{
    date,sku:'A',amount:10,views:10,clicks:1,orders:0,bid:18,score:9,
  }],date)),{},[],{confirmedDays:days},{
    adsApi:async (url,options)=>{
      if (url.endsWith('/identities')) return {items:[],pending:0};
      if (options?.method==='PUT') {writes++;return {bid:15};}
      const dates=new URL(url,'https://warehouse.example').searchParams;
      return {accountId:'42',campaignId:'19',from:dates.get('from'),to:dates.get('to'),
        products:[{sku:'A',bid:18,score:9,clicks:7,orders:0}]};
    },
    FormData:class {constructor(form){this.values=form.values}get(key){return this.values[key]}},
  });
  const key=JSON.stringify(['42:19','A','p',product.name]);
  panel.click({kaMode:'tests'});
  await new Promise(resolve=>setImmediate(resolve));
  assert.match(panel.expand({kaProduct:key}),/Оценка ниже 10\. Ставка 18 ₸ → 15 ₸/);
  panel.click({kaBid:key});
  assert.match(panel.innerHTML,/name="bid"[^>]+value="15"/);
  assert.equal(writes,0);
  await panel.submit({dataset:{kaBidForm:key},values:{bid:'15'},querySelector:()=>({}),querySelectorAll:()=>[]});
  assert.equal(writes,1);
  assert.doesNotMatch(panel.innerHTML,/data-ka-product=/);
});

test('Kaspi opens the wide profit table and still lets users switch to campaigns',()=>{
  const panel=mount([batch(19,1,[{date:'2026-11-17',sku:'A',amount:40,clicks:2}])],{},[],{},{},null);
  assert.match(panel.innerHTML, /<select[^>]+data-ka-choice="view"[^>]*><option value="profit" selected>Таблица<\/option>/);
  assert.match(panel.innerHTML, /Таблица · текущая и 4 прошлые недели/);
  assert.doesNotMatch(panel.innerHTML, /data-ka-choice="days"/);
  panel.change('view','campaigns');
  assert.match(panel.innerHTML, /<option value="campaigns" selected>/);
  panel.redraw();
  assert.match(panel.innerHTML, /<option value="campaigns" selected>/);
  panel.change('view','profit');
  assert.match(panel.innerHTML, /Таблица · текущая и 4 прошлые недели/);
});

test('narrow screens retain the wide scrollable grid in both page and full-screen modes',()=>{
 let full=false;
 const outer={clientWidth:390,classList:{toggle(key,value){assert.equal(key,'kaw-profit-full');full=value;}}};
 const node={innerHTML:'',closest:()=>null,contains:()=>false,querySelector:()=>null,querySelectorAll:()=>[]};
 const panel=mount([],{},[],{},{
  document:{head:{append(){}},createElement:()=>({}),getElementById:id=>({kaspiCampaignWorkbench:node,adsKaspiPanel:outer})[id]},
 },null,node);
 assert.doesNotMatch(source,/kaw-fit-tab/);
 assert.match(source,/\.kaw-profit-grid \{[^}]*min-width:920px/);
 assert.match(source,/\.kaw-profit-scroll \{[^}]*overflow-x:auto/);
 assert.equal(full,false);
 panel.click({kaProfitFull:'1'});
 assert.equal(full,true);
 panel.click({kaProfitFull:'1'});
 assert.equal(full,false);
 panel.click({kaProfitFull:'1'});
 panel.change('view','campaigns');
 assert.equal(full,false);
});

test('compact Kaspi controls switch sections and dates without recommendation filters without changing ads',()=>{
  const panel=mount([batch(19,1,[{date:'2026-11-17',sku:'A',amount:40,clicks:2}])]);
  assert.match(panel.innerHTML, /data-ka-choice="view"[^>]*>.*Таблица.*Кампании.*Без рекламы.*Тесты.*История кампаний/);
  assert.doesNotMatch(panel.innerHTML, /data-ka-choice="filter"|data-ka-filter|Фильтр товаров/);
  assert.match(panel.innerHTML, /aria-label="Поиск товаров Kaspi"/);
  assert.doesNotMatch(panel.innerHTML, /aria-label="Рекомендации"|Причина отсутствия прибыли|Кампании с активностью в последней выгрузке/);
  panel.change('days','7');
  assert.match(panel.innerHTML, /<option value="7" selected>7 дней/);
  panel.change('view','tests');
  assert.match(panel.innerHTML, /<option value="tests" selected>/);
  assert.doesNotMatch(panel.innerHTML, /data-ka-choice="days"|data-ka-choice="filter"/);
  assert.doesNotMatch(panel.innerHTML, /<option value="weekly"/);
  panel.change('view','profit');
  assert.match(panel.innerHTML, /<option value="profit" selected>/);
  panel.change('view','history');
  assert.match(panel.innerHTML, /<option value="history" selected>/);
  assert.match(panel.innerHTML, /<option value="7" selected>/);
  assert.doesNotMatch(panel.innerHTML, /data-ka-choice="filter"/);
  assert.match(html, /<details class="kaspi-load" id="kaspiLoadDetails">[\s\S]*?История загрузок[\s\S]*?<\/details>/);
  assert.match(html, /body:has\(#ads\.active #adsKaspiPanel:not\(\[hidden\]\)\) \.fab\{display:none\}/);
});

test('weekly report shows measured results and distinguishes confirmed and skipped actions',()=>{
 const panel=mount([],{},[],{},{
  state:{kaspiAdExpenses:[],products:[product],settings:{kaspiWeeklyReports:{1:{
    week:1,from:'2026-11-23',to:'2026-11-29',status:'done',
    comparison:{from:'2026-11-16',to:'2026-11-22',totals:{basis:'orders',orderCount:3,profit:650,products:[{productId:'p',profit:100}]}},
    totals:{basis:'orders',orderCount:5,spend:400,profit:850,products:[{productId:'p',profit:300}]},
    actions:[{productId:'p',before:36,bid:33,status:'applied'},{productId:'p',before:30,bid:27,status:'skipped'}],
    observed:[{productId:'p',before:null,bid:14}]
  }}}}
 });
 assert.doesNotMatch(panel.innerHTML,/<option value="weekly"/);
 panel.click({kaMode:'weekly'});
 assert.match(panel.innerHTML,/23–29\s*нояб\.\s*2026/);
 assert.match(panel.innerHTML,/Все заказы<\/th><td>3<\/td><td>5/);
 assert.match(panel.innerHTML,/Прогноз выше · 1/);
 assert.match(panel.innerHTML,/100 ₸ → ≈ 300 ₸ · <b class="kaw-positive">\+200 ₸/);
 assert.match(panel.innerHTML,/Kaspi подтвердил ставки · 1 из 2/);
 assert.match(panel.innerHTML,/36 ₸ → 33 ₸ · Kaspi подтвердил/);
 assert.match(panel.innerHTML,/План ставки 27 ₸ · пропущен/);
 assert.match(panel.innerHTML,/Kaspi подтвердил ставку 14 ₸ · прежняя неизвестна/);
 assert.doesNotMatch(panel.innerHTML,/Ставка — →/);
});

test('weekly profit shows four-week average and previous week without counting gaps or duplicate snapshots',()=>{
 const week=(index,from,to,profit,extra={})=>({week:index,from,to,
   totals:{basis:'orders',products:[{productId:'p',profit}]},...extra});
 const previous=week(4,'2026-11-16','2026-11-22',800);
 const reports={
  5:week(5,'2026-11-23','2026-11-29',200,{comparison:previous}),
  4:previous,
  3:week(3,'2026-11-09','2026-11-15',100),
  2:week(2,'2026-11-02','2026-11-08',0),
  1:week(1,'2026-10-26','2026-11-01',100),
  0:week(0,'2026-10-19','2026-10-25',9999)
 };
 const open=()=>{const panel=mount([],{},[],{},{state:{kaspiAdExpenses:[],products:[product],
   settings:{kaspiWeeklyReports:reports}}});panel.click({kaMode:'weekly'});return panel.innerHTML;};
 assert.match(open(),/К средней за 4 недели · ≈ 250 ₸ → ≈ 200 ₸ · <b class="kaw-negative">-50 ₸/);
 assert.match(open(),/К прошлой неделе · ≈ 800 ₸ → ≈ 200 ₸ · <b class="kaw-negative">-600 ₸/);
 reports[3].preliminary=true;
 assert.match(open(),/К средней за 4 недели · ≈ 250 ₸ → ≈ 200 ₸/);
 reports[3].missing=Array(7).fill('missing');
 reports[1].totals.products[0].profit=null;
 assert.match(open(),/К средней по 2 из 4 недель · ≈ 400 ₸ → ≈ 200 ₸/);
 delete reports[2];
 assert.match(open(),/К средней за 4 недели · мало данных<\/p><p>К прошлой неделе · ≈ 800 ₸ → ≈ 200 ₸/);
});

test('opens one product and shows dated actions with the following week result', async()=>{
 const firstWeek=Date.parse('2026-11-16T10:00:00+05:00');
 const panel=mount([],{},[],{},{
  state:{kaspiAdExpenses:[],products:[product],settings:{kaspiWeeklyReports:{2:{
   week:2,from:'2026-11-23',to:'2026-11-29',status:'done',totals:{products:[{productId:'p',profit:300}]}
  }}}},
  adsApi:async url=>{
   if (url.endsWith('/identities')) return {items:[]};
   assert.equal(url,'/api/kaspi-weekly-history?productId=p');
   return {weeks:[{from:'2026-11-23',to:'2026-11-29',basis:'orders',profit:300,orderCount:3,clicks:20,spend:100},
    {from:'2026-11-16',to:'2026-11-22',basis:'orders',profit:100,orderCount:1,clicks:10,spend:120}],
    bids:[{at:firstWeek,before:18,bid:15}],priceChanges:[{at:firstWeek+day,before:900,price:650}],
    prices:[],tests:[]};
  },
 });
 panel.click({kaMode:'weekly'});
 panel.click({kaWeeklyFilter:'all'});
 assert.match(panel.innerHTML,/data-ka-weekly-product="p"/);
 panel.click({kaWeeklyProduct:'p'});
 assert.match(panel.innerHTML,/Загружаю историю/);
 await new Promise(resolve=>setImmediate(resolve));
 const result=panel.innerHTML;
 assert.match(result,/Прогноз по заказам ≈ 300 ₸<\/b> · \+200 ₸ к предыдущей неделе/);
 assert.match(result,/цена клика 5 ₸/);
 const earlier=result.slice(result.indexOf('2026-11-16 – 2026-11-22'));
 assert.match(earlier,/Ставка 18 ₸ → 15 ₸ · Kaspi подтвердил/);
 assert.match(earlier,/Цена в прайсе 900 ₸ → 650 ₸/);
 panel.click({kaWeeklyBack:'1'});
 assert.match(panel.innerHTML,/Все товары/);
});

test('weekly outcomes use dated confirmed changes and order forecasts from the corresponding week',()=>{
 const monday=Date.parse('2026-11-23T00:00:00+05:00');
 const stats=(orderCount,profit)=>({basis:'orders',products:[{productId:'p',profit,orderCount}]});
 const rate={at:monday,before:18,bid:15,productId:'p',sku:'A',campaignId:'1'};
 const previous={week:monday,from:'2026-11-16',to:'2026-11-22',totals:stats(12,200),
   actions:[{...rate,status:'applied'},{...rate,bid:10,status:'skipped'}]};
 const report={week:monday+7*day,from:'2026-11-23',to:'2026-11-29',comparison:previous,totals:stats(9,300),
   weekBidChanges:[rate,{...rate,before:null,bid:14}],weekPriceChanges:[{productId:'p',at:monday+day,before:700,price:770}],
   priceTest:{productId:'p',before:770,after:690,startedAt:monday+7*day}};
 const panel=mount([],{},[],{},{state:{kaspiAdExpenses:[],products:[product],settings:{kaspiWeeklyReports:{a:previous,b:report}}}});
 panel.click({kaMode:'weekly'});
 const section=panel.innerHTML.split('Что изменили за неделю · 1')[1].split('</details>')[0];
 assert.equal(section.split('Ставка 18 ₸ → 15 ₸').length,2);
 assert.match(section,/Цена в прайсе 700 ₸ → 770 ₸/);
 assert.match(section,/Заказы за неделю 12 → 9/);
 assert.match(section,/Прибыль по заказам ≈ 200 ₸ → ≈ 300 ₸ · <b class="kaw-positive">\+100 ₸/);
 assert.doesNotMatch(section,/10 ₸|14 ₸|690 ₸/);
 assert.match(section,/Следующий шаг · начат тест цены/);
});

test('Kaspi flags zero free stock beside the product name and keeps positive and unlinked rows unmarked',()=>{
 const lines=[{date:'2026-11-17',sku:'A',amount:12},{date:'2026-11-17',sku:'unmatched',amount:13}];
 for(const stock of [0,4]){
   const panel=mount([batch(1,1,lines)],{},[],{},{productAvailableStock:()=>stock});
   const body=panel.inspect('42:1');
   assert.equal((body.match(/>Нет в наличии</g)||[]).length,stock===0?1:0);
 }
});

test('product table shows the current week and four full weeks, a matched-days change and unknown traffic without inventing zero',async()=>{
 const confirmedDays=Array.from({length:35},(_,i)=>new Date(at-(i+1)*day).toISOString().slice(0,10));
 const batchInput=batch(19,1,[{date:'2026-11-17',sku:'A',amount:40,clicks:10,views:500,carts:3,orders:0,bid:23}]);
 const panel=mount([batchInput],{},[],{confirmedDays}, {
  window:{kaspiAdOrderModel:(_orders,{to})=>({products:[{productId:'p',qty:2,ads:40,profit:to==='2026-11-17'?1500:to==='2026-11-10'?1200:1000}],incomplete:false})},
 });
 panel.change('view','profit');
 await new Promise(setImmediate);
 assert.match(panel.innerHTML,/Таблица · текущая и 4 прошлые недели/);
 assert.match(panel.innerHTML,/<span class="kaw-change up">\+25%<\/span>/);
 assert.equal((panel.innerHTML.match(/class="kaw-profit-week /g)||[]).length,5);
 assert.match(panel.innerHTML,/<span class="kaw-week-now">Текущая<\/span>16–17 нояб\./);
 assert.match(panel.innerHTML,/<div class="kaw-profit-scroll" tabindex="0" role="region"[^>]*data-ka-profit-scroll="p">/);
 assert.match(panel.innerHTML,/Листай вбок, чтобы увидеть все колонки/);
 assert.equal((panel.innerHTML.match(/role="columnheader"/g)||[]).length,12);
 assert.match(source,/\.kaw-profit-scroll \{[^}]*overflow-x:auto/);
 assert.match(source,/\.kaw-profit-week>:first-child \{[^}]*position:sticky/);

 assert.match(panel.innerHTML,/<small>Все переходы<\/small>—/);
 assert.match(panel.innerHTML,/<small>Рекламные клики<\/small>10/);
 assert.match(panel.innerHTML,/23 ₸/);
 assert.match(panel.innerHTML,/<small>Корзины<\/small>3 <small[^>]+>\(30%\)/);
 assert.match(panel.innerHTML,/<small>Рекл\. заказы<\/small>0 <small[^>]+>\(0%\)/);
 assert.match(panel.innerHTML,/<button[^>]+data-ka-profit-full/);
});

test('Kaspi product rows show relative places and an independent out-of-stock color',async()=>{
 const products=[{...product,name:'Товар А'},{...other,name:'Товар Б'},{id:'r',name:'Товар В',kaspi:'C'}];
 const result=(to)=>to==='2026-11-17'?[200,100,0]:to==='2026-11-10'?[50,150,null]:[20,10,null];
 const contexts={state:{settings:{},kaspiAdExpenses:[],products},prod:id=>products.find(item=>item.id===id),
  productAvailableStock:item=>item.id==='q'?0:item.id==='r'?null:3,
  window:{kaspiAdOrderModel:(_orders,{to})=>({products:products.map((p,i)=>({productId:p.id,profit:result(to)[i]})),incomplete:false})}};
 const panel=mount([],{},[],{},contexts,null);
 await new Promise(setImmediate);
 const summaries=[...panel.innerHTML.matchAll(/<details class="kaw-profit-item([^"]*)" data-ka-profit-item="([^"]+)"[^>]*><summary>(.*?)<\/summary>/g)];
 assert.deepEqual(summaries.map(m=>m[2]),['p','q','r']);
 const [up,down,unknown]=summaries;
 assert.match(up[3],/Место 1\. Поднялся на 1.*<b>1<\/b>.*↑1/);
 assert.match(down[1],/\bkaw-profit-out\b/);
 assert.match(down[3],/Место 2\. Опустился на 1.*<b>2<\/b>.*↓1/);
 assert.match(down[3],/aria-label="Товар Б · Нет в наличии"/);
 assert.doesNotMatch(down[3],/>Нет в наличии</);
 assert.doesNotMatch(up[3],/Нет в наличии/);
 assert.doesNotMatch(unknown[3],/[↑↓]|Нет в наличии/);
 assert.match(unknown[3],/Место 3\. Нет данных для сравнения мест/);
});

test('Monday keeps last week’s profit order until current profit exists and never invents a place on Monday',async()=>{
 let time=Date.parse('2026-12-21T02:26:00+05:00');
 const products=[{...product,name:'Яркий'},{...other,name:'Альфа'},{id:'r',name:'?нож',kaspi:'C'}];
 const byDate={'2026-12-13':[100,800,null],'2026-12-20':[800,100,null],'2026-12-21':[10,50,null]};
 const panel=mount([],{},[],{},{
  Date:class extends Date {static now(){return time;}},
  state:{settings:{},kaspiAdExpenses:[],products},prod:id=>products.find(item=>item.id===id),
  window:{kaspiAdOrderModel:(_orders,{to})=>({products:products.map((p,i)=>({productId:p.id,profit:byDate[to]?.[i]})),incomplete:false})},
 },null);
 const summaries=()=>[...panel.innerHTML.matchAll(/<details class="kaw-profit-item([^"]*)" data-ka-profit-item="([^"]+)"[^>]*><summary>(.*?)<\/summary>/g)];
 await new Promise(setImmediate);
 assert.match(panel.innerHTML,/Порядок по прибыли за прошлую неделю/);
 assert.match(panel.innerHTML,/Текущая<\/span>Нет полных дней/);
 const monday=summaries();
 assert.deepEqual(monday.map(m=>m[2]),['p','q','r']);
 assert.match(monday[0][3],/Место 1\. За прошлую неделю\. Поднялся на 1.*↑1/);
 assert.match(monday[1][3],/Место 2\. За прошлую неделю\. Опустился на 1.*↓1/);
 assert.match(monday[2][3],/Место пока не рассчитано/);
 assert.doesNotMatch(monday[2][3],/[↑↓]/);
 time+=day;panel.redraw();await new Promise(setImmediate);
 assert.doesNotMatch(panel.innerHTML,/Порядок по прибыли за прошлую неделю/);
 assert.deepEqual(summaries().map(m=>m[2]),['q','p','r']);
});

test('selected Kaspi campaign gets positions below measured losses even at the start of Monday',async()=>{
 const now=Date.parse('2026-12-21T10:00:00+05:00');
 const products=[
   {...product,name:'Плюс'},
   {...other,name:'Большой минус'},
   {id:'r',name:'Малый минус',kaspi:'C'},
   {id:'s',name:'Нет расчёта, выбрали',kaspi:'D'},
   {id:'t',name:'Нет расчёта, не выбрали',kaspi:'E'},
   {id:'u',name:'Ноль',kaspi:'F'},
 ];
 const batches=[
   batch(19,now,['A','B','C','D','F'].map(sku=>({date:'2026-12-20',sku,amount:1})),'2026-12-20'),
   batch(20,now,[{date:'2026-12-20',sku:'E',amount:1}],'2026-12-20'),
 ];
 const values={p:100,q:-100,r:-20,u:0};
 const panel=mount(batches,{},[],{accountId:'42'},{
   Date:class extends Date {static now(){return now;}},
   state:{settings:{kaspiAutomationCampaigns:{'42:19':true,'42:20':false}},kaspiAdExpenses:batches,products},
   prod:id=>products.find(item=>item.id===id),kaspiAdsMatchProduct:line=>products.find(p=>p.kaspi===line.sku),
   window:{kaspiAdOrderModel:(_,{to})=>({products:to==='2026-12-20'
     ?Object.entries(values).map(([productId,profit])=>({productId,profit})):[],incomplete:false})},
 },null);
 await new Promise(setImmediate);
 const rows=[...panel.innerHTML.matchAll(/data-ka-profit-item="([^"]+)"[^>]*><summary>([\s\S]*?)<\/summary>/g)];
 assert.deepEqual(rows.map(x=>x[1]),['p','u','r','q','s','t']);
 assert.match(rows[3][2],/Место 4/);
 assert.match(rows[4][2],/Место 5\. Нет данных по прибыли[^>]*><b>5<\/b><small>н\/д/);
 assert.doesNotMatch(rows[4][2],/[↑↓]/);
 assert.match(rows[5][2],/Место пока не рассчитано/);
});

test('expanded Kaspi rows show the final place of each week and compare to the correct prior period',async()=>{
 const products=[product,other,{id:'r',name:'Третий',kaspi:'C'}];
 const amounts={'2026-11-17':[200,100,300],'2026-11-10':[25,50,75],
  '2026-11-15':[300,200,100],'2026-11-08':[150,220,90],'2026-11-01':[160,110,80],
  '2026-10-25':[100,180,80],'2026-10-18':[50,100,25]};
 const panel=mount([],{},[],{},{
  state:{settings:{},kaspiAdExpenses:[],products},prod:id=>products.find(item=>item.id===id),
  window:{kaspiAdOrderModel:(_orders,{to})=>({products:products.map((p,i)=>({productId:p.id,profit:amounts[to]?.[i]})),incomplete:false})}
 },null);
 await new Promise(setImmediate);
 const productHtml=panel.innerHTML.match(/data-ka-profit-item="p"[\s\S]*?<\/details>/)[0];
 const badges=[...productHtml.matchAll(/class="kaw-week-rank"[^>]*><b>№(\d+)<\/b><span class="kaw-change [^"]+">([^<]+)<\/span>/g)];
 assert.deepEqual(badges.map(m=>[m[1],m[2]]),[['2','↑1'],['1','↑1'],['2','↓1'],['1','↑1'],['2','0']]);
 assert.equal((productHtml.match(/role="columnheader"/g)||[]).length,12);
});

test('price test shades the current price cell after each full Almaty day with no new requests',async()=>{
 let time=Date.parse('2026-12-10T09:00:00+05:00'),calls=0;
 const t={productId:'p',before:990,after:890,startedAt:Date.parse('2026-12-06T10:00:00+05:00'),
  fetchedAt:Date.parse('2026-12-07T13:00:00+05:00'),days:14,exposureTracked:true,automatic:true};
 const testState={p:t};
 const panel=mount([],testState,[],{},{
  Date:class extends Date {static now(){return time;}},
  adsApi:async()=>{calls++;return {};},
 },null);
 await new Promise(setImmediate);
 assert.match(panel.innerHTML,/kaw-test-badge kaw-test-meter" style="--ka-test-fill:14%"[^>]*>Тест · 12 дн\./);
 assert.match(panel.innerHTML,/kaw-test-cell kaw-test-meter" style="--ka-test-fill:14%"[^>]*><small>Цена<\/small><span class="kaw-test-price">890 ₸/);
 assert.equal((panel.innerHTML.match(/kaw-test-cell kaw-test-meter/g)||[]).length,1);
 time+=day;panel.redraw();await new Promise(setImmediate);
 assert.match(panel.innerHTML,/--ka-test-fill:21%"[^>]*>Тест · 11 дн\./);
 delete t.fetchedAt;panel.redraw();await new Promise(setImmediate);
 assert.match(panel.innerHTML,/--ka-test-fill:0%"[^>]*>Тест · Ждёт прайс/);
 t.decision={winner:990};panel.redraw();await new Promise(setImmediate);
 assert.doesNotMatch(panel.innerHTML,/kaw-test-badge/);
 assert.equal(calls,0);
});

test('current week shows available impressions and spend without counting missing days as zero',async()=>{
 const thursday=Date.parse('2026-12-10T01:08:00+05:00');
 const reports=[
  batch(19,1,[{sku:'A',amount:12,views:100,clicks:3,carts:1,orders:0}],'2026-12-07'),
  batch(19,2,[{sku:'A',amount:13,views:200,clicks:7,carts:2}],'2026-12-08'),
 ];
 const extra={
   Date:class extends Date {static now(){return thursday;}},
   window:{kaspiAdOrderModel:()=>({products:[{productId:'p',qty:12,ads:25,profit:250}],incomplete:false})},
 };
 const panel=mount(reports,{},[],{confirmedDays:['2026-12-07','2026-12-08']},extra,null);
 await new Promise(setImmediate);
 const row=panel.innerHTML.match(/<div class="kaw-profit-week [\s\S]*?(?=<div class="kaw-profit-week )/)[0];
 assert.match(row,/Текущая/);
 assert.match(row,/Рекл\. 2\/3 дн\./);
 assert.match(row,/<small>Показы рекламы<\/small>≈ 300/);
 assert.match(row,/<small>Рекламные клики<\/small>≈ 10/);
 assert.match(row,/<small>Корзины<\/small>≈ 3 <small[^>]+>\(30%\)/);
 assert.match(row,/<small>Рекл. заказы<\/small>≈ 0 <small[^>]+>\(—\)/);
 assert.match(row,/<small>Расход рекламы<\/small>≈ 25 ₸/);
 assert.match(row,/<small>Все переходы<\/small>—/);
 const fullyLoaded=mount(reports,{},[],{confirmedDays:['2026-12-07','2026-12-08','2026-12-09']},
  {...extra,window:{...extra.window}},null);
 await new Promise(setImmediate);
 assert.match(fullyLoaded.innerHTML,/<small>Показы рекламы<\/small>300/);
 assert.doesNotMatch(fullyLoaded.innerHTML,/Рекл\. 2\/3 дн\./);
});

test('preliminary profit change stays visible and live bids do not rewrite historical weeks',async()=>{
 const calls=[];
 const panel=mount([batch(19,1,[{date:'2026-11-17',sku:'A',amount:40,clicks:2}])],{},[],{accountId:'42'},{
  window:{kaspiAdOrderModel:(_orders,{to})=>({products:[{productId:'p',profit:to==='2026-11-17'?8721.62:5256.44}],incomplete:false})},
  adsApi:async(url,options)=>{
    calls.push({url,options});
    const query=new URL(url,'https://warehouse.example').searchParams;
    return {accountId:'42',campaignId:'19',from:query.get('from'),to:query.get('to'),products:[{sku:'A',bid:23}]};
  },
 },null);
 await new Promise(setImmediate);
 assert.match(panel.innerHTML,/class="kaw-change up">≈ \+65,9%/);
 assert.equal(calls.length,0);
 panel.expand({kaProfitItem:'p'});
 await new Promise(setImmediate);
 assert.equal(calls.length,1);
 assert.equal(calls[0].options,undefined);
 assert.match(panel.innerHTML,/<small>Ставка<\/small>23 ₸<small[^>]+>сейчас/);
 assert.equal((panel.innerHTML.match(/<small>Ставка<\/small><small[^>]+>Нет записи/g)||[]).length,4);
});

test('profit table does not show a percentage across a zero or negative baseline',async()=>{
 const confirmedDays=Array.from({length:35},(_,i)=>new Date(at-(i+1)*day).toISOString().slice(0,10));
 const panel=mount([],{},[],{confirmedDays},{
  window:{kaspiAdOrderModel:(_orders,{to})=>({products:[{productId:'p',profit:to==='2026-11-17'?-200:-500}],incomplete:false})},
 });
 panel.change('view','profit');await new Promise(setImmediate);
 assert.match(panel.innerHTML,/<span class="kaw-change up">\+300 ₸<\/span>/);
});

test('campaign opt-in opens from the product table and changes only the selected campaign',async()=>{
 const calls=[];
 const panel=mount([batch(19,1,[{date:'2026-11-17',sku:'A',amount:40,clicks:2}])],{},[],{accountId:'42'},{
  adsApi:async(url,options)=>{
   if(url!=='/api/kaspi-automation-settings')return {items:[],products:[]};
   calls.push(options);
   return {selected:options.method==='PUT'?['42:19']:[]};
  }
 });
 panel.change('view','profit');
 await new Promise(setImmediate);
 assert.doesNotMatch(panel.innerHTML,/<option value="weekly"/);
 panel.expand({kaAutoSettings:''});
 await new Promise(setImmediate);
 assert.match(panel.innerHTML,/Кампании для тестов · включено 0/);
 assert.doesNotMatch(panel.innerHTML,/Автоматика работает только в отмеченных кампаниях|Прибыль расчётная, после рекламы/);
 assert.match(panel.innerHTML,/data-ka-profit-rows/);
 assert.match(panel.innerHTML,/data-ka-auto-key="42:19"/);
 panel.click({kaAutoKey:'42:19'});
 await new Promise(setImmediate);
 assert.deepEqual(JSON.parse(calls.at(-1).body),{key:'42:19',enabled:true});
 assert.match(panel.innerHTML,/Кампании для тестов · включено 1/);
});

test('weekly profit table shows recorded bid next to profit and never copies a later rate backward',async()=>{
 const entries=[
   {accountId:'42',campaignId:'19',sku:'A',bid:33,at:Date.parse('2026-11-09T10:00:00+05:00')},
   {accountId:'42',campaignId:'19',sku:'A',bid:36,at:Date.parse('2026-11-16T10:00:00+05:00')},
 ];
 const panel=mount([batch(19,1,[{date:'2026-11-17',sku:'A',amount:40}])],{},[],{accountId:'42',bidObservations:entries},{
   window:{kaspiAdOrderModel:()=>({products:[{productId:'p',profit:2200}],incomplete:false})},
 },null);
 await new Promise(setImmediate);
 const cells=[...panel.innerHTML.matchAll(/<small>Ставка<\/small>([\s\S]*?)<\/div>/g)].map(x=>x[1]);
 assert.equal(cells.length,5);
 assert.match(cells[0],/title="Ставка за неделю · 16 нояб.">36 ₸<\/span>/);
 assert.match(cells[1],/title="Ставка за неделю · 9 нояб.">33 ₸<\/span>/);
 assert.doesNotMatch(cells[1],/36 ₸/);
 assert.match(cells[2],/Нет записи/);
});

test('Monday shows the confirmed old bid and highlights a higher live bid without changing report periods',async()=>{
 const checkedAt=Date.parse('2026-12-21T09:01:00+05:00');
 const Clock=class extends Date {static now(){return checkedAt+3600000;}};
 const batches=[batch(19,checkedAt,[{date:'2026-12-20',sku:'A',amount:40}],'2026-12-20')];
 const change={productId:'p',accountId:'42',campaignId:'19',sku:'A',before:36,bid:39,at:checkedAt,status:'applied'};
 for(const [actions, priorBid, liveBid, expected] of [
   [[change],null,39,'fallback'],
   [[{...change,status:'pending'}],null,39,'none'],
   [[{...change,at:checkedAt+day}],null,39,'none'],
   [[change],38,39,'history'],
   [[change],null,36,'unchanged'],
 ]){
   const state={kaspiAdExpenses:batches,products:[product],settings:{kaspiWeeklyReports:{report:{
     from:'2026-12-14',to:'2026-12-20',actions,
   }}}};
   const bids=priorBid?[{...change,at:checkedAt-day,bid:priorBid}]:[];
   const panel=mount(batches,{},[],{accountId:'42',bidObservations:bids},{
     Date:Clock,state,
     adsApi:async url=>url.endsWith('/identities')?{items:[]}:{accountId:'42',campaignId:'19',
       from:'2026-12-14',to:'2026-12-20',products:[{sku:'A',bid:liveBid}]},
     window:{kaspiAdOrderModel:()=>({products:[{productId:'p',profit:100}],incomplete:false})},
   },null);
   panel.expand({kaProfitItem:'p'});
   await new Promise(setImmediate);
   const cells=[...panel.innerHTML.matchAll(/<small>Ставка<\/small>([\s\S]*?)<\/div>/g)].map(x=>x[1]);
   assert.match(cells[0],new RegExp(liveBid+' ₸'));
   assert.match(panel.innerHTML,/Нет полных дней/);
   if(expected==='fallback'||expected==='unchanged'){
     assert.match(cells[1],/title="До изменения · 21 дек.">36 ₸<\/span>/);
   }else if(expected==='history'){
     assert.match(cells[1],/title="Ставка за неделю · 20 дек.">38 ₸<\/span>/);
     assert.doesNotMatch(cells[1],/36 ₸/);
   }else assert.match(cells[1],/Нет записи/);
   assert.equal(cells[0].includes('class="kaw-change up"'),['fallback','history'].includes(expected));
   assert.match(cells[2],/Нет записи/);
 }
});

test('a week without a rate observation labels only the last known earlier value',async()=>{
 const entries=[{accountId:'42',campaignId:'19',sku:'A',bid:33,at:Date.parse('2026-11-09T10:00:00+05:00')}];
 const panel=mount([batch(19,1,[{date:'2026-11-17',sku:'A',amount:40}])],{},[],{accountId:'42',bidObservations:entries},{},null);
 await new Promise(setImmediate);
 assert.match(panel.innerHTML,/<small>Ставка<\/small><span title="Последняя известная · 9 нояб.">≈ 33 ₸<\/span>/);
});


test('active campaigns open the existing weekly table and edit only one chosen item',async()=>{
 const panel=mount([batch(19,1,[{date:'2026-11-17',sku:'A',amount:40}]),
  batch(20,1,[{date:'2026-11-17',sku:'B',amount:20}])],{},[],{},{
  kaspiAdsMatchProduct:row=>row.sku==='A'?product:other,
 });
 const campaign=panel.expand({kaCampaign:'42:19'});
 assert.match(campaign,/В таблицу/);
 assert.match(campaign,/Настроить товар/);
 assert.doesNotMatch(campaign,/data-ka-product=/);
 assert.match(panel.inspect(),/data-ka-price=/);
 panel.click({kaProfitCampaign:'42:19',kaCampaignName:'Брелоки'});
 await new Promise(setImmediate);
 assert.match(panel.innerHTML,/Брелоки ×/);
 assert.match(panel.innerHTML,/data-ka-profit-item="p"/);
 assert.doesNotMatch(panel.innerHTML,/data-ka-profit-item="q"|data-ka-product=/);
 panel.click({kaProfitCampaignClear:'1'});
 assert.match(panel.innerHTML,/data-ka-profit-item="q"/);
});


test('past campaign expansion and search never render the obsolete table; the shared table filters by that campaign',async()=>{
 const panel=mount([
  batch(18,1,[{date:'2026-11-16',sku:'A',amount:100,views:25,clicks:4}],'2026-11-16'),
  batch(19,2,[{date:'2026-11-17',sku:'B',amount:20}]),
 ],{},[],{},{kaspiAdsMatchProduct:row=>row.sku==='A'?product:other});
 panel.change('view','history');
 const campaign=panel.expand({kaCampaign:'42:18'});
 assert.match(campaign,/data-ka-profit-campaign="42:18"/);
 assert.doesNotMatch(campaign,/data-ka-product=|<small>Клики<\/small>/);
 panel.input({matches:selector=>selector==='.kaw-search',value:'Брелок'});
 assert.match(panel.content.innerHTML,/data-ka-profit-campaign="42:18"/);
 assert.doesNotMatch(panel.content.innerHTML,/data-ka-product=|<small>Клики<\/small>/);
 panel.click({kaProfitCampaign:'42:18',kaCampaignName:'Прошлая кампания'});
 await new Promise(setImmediate);
 assert.match(panel.innerHTML,/Прошлая кампания ×/);
 assert.match(panel.innerHTML,/data-ka-profit-item="p"/);
 assert.doesNotMatch(panel.innerHTML,/data-ka-profit-item="q"|data-ka-product=/);
 panel.click({kaProfitCampaignClear:'1'});
 assert.match(panel.innerHTML,/data-ka-profit-item="q"/);
});

test('test history uses Almaty dates, merges duplicate runs and omits unstarted bids',()=>{
 const price={productId:'p',accountId:'42',before:490,after:398,automatic:true,mandatory:true,startedAt:at-14*3600000};
 const old={productId:'q',accountId:'42',before:690,after:759,automatic:true,priceTestKind:'random',startedAt:at-16*3600000};
 const panel=mount([],{},[],{accountId:'42'},{
  state:{products:[product,other],kaspiAdExpenses:[],settings:{
   kaspiPriceTests:{p:price},kaspiWeeklyReports:{x:{priceTests:[price,old]}},
   kaspiCapBidTests:{p:[{productId:'p',startedAt:0,before:3,after:30}]},
   kaspiDailyPriceRun:{random:{day:'2026-11-18',done:true,productId:null}},
  }},
 },null);
 const history=panel.innerHTML.split('data-ka-test-history')[1].split('data-ka-profit-rows')[0];
 assert.match(history,/История тестов · сегодня 1/);
 assert.equal((history.match(/490 ₸ → 398 ₸/g)||[]).length,1);
 assert.match(history,/01:00 · Обязательный/);
 assert.match(history,/Цена в прайсе «Склада»/);
 assert.match(history,/Предыдущие дни · 1/);
 assert.match(history,/690 ₸ → 759 ₸/);
 assert.match(history,/Случайный тест: подходящих товаров нет/);
 assert.doesNotMatch(history,/Ставка применена/);
});

test('weekly table ignores retired campaigns and alternate SKUs when showing the active item bid',async()=>{
 const observed=(campaignId,sku,bid,date)=>({accountId:'42',campaignId,sku,bid,at:Date.parse(date+'T10:00:00+05:00')});
 const entries=[
   observed('19','A',3,'2026-11-09'),observed('20','A',20,'2026-11-09'),observed('19','X',20,'2026-11-09'),
   observed('19','A',3,'2026-11-16'),observed('20','A',20,'2026-11-16'),observed('19','X',20,'2026-11-16'),
 ];
 const item={...product,kaspiAliases:['X']};
 const batches=[batch(19,2,[{date:'2026-11-17',sku:'A',amount:40,bid:3}]),
   batch(20,1,[{date:'2026-11-16',sku:'A',amount:10,bid:20}],'2026-11-16')];
 const calls=[];
 const panel=mount(batches,{},[],{accountId:'42',bidObservations:entries},{
   state:{products:[item],kaspiAdExpenses:batches,settings:{}},
   kaspiAdsMatchProduct:()=>item,
   adsApi:async(url,options)=>{
     calls.push(options);
     return {accountId:'42',campaignId:'19',from:'2026-11-11',to:'2026-11-17',products:[{sku:'A',bid:3}]};
   },
 },null);
 await new Promise(setImmediate);
 const cells=()=>[...panel.innerHTML.matchAll(/<small>Ставка<\/small>([\s\S]*?)<\/div>/g)].map(x=>x[1]);
 assert.match(cells()[0],/>3 ₸<\/span>/);assert.match(cells()[1],/>3 ₸<\/span>/);
 assert.doesNotMatch(cells().join(' '),/20 ₸|Зафиксировано/);
 assert.equal(calls.length,0);
 panel.expand({kaProfitItem:'p'});await new Promise(setImmediate);
 assert.match(cells()[0],/^3 ₸<small[^>]+>сейчас<\/small>$/);
 assert.doesNotMatch(cells()[0],/20 ₸|Зафиксировано/);assert.deepEqual(calls,[undefined]);
});

test('weekly table does not invent a single rate for genuinely different active campaign bids',async()=>{
 const at1=Date.parse('2026-11-17T10:00:00+05:00');
 const entries=[{accountId:'42',campaignId:'19',sku:'A',bid:3,at:at1},
   {accountId:'42',campaignId:'20',sku:'A',bid:20,at:at1}];
 const batches=[batch(19,2,[{date:'2026-11-17',sku:'A',amount:40,bid:3}]),
   batch(20,1,[{date:'2026-11-17',sku:'A',amount:10,bid:20}])];
 const panel=mount(batches,{},[],{accountId:'42',bidObservations:entries},{},null);
 await new Promise(setImmediate);
 const firstCell=()=>panel.innerHTML.match(/<small>Ставка<\/small>([\s\S]*?)<\/div>/)[1];
 assert.match(firstCell(),/>Разные ставки<\/small>/);
 panel.click({kaProfitCampaign:'42:19',kaCampaignName:'Кампания 19'});
 await new Promise(setImmediate);
 assert.match(firstCell(),/>3 ₸<\/span>/);
 assert.doesNotMatch(firstCell(),/20 ₸/);
});

test('only the last observation for the exact campaign and SKU appears, while price reconciliation is unchanged',async()=>{
 const first=Date.parse('2026-11-16T10:00:00+05:00');
 const entries=[{accountId:'42',campaignId:'19',sku:'A',bid:20,at:first},
   {accountId:'42',campaignId:'19',sku:'A',bid:3,at:first+3600000}];
 const priceTest={productId:'p',accountId:'42',campaignId:'19',before:2750,after:2500,days:14,
   startedAt:at-20*day,automatic:true,restoredAt:at-day};
 const panel=mount([batch(19,1,[{date:'2026-11-17',sku:'A',amount:3,bid:3}])],
  {p:priceTest},[],{accountId:'42',bidObservations:entries},{},null);
 await new Promise(setImmediate);
 const cell=panel.innerHTML.match(/<small>Ставка<\/small>([\s\S]*?)<\/div>/)[1];
 assert.match(cell,/>3 ₸<\/span>/);
 assert.doesNotMatch(cell,/20 ₸|Зафиксировано/);
 assert.match(panel.innerHTML,/Тест · Сверка/);
 assert.match(panel.innerHTML,/Тест по дням закончен, итог ещё сверяется/);
});

test('automatic price card measures exact completed server windows after confirmed feed uptake',async()=>{
  const start=Date.parse('2026-11-10T09:00:00+05:00');
  const fetched=Date.parse('2026-11-12T14:00:00+05:00');
  const original=Date.parse('2026-10-20T00:00:00+05:00');
  const t={productId:'p',startedAt:start,fetchedAt:fetched,days:14,before:999,after:899,
    automatic:true,weekly:true,exposureTracked:true,cycleBase:{price:999,start:original}};
  const orders=[
    {market:'Kaspi',productId:'p',orderId:'baseline',creationDate:original+day},
    {market:'Kaspi',productId:'p',orderId:'not-yet-applied',creationDate:fetched-3600000},
    {market:'Kaspi',productId:'p',orderId:'applied',creationDate:fetched+day},
    {market:'Kaspi',productId:'p',orderId:'today-not-full',creationDate:at-3600000},
  ];
  const panel=mount([], {p:t},orders,{}, {},'tests');
  await new Promise(setImmediate);
  const body=panel.expand({kaProduct:JSON.stringify(['tests','','p',product.name])});
  assert.match(body,/Полных дней 5\/14/);
  assert.match(body,/До: 2026-10-20 — 2026-10-24 · После: 2026-11-13 — 2026-11-17/);
  assert.match(body,/Заказы: 1 → 1/);
  delete t.fetchedAt;panel.redraw();
  assert.match(panel.expand({kaProduct:JSON.stringify(['tests','','p',product.name])}),/Ждёт прайс.*Ожидание первого полного дня/);
});

test('background Kaspi redraw does not replace a pressed control and resumes after release',async()=>{
  let time=at, paints=0, current='', callbacks=[];
  const node={get innerHTML(){return current},set innerHTML(value){current=value;paints++}};
  const panel=mount([],{},[],{},{
    Date:class extends Date{static now(){return time}},
    setTimeout(fn){callbacks.push(fn);return callbacks.length}
  },null,node);
  await new Promise(setImmediate);
  panel.pointer('pointerdown',{closest:()=>null});
  const previous=paints;
  panel.redraw();panel.redraw();
  assert.equal(paints,previous);
  panel.browserEvent('pointerup');
  assert.equal(paints,previous);
  time+=201;
  assert.ok(callbacks.length);callbacks.shift()();
  assert.equal(paints,previous+1);
});
