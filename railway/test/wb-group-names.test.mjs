import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import {saveWbCardGroupName,decorateWbCardGroupRows} from '../src/wb-card-groups.js';
function fixture(){
 const names=new Map(),calls=[];
 const client={async query(sql,args){calls.push({sql,args});
  if(sql.startsWith('SELECT payload'))return {rows:[{payload:{cards:[{nmId:'1',imtId:'123'},{nmId:'2',imtId:'123'}]},fetchedAt:1}]};
  if(sql.startsWith('SELECT imt_id'))return {rows:[...names].filter(([key])=>key.startsWith(args[0]+'|')).map(([key,name])=>({groupId:key.split('|')[1],name}))};
  if(sql.startsWith('INSERT'))names.set(args[0]+'|'+args[1],args[2]);
  else if(sql.startsWith('DELETE'))names.delete(args[0]+'|'+args[1]);
  else throw Error(sql);
  return {rows:[]};
 }};return {names,calls,client};
}
test('group names persist independently from refreshed snapshots and seller accounts',async()=>{
 const f=fixture();await saveWbCardGroupName({market:'WB',groupId:'123',name:'  Рыбалка  '},f.client);
 await saveWbCardGroupName({market:'WB2',groupId:'123',name:'Другой продавец'},f.client);
 for(let i=0;i<2;i++){
  const result=await decorateWbCardGroupRows('WB',[{remoteId:'1'},{remoteId:'2'},{remoteId:'3'}],f.client);
  assert.deepEqual(result.rows.map(r=>r.groupName),['Рыбалка','Рыбалка','']);assert.equal(result.rows[0].groupSize,2);
 }
 assert.equal((await decorateWbCardGroupRows('WB2',[{remoteId:'1'}],f.client)).rows[0].groupName,'Другой продавец');
 await saveWbCardGroupName({market:'WB',groupId:'123',name:' '},f.client);
 assert.equal((await decorateWbCardGroupRows('WB',[{remoteId:'1'}],f.client)).rows[0].groupName,'');
 assert.equal(f.names.get('WB2|123'),'Другой продавец');
});
test('invalid group names never write and unknown groups are rejected',async()=>{
 const f=fixture();
 for(const input of [{market:'Kaspi',groupId:'123',name:'a'},{market:'WB',groupId:'123',name:'x'.repeat(81)},{market:'WB',groupId:'bad',name:'a'},{market:'WB',groupId:'123',name:{}},{market:'WB',groupId:'999',name:'a'}])await assert.rejects(saveWbCardGroupName(input,f.client));
 assert.equal(f.calls.filter(x=>/^(INSERT|DELETE)/.test(x.sql)).length,0);
});
test('group selector escapes custom labels and lookup finds all members by name',()=>{
 const source=readFileSync(new URL('../../prices-v1.js',import.meta.url),'utf8');
 const members=[{market:'WB',remoteId:'1',name:'Товар',grouped:true,groupImtId:'123',groupSize:2,groupName:'<Рыбалка>'},{market:'WB',remoteId:'2',name:'Другой товар',grouped:true,groupImtId:'123',groupSize:2,groupName:'<Рыбалка>'}];
 const elements={priceGroupSelect:{},priceGroupName:{}};
 const context={window:{},localStorage:{getItem:()=>null},document:{getElementById:id=>elements[id]||null,querySelectorAll:()=>[]},KEY:'fixture'};
 const modified=source.replace(/\}\)\(\);\s*$/,'window.fixture={set(data){priceUi.market="WB";priceCache.set("WB",{rows:data})},update:updatePriceGroupTools,search(q){priceUi.q=q;return priceVisibleRows()}};})();');
 vm.runInNewContext(modified,context);context.window.fixture.set(members);context.window.fixture.update();
 assert.match(elements.priceGroupSelect.innerHTML,/&lt;Рыбалка&gt; · 2/);
 assert.doesNotMatch(elements.priceGroupSelect.innerHTML,/>\s*<Рыбалка>/);
 assert.equal(context.window.fixture.search('рыбалка').length,2);
});

test('Без группы in group dropdown filters singleton cards, persists and can switch directly to a group or all',()=>{
 const source=readFileSync(new URL('../../prices-v1.js',import.meta.url),'utf8');
 const rows=[{market:'WB',remoteId:'1',name:'Нож',grouped:true,groupImtId:'123',groupSize:2},
  {market:'WB',remoteId:'2',name:'Брелок',grouped:false,groupImtId:'456',groupSize:1},
  {market:'WB',remoteId:'3',name:'Нож без группы',grouped:false,groupImtId:'789',groupSize:1}];
 const elements={priceGroupSelect:{},priceGroupName:{}},saved=[];
 const context={window:{},localStorage:{getItem:()=>null,setItem:(key,value)=>saved.push(JSON.parse(value))},
  document:{getElementById:id=>elements[id]||null,querySelectorAll:()=>[]},KEY:'fixture'};
 const modified=source.replace(/\}\)\(\);\s*$/,'window.fixture={set(rows){priceUi.market="WB";priceCache.set("WB",{rows})},visible:priceVisibleRows,search(q){priceUi.q=q},state(){return priceUi}};})();');
 vm.runInNewContext(modified,context);const api=context.window;api.fixture.set(rows);api.priceSetGroup('__ungrouped__');
 assert.deepEqual(Array.from(api.fixture.visible(),x=>x.row.remoteId),['2','3']);
 assert.equal(elements.priceGroupSelect.value,'__ungrouped__');assert.equal(elements.priceGroupName.disabled,true);
 assert.match(elements.priceGroupSelect.innerHTML,/Все группы<\/option><option value="__ungrouped__">Без группы/);
 assert.match(elements.priceGroupSelect.innerHTML,/value="123"/,'other groups stay selectable');
 assert.equal(saved.at(-1).groupFilter,'ungrouped');assert.equal(saved.at(-1).groupId,'');
 api.fixture.search('нож');assert.deepEqual(Array.from(api.fixture.visible(),x=>x.row.remoteId),['3']);
 api.fixture.search('');api.priceSetGroup('123');assert.deepEqual(Array.from(api.fixture.visible(),x=>x.row.remoteId),['1']);
 api.priceSetGroup('__ungrouped__');api.priceSetGroup('');assert.equal(api.fixture.visible().length,3);assert.equal(api.fixture.state().groupFilter,'all');
});

test('Группа в ценах отличает одиночную карточку от отсутствия данных',()=>{
 const source=readFileSync(new URL('../../prices-v1.js',import.meta.url),'utf8');
 const ctx={window:{},localStorage:{getItem:()=>null},document:{getElementById:()=>null,querySelectorAll:()=>[]},KEY:'fixture'};
 vm.runInNewContext(source.replace(/\}\)\(\);\s*$/,'window.badge=priceGroupBadge;priceUi.groupFilter="ungrouped";window.matches=priceMatchesGroup;})();'),ctx);
 const row={market:'WB2',groupImtId:'123',groupName:'<Коты>',grouped:true,groupSize:2};
 assert.match(ctx.window.badge(row),/>Гр. &lt;Коты&gt; \(2\)<\/span>/);
 assert.match(ctx.window.badge({...row,groupName:''}),/>Гр. 123 \(2\)<\/span>/);
 const single={market:'WB',groupImtId:'234',groupSize:1};
 assert.match(ctx.window.badge(single),/>Гр. 234 \(1\)<\/span>/);
 assert.match(ctx.window.badge(single),/background:#eef1f5/);
 assert.match(ctx.window.badge(row),/background:#dbf3e8/);
 assert.equal(ctx.window.matches(single),true);
 assert.equal(ctx.window.matches({market:'WB'}),false);
 assert.match(ctx.window.badge({market:'WB'}),/нет данных/);
 assert.equal(ctx.window.badge({market:'Kaspi'}),'');
});

test('Состав группы WB включает карточки, не подходящие для синхронизации остатков',async()=>{
 const src=readFileSync(new URL('../src/wb-stock-sync.js',import.meta.url),'utf8');
 const cards=[{nmID:1,imtID:55,vendorCode:'Котики',sizes:[{}]},{nmID:2,imtID:55,vendorCode:'Серебро',sizes:[]},{nmID:3,imtID:55,vendorCode:'',sizes:[{}]}];
 const {wbCardGroupCard}=await import('../src/wb-card-groups.js');
 const ctx={CONTENT_API:'',requestJson:async()=>({cards}),normalizeWbCard:x=>x,wbCardGroupCard};
 vm.runInNewContext(src.slice(src.indexOf('async function catalog('),src.indexOf('export async function validateWbStockLinks')),ctx);
 const group=[],links=await ctx.catalog('fixture',group);
 assert.deepEqual(group.map(c=>c.nmId),['1','2','3']);
 assert.equal(links.length,1);
 assert.equal(links[0].vendorCode,'Котики');
});


test('compact WB card keeps group and article together, shows quantities only when expanded',()=>{
 const source=readFileSync(new URL('../../prices-v1.js',import.meta.url),'utf8');
 const ctx={window:{},localStorage:{getItem:()=>null},document:{getElementById:()=>null,querySelectorAll:()=>[]},KEY:'fixture'};
 vm.runInNewContext(source.replace(/\}\)\(\);\s*$/,'priceDeliveryHtml=()=>"";priceInlineEditor=()=>"";window.card=(row,expanded)=>{priceUi.market=row.market;priceExpanded=expanded?{market:row.market,index:0}:null;return priceCard(row,0)};})();'),ctx);
 const row={market:'WB2',account:'WB 2',groupImtId:'123',groupName:'Группа тест',grouped:true,groupSize:23,remoteId:100,sku:'Тестовый артикул',name:'Товар',price:350,currency:'RUB',ownStockKnown:true,ownAvailable:24,wbStockKnown:false,wbAvailable:0,weekGuard:true,weekCheck:{own:24,fbo:0,stock:24,days:7,orders:1},promoStop:{enabled:true,basePrice:350,minPrice:280}};
 const closed=ctx.window.card(row,false);
 assert.match(closed,/<div class="price-card-meta">.*>Гр. Группа тест \(23\)<\/span><span class="price-card-article"[^>]*>Арт. Тестовый артикул<\/span><\/div>/);
 assert.doesNotMatch(closed,/WB 2|Мой склад:|WB: <b>|24 шт\.|24 \+ 0/);
 assert.match(closed,/Стоп 20%/);assert.match(closed,/Цена сейчас/);
 const opened=ctx.window.card(row,true);
 assert.match(opened,/Мой склад: <b>24<\/b>/);assert.doesNotMatch(opened,/WB: <b>/);
 const confirmed=ctx.window.card({...row,wbStockKnown:true},true);assert.match(confirmed,/WB: <b>0<\/b>/);
 assert.doesNotMatch(ctx.window.card({...row,wbStockKnown:true},false),/WB: <b>/);
});
