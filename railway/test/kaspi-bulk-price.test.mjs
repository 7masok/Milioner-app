import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const script = readFileSync(new URL('../../prices-v1.js', import.meta.url), 'utf8');
function fixture({ ready = true, confirmed = true, saved = true, pushed = true, wb3Only = false, savedUi = {} } = {}) {
  const elements = new Map(), alerts = [], confirmations = [], calls = { save: 0, push: 0 };
  const element = id => {
    if (!elements.has(id)) elements.set(id, { value: '', innerHTML: '', textContent: '', classList: { contains: () => true, toggle() {} }, setAttribute() {} });
    return elements.get(id);
  };
  const products = [{ id: 'yellow', kaspiPrice: 890 }, { id: 'red', kaspiPrice: 890 }, { id: 'knife', kaspiPrice: 1200 }];
  const rows = [
    { market: 'Kaspi', productId: 'yellow', sku: '1', name: 'Тетрис жёлтый', price: 890 },
    { market: 'Kaspi', productId: 'red', sku: '2', name: 'Тетрис красный', price: 890 },
    { market: 'Kaspi', productId: 'knife', sku: '3', name: 'Нож', price: 1200 },
    { market: 'Kaspi', sku: '4', name: 'Тетрис без привязки', price: 890 },
    { market: 'Kaspi', sku: '5', name: 'Тетрис ошибка', error: 'fixture error' }
  ];
  let sheet = '';
  const ctx = {
    KEY: 'fixture', WB3_ONLY:wb3Only, MILLIONER_API: 'https://fixture.invalid', console, setTimeout,
    state: { products }, localStorage: { getItem: () => JSON.stringify(savedUi), setItem() {} },
    document: { getElementById: element, querySelectorAll: () => [], querySelector: () => null, body: { contains: () => false } },
    showSheet: html => { sheet = html; element('priceWorkbenchPrice').value = ''; }, closeModal() {},
    requireWarehouseEditReady: () => ready,
    save() { calls.save++; return saved; }, async pushWarehouseToServer() { calls.push++; return pushed; },
    confirm: question => { confirmations.push(question); return confirmed; }, alert: text => alerts.push(text),
    async fetch(url, options = {}) {
      assert.notEqual(options.method, 'POST', 'Kaspi uses the existing warehouse save, never a WB request');
      const data = { fetchedAt: Date.now(), rows: url.includes('market=Kaspi') ? rows : [] };
      return { ok: true, text: async () => JSON.stringify(data) };
    }
  };
  ctx.window = ctx; runInNewContext(script, ctx);
  return { ctx, element, products, alerts, confirmations, calls, sheet: () => sheet };
}

test('Kaspi select all respects search and hidden rows; a confirmed batch saves once and retains unlinked selections', async () => {
  const f = fixture(), { ctx, element } = f;
  await ctx.renderPrices();
  assert.equal(element('priceBulkTools').hidden, false);
  assert.equal(element('priceBulkPrice').textContent, 'Изменить цену');
  assert.equal(element('priceBulkNight').hidden, true);
  assert.match(element('priceList').innerHTML, /price-row-select/);
  ctx.hidePriceRow(1); ctx.priceSearch('Тетрис'); ctx.priceSelectAllVisible(true);
  assert.equal(element('priceSelectedCount').textContent, 'Выбрано 2');
  assert.equal(element('priceSelectAll').checked, true);
  ctx.openPriceWorkbench('price');
  assert.match(f.sheet(), /Kaspi · 2/);
  assert.doesNotMatch(f.sheet(), /priceWorkbenchDiscount/);
  element('priceWorkbenchPrice').value = '990'; ctx.priceWorkbenchPreview();
  assert.match(element('priceWorkbenchPreview').innerHTML, /890 ₸ → 990 ₸/);
  assert.match(element('priceWorkbenchPreview').innerHTML, /Товар не привязан/);
  await ctx.submitPriceWorkbench();
  assert.deepEqual(f.products.map(p => p.kaspiPrice), [990, 890, 1200]);
  assert.deepEqual(f.calls, { save: 1, push: 1 });
  assert.equal(element('priceSelectedCount').textContent, 'Выбрано 1');
  assert.match(element('priceStatus').textContent, /XML обновлён/);
  assert.match(f.alerts[0], /Тетрис без привязки/);
  ctx.priceSelectAllVisible(false); assert.equal(element('priceSelectedCount').textContent, '');
});

test('advertising price editor reuses warehouse saves and invalidates the Prices snapshot',async()=>{
  const f=fixture();
  f.products[0].kaspi='1';
  assert.equal((await f.ctx.kaspiAdvertisingPrices.load()).rows[0].price,890);
  const result=await f.ctx.kaspiAdvertisingPrices.save('yellow',990);
  assert.equal(result.previous,890);
  assert.equal(result.price,990);
  assert.deepEqual(f.products.map(p=>p.kaspiPrice),[990,890,1200]);
  assert.deepEqual(f.calls,{save:1,push:1});
  await assert.rejects(f.ctx.kaspiAdvertisingPrices.save('missing',990),/не привязан/);
  await assert.rejects(f.ctx.kaspiAdvertisingPrices.save('yellow',0),/больше нуля/);
});

test('advertising price editor distinguishes local-only saves from server confirmation',async()=>{
  const f=fixture({pushed:false});
  f.products[0].kaspi='1';
  await assert.rejects(f.ctx.kaspiAdvertisingPrices.save('yellow',990),/локально/);
  assert.equal(f.products[0].kaspiPrice,990);
  const readonly=fixture({ready:false});
  readonly.products[0].kaspi='1';
  await assert.rejects(readonly.ctx.kaspiAdvertisingPrices.save('yellow',990),/просмотра/);
  assert.equal(readonly.products[0].kaspiPrice,890);
});

test('Kaspi batch is fixed to its original selection even after switching shops', async () => {
  const f = fixture(), { ctx, element } = f;
  await ctx.renderPrices(); ctx.priceSearch('Тетрис'); ctx.priceSelectRow(0, true);
  assert.equal(element('priceSelectAll').indeterminate, true);
  ctx.openPriceWorkbench('price'); element('priceWorkbenchPrice').value = '1000';
  ctx.priceSetMarket('WB2'); await ctx.renderPrices();
  assert.equal(element('priceSelectedCount').textContent, '');
  await ctx.submitPriceWorkbench();
  assert.deepEqual(f.products.map(p => p.kaspiPrice), [1000, 890, 1200]);
  assert.equal(f.calls.push, 1);
});

for (const options of [{ ready: false }, { confirmed: false }, { saved: false }]) {
  test('Kaspi bulk write does not mutate prices when authorization/readiness/save fails: ' + JSON.stringify(options), async () => {
    const f = fixture(options); await f.ctx.renderPrices(); f.ctx.priceSelectRow(0, true);
    f.ctx.openPriceWorkbench('price'); f.element('priceWorkbenchPrice').value = '990';
    await f.ctx.submitPriceWorkbench();
    assert.equal(f.products[0].kaspiPrice, 890);
    assert.equal(f.calls.push, 0);
    assert.equal(f.element('priceSelectedCount').textContent, 'Выбрано 1');
  });
}

test('Kaspi rejects zero, fractional and malformed bulk prices without saving', async () => {
  const f = fixture(); await f.ctx.renderPrices(); f.ctx.priceSelectRow(0, true); f.ctx.openPriceWorkbench('price');
  for (const value of ['', '0', '-1', '1.5', 'bad']) {
    f.element('priceWorkbenchPrice').value = value; f.ctx.priceWorkbenchPreview(); await f.ctx.submitPriceWorkbench();
    assert.equal(f.element('priceWorkbenchApply').disabled, true);
  }
  assert.equal(f.calls.save, 0); assert.equal(f.products[0].kaspiPrice, 890);
});

test('Kaspi server rejection keeps selection and never claims confirmed success', async () => {
  const f = fixture({ pushed: false }); await f.ctx.renderPrices(); f.ctx.priceSelectRow(0, true); f.ctx.openPriceWorkbench('price');
  f.element('priceWorkbenchPrice').value = '990'; await f.ctx.submitPriceWorkbench();
  assert.equal(f.element('priceSelectedCount').textContent, 'Выбрано 1');
  assert.doesNotMatch(f.element('priceStatus').textContent, /Цены Kaspi сохранены|XML обновлён/);
  assert.match(f.alerts[0], /не подтверждено сервером/);
});


test('compact market picker restores the selected store and resets bulk disclosure without extra reads',()=>{
  const f=fixture({savedUi:{market:'WB2',q:'Крылья'}});
  const {ctx,element}=f;
  assert.equal(element('priceMarketSelect').value,'WB2');
  assert.equal(element('priceSearch').value,'Крылья');
  assert.equal(element('priceGroupTools').hidden,false);
  assert.equal(element('priceGroupActions').hidden,false);
  ctx.priceToggleBulkTools();
  assert.equal(element('priceBulkTools').open,true);
  ctx.priceToggleBulkTools();
  assert.equal(element('priceBulkTools').open,false);
  ctx.priceToggleBulkTools();
  let reads=0;ctx.renderPrices=()=>{reads++};
  ctx.priceSetMarket('WB2');assert.equal(reads,0);
  ctx.priceSetMarket('Ozon');assert.equal(reads,1);
  assert.equal(element('priceMarketSelect').value,'Ozon');
  assert.equal(element('priceBulkTools').open,false);
  assert.equal(element('priceBulkTools').hidden,true);
  assert.equal(element('priceGroupActions').hidden,true);
  ctx.priceSetMarket('Kaspi');assert.equal(reads,2);
  assert.equal(element('priceBulkTools').hidden,false);
  assert.equal(element('priceBulkDocuments').hidden,true);
  assert.equal(element('priceBulkPrice').textContent,'Изменить цену');
});
test('legacy WB3 profile exposes only its permitted store in the compact picker',()=>{
  const {ctx,element,sheet}=fixture({wb3Only:true,savedUi:{market:'Kaspi'}});
  const select=element('priceMarketSelect');
  assert.equal(select.value,'WB');
  assert.equal(element('priceMarketLabel').textContent,'WB3');
  ctx.openPriceMarketMenu();assert.match(sheet(),/choosePriceMarket\('WB'\)/);assert.doesNotMatch(sheet(),/choosePriceMarket\('(?:Kaspi|WB2|WB3|Ozon)'\)/);
  assert.match(sheet(),/Учёт остатков WB3/);
  let reads=0;ctx.renderPrices=()=>{reads++};
  ctx.priceSetMarket('WB2');assert.equal(reads,0);assert.equal(select.value,'WB');
});

test('header refresh delegates once to Prices and releases its busy indicator',async()=>{
  const {ctx,element}=fixture();
  const button=element('syncNowButton');button.classList.add=()=>{};button.classList.remove=()=>{};button.removeAttribute=()=>{};
  let calls=0,finish;
  ctx.priceRefresh=()=>{calls++;return new Promise(resolve=>{finish=resolve})};
  const first=ctx.priceRefreshFromHeader();
  assert.equal(button.disabled,true);
  await ctx.priceRefreshFromHeader();assert.equal(calls,1);
  finish();await first;assert.equal(button.disabled,false);
});

test('custom menu lists stores with separate stock actions only for WB, selection closes and renders once',()=>{
 const {ctx,element,sheet}=fixture({savedUi:{market:'WB2'}});
 let reads=0,closed=0;ctx.renderPrices=()=>{reads++};ctx.closeModal=()=>{closed++};
 ctx.openPriceMarketMenu();assert.equal(reads,0);
 for(const market of ['Kaspi','WB','WB2','WB3','Ozon'])assert.ok(sheet().includes("choosePriceMarket('"+market+"')"));
 for(const market of ['WB','WB2','WB3'])assert.ok(sheet().includes("expandPriceMarketStock('"+market+"')"));
 for(const market of ['Kaspi','Ozon'])assert.ok(!sheet().includes("expandPriceMarketStock('"+market+"')"));
 assert.match(sheet(),/aria-pressed="true" onclick="choosePriceMarket\('WB2'\)"/);
 ctx.choosePriceMarket('WB2');assert.equal(reads,0);assert.equal(closed,1);
 ctx.choosePriceMarket('WB3');assert.equal(reads,1);assert.equal(closed,2);assert.equal(element('priceMarketLabel').textContent,'WB3');
});
