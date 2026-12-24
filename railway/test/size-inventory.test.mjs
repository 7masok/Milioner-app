import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFileSync} from 'node:fs';
const html=readFileSync(new URL('../../index.html',import.meta.url),'utf8');
const source=html.slice(html.indexOf('function applyInventoryCount('),html.indexOf('function showSheet',html.indexOf('function applyInventoryCount(')));
function fixture({push=true}={}){
 const boxes={sizeInventoryStatus:{textContent:''},sizeInventorySave:{disabled:false}},group={id:'g',kind:'variant-group',name:'Кольцо'},products=[group,{id:'10',variantGroupId:'g',variantLabel:'Размер 10',stock:4,cost:10,wbSizeStockPending:{WB:true}},{id:'2',variantGroupId:'g',variantLabel:'Размер 2',stock:3,cost:20,wbSizeStockPending:{WB:true}},{id:'foreign',stock:9,cost:15}],state={products,purchases:[],movements:[],reservations:[{productId:'2',qty:5}]};let saves=0,closed=0,serial=0;const consumed=[];
 const c={state,document:{getElementById:id=>boxes[id]},prod:id=>c.state.products.find(p=>p.id===id),isBundleProduct:p=>p?.kind==='bundle',reserved:p=>p.id==='2'?5:0,esc:String,fifoLots:()=>[],fifoConsume:(id,qty)=>consumed.push([id,qty]),refreshProductAverageCost(){},id:()=>String(++serial),fmt:String,log:(type,productId,qty,extra)=>{const m={id:String(++serial),type,productId,qty,extra};c.state.movements.push(m);return m},requireWarehouseEditReady:()=>true,save:()=>saves++,pushWarehouseToServer:async()=>{if(push)c.warehouseLastCloudSnapshot=structuredClone(c.state);return push},warehouseLastCloudSnapshot:null,warehouseSaveInFlight:false,window:{},warehouseSaveTimer:null,clearTimeout,closeModal:()=>closed++,render(){}};vm.createContext(c);vm.runInContext(source,c);const form=c.sizeInventoryForm('g');for(const [i,p] of [products[2],products[1]].entries()){boxes['sizeInventoryQty'+i]={value:String(p.stock)};boxes['sizeInventoryCost'+i]={value:String(p.cost)}}return {c,boxes,form,consumed,get saves(){return saves},get closed(){return closed}};
}
test('all sizes are sorted and one save records independent counts, zero confirmation and reserved shortage',async()=>{const f=fixture();assert.ok(f.form.indexOf('Размер 2')<f.form.indexOf('Размер 10'));f.boxes.sizeInventoryQty0.value='1';f.boxes.sizeInventoryQty1.value='0';await Promise.all([f.c.saveSizeInventory(),f.c.saveSizeInventory()]);assert.equal(f.saves,1);assert.equal(f.closed,1);assert.equal(f.c.state.products.find(p=>p.id==='foreign').stock,9);assert.deepEqual(f.c.state.products.slice(1,3).map(p=>p.stock),[0,1]);assert.equal(f.c.state.movements.length,2);assert.deepEqual([...f.c.state.movements[0].wbSizeStockConfirmation],['WB']);assert.match(f.c.state.movements[0].extra,/нехватка/);assert.equal(f.c.state.reservations[0].qty,5)});
test('invalid last row and stale stock reject the entire batch',async()=>{for(const value of ['', '-1','1.5','abc']){const f=fixture(),before=JSON.stringify(f.c.state);f.boxes.sizeInventoryQty0.value='8';f.boxes.sizeInventoryQty1.value=value;await f.c.saveSizeInventory();assert.equal(JSON.stringify(f.c.state),before);assert.equal(f.saves,0)}const f=fixture();f.c.state.products[1].stock++;await f.c.saveSizeInventory();assert.equal(f.saves,0);assert.match(f.boxes.sizeInventoryStatus.textContent,/изменился/)});
test('unconfirmed cloud save preserves form and prevents duplicate movements',async()=>{const f=fixture({push:false});await f.c.saveSizeInventory();await f.c.saveSizeInventory();assert.equal(f.saves,1);assert.equal(f.closed,0);assert.equal(f.c.state.movements.length,2);assert.match(f.boxes.sizeInventoryStatus.textContent,/ожидают отправки/)});
test('calculation failure restores every row and ledger before saving',async()=>{const f=fixture(),before=JSON.stringify(f.c.state);f.boxes.sizeInventoryQty0.value='1';f.boxes.sizeInventoryQty1.value='0';let n=0;f.c.fifoConsume=()=>{if(++n===2)throw Error('fixture')};await f.c.saveSizeInventory();assert.equal(JSON.stringify(f.c.state),before);assert.equal(f.saves,0);assert.equal(f.boxes.sizeInventorySave.disabled,false)});

test('unrelated sync does not invalidate a count and retry recognizes a confirmed movement',async()=>{const f=fixture({push:false});f.c.state.products[1].wbVariant={stockObservation:{amount:12}};f.c.state.movements.push({id:'other',productId:'foreign'});f.boxes.sizeInventoryQty0.value='1';await f.c.saveSizeInventory();assert.equal(f.saves,1);assert.equal(f.closed,0);f.c.warehouseLastCloudSnapshot=structuredClone(f.c.state);await f.c.saveSizeInventory();assert.equal(f.closed,1);assert.equal(f.saves,1);assert.equal(f.c.state.movements.length,3);});

test('single count retry confirms the original history-only operation and does not apply it again',async()=>{
 const f=fixture({push:false});let applied=0;
 const status={textContent:''},button={disabled:false,isConnected:true,closest:()=>({querySelectorAll:()=>[],querySelector:()=>status})};
 const apply=()=>{applied++;f.c.state.settings={warehouseCountHistory:{original:{at:1}}};f.c.save()};
 await f.c.confirmStockAdjustment(button,apply);
 assert.equal(applied,1);assert.equal(button.disabled,false);assert.match(status.textContent,/Нет подтверждения/);
 await f.c.confirmStockAdjustment(button,apply);
 assert.equal(applied,1);assert.equal(f.saves,1);assert.equal(f.closed,0);
 f.c.warehouseLastCloudSnapshot=structuredClone(f.c.state);
 await f.c.confirmStockAdjustment(button,apply);assert.equal(f.closed,1);assert.equal(applied,1);
});
test('all-size confirmation saves only history events if every warehouse amount matches',async()=>{
 const f=fixture({push:false});let applied=0;
 f.c.applyInventoryCount=(p,actual)=>{applied++;const settings=f.c.state.settings||(f.c.state.settings={});(settings.warehouseCountHistory||(settings.warehouseCountHistory={}))[p.id]={before:actual,after:actual}};
 await f.c.saveSizeInventory();await f.c.saveSizeInventory();
 assert.equal(applied,2);assert.equal(f.saves,1);assert.equal(f.closed,0);assert.equal(f.c.state.movements.length,0);
 f.c.warehouseLastCloudSnapshot=structuredClone(f.c.state);await f.c.saveSizeInventory();
 assert.equal(applied,2);assert.equal(f.closed,1);
});

test('confirmed single and all-size inventory hand off to the original alert list without closing it',async()=>{
 const f=fixture(),status={textContent:''},button={disabled:false,isConnected:true,closest:()=>({querySelectorAll:()=>[],querySelector:()=>status})};
 let returned=0;
 f.c.window.finishStockAlertInventory=()=>{returned++;return true};
 await f.c.confirmStockAdjustment(button,()=>{f.c.state.movements.push({id:'new-count'});f.c.save()});
 assert.equal(returned,1);assert.equal(f.closed,0);
 await f.c.saveSizeInventory();assert.equal(returned,2);assert.equal(f.closed,0);
});
test('recount modal pin survives scope re-render; cross closes and clears pin',()=>{
 const sheet={dataset:{stockAlertPinned:'1',stockAlertInventoryReturn:'recount'},classList:{toggle(){},contains:()=>false},innerHTML:''};
 let open=true;
 const modal={classList:{add:()=>open=true,remove:()=>open=false,contains:()=>open}};
 const ctx={document:{getElementById:id=>id==='sheet'?sheet:modal},pendingPurchaseDestinationDraft:null};
 vm.runInNewContext(html.slice(html.indexOf('function showSheet(x)'),html.indexOf('async function connectionsRequest'))+'\n'+html.slice(html.indexOf('function closeModal()'),html.indexOf("document.addEventListener('keydown',event=>{if(event.key==='Escape'")),ctx);
 ctx.showSheet('<input id="iq">');assert.equal(sheet.dataset.stockAlertInventoryReturn,'recount');assert.equal(sheet.dataset.stockAlertPinned,'1');
 ctx.closeModal();assert.equal(open,false);assert.equal(sheet.dataset.stockAlertPinned,undefined);assert.equal(sheet.dataset.stockAlertInventoryReturn,undefined);
 sheet.dataset.stockAlertPinned='1';sheet.dataset.stockAlertInventoryReturn='recount';ctx.showSheet('<h3>Другое окно</h3>');assert.equal(sheet.dataset.stockAlertPinned,undefined);assert.equal(sheet.dataset.stockAlertInventoryReturn,undefined);
 assert.match(html,/id="modal" class="modal" onclick="if\(event.target===this&&!document.getElementById\('sheet'\)\?\.dataset\?\.stockAlertPinned\)closeModal\(\)"/);
});
