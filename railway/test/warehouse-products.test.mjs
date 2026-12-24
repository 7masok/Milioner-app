import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizedProduct, stripProductsFromState } from '../src/warehouse-products.js';

test('products leave the warehouse document but keep their stock', () => {
  const next = stripProductsFromState({
    settings: { currency: 'KZT' },
    products: [{ id: 'a', name: 'Товар', stock: 4, kaspi: 'SKU-1' }]
  });
  assert.equal(next.products, undefined);
  assert.equal(next.settings.currency, 'KZT');
});

test('a product without an id is not stored', () => {
  const product = normalizedProduct({ id: 'a', name: 'Товар', stock: '4', kaspi: 'SKU-1', photo: 'data:image/jpeg;base64,xx' });
  assert.equal(product.stock, 4);
  assert.equal(product.kaspi, 'SKU-1');
  assert.equal(product.photo.startsWith('data:image'), true);
  assert.equal(normalizedProduct({ name: 'без номера' }), null);
});

test('catalog mirror reconciles hundreds of products and all managed marketplace links in four statements', async () => {
  const { PGlite } = await import('@electric-sql/pglite');
  const { readFileSync } = await import('node:fs');
  const { mirrorProducts } = await import('../src/warehouse-products.js');
  const db = new PGlite();
  try {
    const migration = readFileSync(new URL('../migrations/001_initial.sql', import.meta.url), 'utf8');
    await db.exec(migration.slice(migration.indexOf('CREATE TABLE IF NOT EXISTS products ('),migration.indexOf('CREATE TABLE IF NOT EXISTS marketplace_order_lines (')));
    let queries = 0;
    const client={query(sql,params){queries++;return db.query(sql,params);}};
    const products=Array.from({length:462},(_,i)=>({id:'p'+i,name:'Товар '+i,category:'Брелоки',photo:i===0?'data:image/jpeg;base64,xx':'',min:2,stock:3,cost:173.09,totalProfit:17,createdAt:100,kaspi:'K'+i,wb:'W'+i,wbAliases:['B'+i,'B'+i,''],wb2:'X'+i,ozon:'O'+i}));
    await db.transaction(async tx=>mirrorProducts({query:(sql,params)=>{queries++;return tx.query(sql,params)}},products,200));
    assert.equal(queries,4);
    assert.equal(Number((await db.query('SELECT count(*) AS n FROM products')).rows[0].n),462);
    assert.equal(Number((await db.query('SELECT count(*) AS n FROM product_links')).rows[0].n),462*5);
    const original=(await db.query("SELECT id,created_at FROM product_links WHERE market='WB' AND sku='W0'")).rows[0];
    await db.query("INSERT INTO product_links(product_id,market,sku,created_at,updated_at) VALUES('p0','Other','keep',100,100)");
    // One inventory correction, alias removal, SKU transfer, deleted product,
    // and duplicate SKU matching (last authoritative product wins as before).
    products[0]={...products[0],stock:1,cost:180,wb:'new',wbAliases:[],min:-4};
    products[1]={...products[1],wb:'W0',wb2:'shared'};
    products[2]={...products[2],wb2:'shared'};
    products.pop();products.push({name:'no ID'});
    queries=0;
    const start=performance.now();
    await db.transaction(tx=>mirrorProducts({query:(sql,params)=>{queries++;return tx.query(sql,params)}},products,300));
    const elapsed=Math.round(performance.now()-start);
    assert.equal(queries,4);
    assert.equal(Number((await db.query('SELECT count(*) AS n FROM products')).rows[0].n),461);
    assert.equal((await db.query("SELECT stock,cost,min_stock,created_at,updated_at FROM products WHERE id='p0'")).rows[0].stock,1);
    const row=(await db.query("SELECT stock,cost,min_stock,created_at,updated_at FROM products WHERE id='p0'")).rows[0];
    assert.equal(row.cost,180);assert.equal(row.min_stock,0);assert.equal(Number(row.created_at),100);assert.equal(Number(row.updated_at),300);
    assert.equal((await db.query("SELECT product_id FROM product_links WHERE market='WB' AND sku='W0'")).rows[0].product_id,'p1');
    const moved=(await db.query("SELECT id,created_at FROM product_links WHERE market='WB' AND sku='W0'")).rows[0];
    assert.deepEqual(moved,original);
    assert.equal((await db.query("SELECT product_id FROM product_links WHERE market='WB2' AND sku='shared'")).rows[0].product_id,'p2');
    assert.equal((await db.query("SELECT sku FROM product_links WHERE market='WB' AND sku='B0'")).rows.length,0);
    assert.equal((await db.query("SELECT sku FROM product_links WHERE product_id='p461'")).rows.length,0);
    assert.equal((await db.query("SELECT product_id FROM product_links WHERE market='Other' AND sku='keep'")).rows[0].product_id,'p0');
    console.log('Mirror benchmark (local PostgreSQL-compatible engine, 461 products):',elapsed+'ms',queries+' statements');
    // Empty snapshot retains legacy behavior. Invalid data rolls back the
    // entire transaction, including link mutations.
    await mirrorProducts(client,[],400);assert.equal(queries,4);
    await assert.rejects(db.transaction(tx=>mirrorProducts(tx,[{id:'p0',name:'broken',stock:1.5}],400)));
    assert.equal((await db.query("SELECT stock,name FROM products WHERE id='p0'")).rows[0].stock,1);
    assert.equal(Number((await db.query('SELECT count(*) AS n FROM products')).rows[0].n),461);
  } finally { await db.close(); }
});
