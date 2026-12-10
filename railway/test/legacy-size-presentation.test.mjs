import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFileSync} from 'node:fs';

const html=readFileSync(new URL('../../index.html',import.meta.url),'utf8');
const variantScript=readFileSync(new URL('../../wb-variants-v1.js',import.meta.url),'utf8');
const inventoryScript=html.slice(html.indexOf('function applyInventoryCount('),html.indexOf('function showSheet',html.indexOf('function applyInventoryCount(')));

function fixture(){
 const group={id:'g',kind:'variant-group',name:'Кольцо',variantMarket:'WB'};
 const old={id:'old',variantGroupId:'g',variantLabel:'Без размера · прежний учёт',variantLegacyLink:{sku:'old-sku'},stock:0};
 const duplicate={id:'old2',variantGroupId:'g',variantLabel:old.variantLabel,stock:0};
 const rows=[{id:'10',variantGroupId:'g',variantLabel:'Размер 10',stock:0,wbVariant:{chrtId:110}},{id:'4',variantGroupId:'g',variantLabel:'Размер 4',stock:2,wbVariant:{chrtId:104}},{id:'standalone',name:'Обычное кольцо',stock:2}];
 const state={products:[group,old,duplicate,...rows],purchases:[],movements:[],reservations:[]};
 let sheet='';
 const c={state,setTimeout(){},prod:id=>state.products.find(p=>p.id===id),isBundleProduct:()=>false,stockProducts(){},reserved:p=>p.reserve||0,productDisplayStock:p=>p.stock,productAvailableStock:p=>p.stock||0,productCard:p=>p.name,openProduct:p=>{sheet='обычная '+p},buildProductRenderStats(){},esc:String,document:{createElement:()=>({}),head:{appendChild(){}},documentElement:{hasAttribute:()=>false}},warehouseRemoteReady:true,showSheet:x=>{sheet=x},productStoreLinksHtml:()=>'',packagingProductBlock:()=>'',requireWarehouseEditReady:()=>true,confirm:()=>false};
 c.window=c;
 vm.createContext(c);vm.runInContext(inventoryScript,c);vm.runInContext(variantScript,c);
 return {c,state,group,old,duplicate,get sheet(){return sheet}};
}
test('deployed card hides both legacy rows, counts only sizes, and retains real zero-stock sizes',()=>{
 const f=fixture(),before=JSON.stringify(f.state);
 f.c.openProduct('g');
 assert.doesNotMatch(f.sheet,/прежний учёт|openProduct\('old/);
 assert.match(f.sheet,/Размер 4.*Размер 10/);
 assert.match(f.sheet,/Всего размеров<\/div><div class="num">2</);
 assert.match(f.c.productCard(f.group),/2 размеров/);
 f.c.openProduct('standalone');
 assert.equal(f.sheet,'обычная standalone');
 assert.equal(JSON.stringify(f.state),before);
});
test('legacy balances stay in records and bulk inventory excludes them',()=>{
 const f=fixture();
 f.old.stock=3; f.old.reserve=1;
 f.c.openProduct('g');
 assert.match(f.sheet,/В прежнем учёте: 3 шт. · резерв 1 шт./);
 assert.match(f.sheet,/Снять все с продажи · 2 шт./);
 const form=f.c.sizeInventoryForm('g');
 assert.doesNotMatch(form,/Без размера/);
 assert.match(form,/Количество Размер 4/);
 assert.match(form,/Количество Размер 10/);
 assert.equal(f.old.stock,3);
 assert.equal(f.c.productDisplayStock(f.group),5);
});
