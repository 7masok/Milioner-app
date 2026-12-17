import test from 'node:test';
import assert from 'node:assert/strict';
import {PGlite} from '@electric-sql/pglite';
import {readPriceStockHistory} from '../src/kaspi-price-stock-history.js';
import {captureMovementBalance} from '../src/movement-stock-balance.js';

test('existing stock movements can qualify a SKU on day one without new daily samples',async()=>{
  const db=new PGlite();
  try{
    await db.exec(`CREATE TABLE warehouse_products(id text primary key,payload jsonb);
      CREATE TABLE warehouse_movements(id text primary key, product_id text, movement_date bigint,payload jsonb);
      CREATE TABLE kaspi_price_test_stock_days(day date primary key, product_ids text[],hours int)`);
    const from='2026-11-20',day='2026-12-18',start=Date.parse(from+'T00:00:00+05:00'),now=Date.parse(day+'T09:00:00+05:00');
    const move=async(id,date,qty,after,type='излишек',scope='sale')=>{
      const key=id+date+scope;
      const o={id:key,productId:id,type,qty,date};
      await db.query('INSERT INTO warehouse_movements VALUES($1,$2,$3,$4)',[key,id,date,after==null?o:captureMovementBalance(o,after,scope)]);
    };
    const ids=['good','gap','empty','later','no-anchor','does-not-reconcile','sample-veto','bundle','legacy'];
    for(const id of ids)await db.query('INSERT INTO warehouse_products VALUES($1,$2)',[id,{stock:5,kind:id==='bundle'?'bundle':'simple'}]);
    for(const id of ['good','gap','empty','does-not-reconcile','sample-veto','bundle'])await move(id,start-20,6,6);
    await move('good',start+1,-1,5,'продажа');
    await move('good',start+2,-2,0,'передача','at_warehouse');
    await move('gap',start+1,-1,null,'продажа');
    await move('empty',start+1,-6,0,'продажа');
    await move('empty',start+2,5,5);
    await move('later',start+3,5,5);
    await move('sample-veto',start+4,-1,5,'продажа');
    await move('bundle',start+4,-1,5,'продажа');
    await db.query('INSERT INTO warehouse_movements VALUES($1,$2,$3,$4)',['legacy','legacy',start-1,
      {productId:'legacy',date:start-1,qty:5,type:'инвентаризация',extra:'было 0, стало 5'}]);
    await db.query('INSERT INTO kaspi_price_test_stock_days VALUES($1,$2,$3)',['2026-12-17',ids.filter(id=>id!=='sample-veto'),255]);
    assert.deepEqual(await readPriceStockHistory(db,ids,from,day,start,now),new Set(['good','legacy']));
  }finally{await db.close();}
});
