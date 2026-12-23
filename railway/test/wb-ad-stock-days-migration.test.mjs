import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {PGlite} from '@electric-sql/pglite';
const migration=readFileSync(new URL('../migrations/169_wb_campaign_stock_days.sql',import.meta.url),'utf8');
test('migration copies only existing enabled legacy guards into exact campaign stock rules and keeps unrelated controls',async()=>{
 const db=new PGlite();
 try{
  await db.exec(`CREATE TABLE wb_ad_limits(market text,campaign_id bigint,low_stock_mode text default 'warn',week_paused boolean default false,stock_paused boolean default false,manual_paused boolean default false,daily_limit numeric default 0,updated_at bigint not null,PRIMARY KEY(market,campaign_id));
 CREATE TABLE wb_ads_snapshots(market text,payload jsonb);CREATE TABLE wb_price_protection(market text,nm_id bigint,week_guard boolean);CREATE TABLE wb_price_ads(market text,nm bigint,cid bigint);
 INSERT INTO wb_ad_limits(market,campaign_id,low_stock_mode,week_paused,stock_paused,manual_paused,daily_limit,updated_at) VALUES('WB',1,'warn',false,false,true,200,1),('WB',6,'pause',true,true,false,100,1),('WB2',1,'warn',false,false,false,400,1);
 INSERT INTO wb_price_protection VALUES('WB',11,true),('WB',12,false),('WB2',11,false);
 INSERT INTO wb_price_ads VALUES('WB',11,5),('WB',12,9);
 INSERT INTO wb_ads_snapshots VALUES('WB','{"campaigns":[{"id":1,"nmIds":[11]},{"id":2,"nmIds":[12]},{"id":3,"nmIds":[11,12]},{"id":4,"nmIds":[11]}]}'),('WB2','{"campaigns":[{"id":1,"nmIds":[11]}]}');`);
  await db.exec(migration);
  const r=(await db.query('SELECT * FROM wb_ad_limits ORDER BY market,campaign_id')).rows;
  assert.deepEqual(r.map(x=>[x.market,Number(x.campaign_id),x.low_stock_mode,x.low_stock_days]),[['WB',1,'pause',7],['WB',4,'pause',7],['WB',5,'pause',7],['WB',6,'pause',7],['WB2',1,'warn',5]]);
  assert.equal(r[0].manual_paused,true);assert.equal(Number(r[0].daily_limit),200);assert.equal(r[3].stock_paused,true);
  assert.equal((await db.query('SELECT week_guard FROM wb_price_protection WHERE market=\'WB\' AND nm_id=11')).rows[0].week_guard,true,'discount protections are not changed');
 }finally{await db.close()}
});
