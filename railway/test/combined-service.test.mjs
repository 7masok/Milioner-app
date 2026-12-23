import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {combinedConfig} from '../scripts/combined-config.mjs';
import {readonlyRehearsalGuard} from '../src/readonly-rehearsal.js';

const env={
 INFERNO_EMBEDDED:'true', DATABASE_URL:'postgresql://user:local-password@postgres.railway.internal:5432/railway?sslmode=require',
 INFERNO_DATABASE_NAME:'inferno', APP_ADMIN_TOKEN:'main-token', INFERNO_ADMIN_TOKEN:'child-token',
 CORS_ORIGIN:'https://main.example', INFERNO_CORS_ORIGIN:'https://child.example', INFERNO_WEBAUTHN_RP_ID:'child.example',
 WB_TOKEN:'main-WB',WB2_TOKEN:'main-WB2',KASPI_TOKEN:'main-Kaspi',OZON_PERFORMANCE_CLIENT_SECRET:'main-Ozon',PORT:'8080',
 INFERNO_WRITES_ENABLED:'true',INFERNO_SYNC_ENABLED:'true',INFERNO_STOCK_PUBLISH_ENABLED:'true'
};
test('combined service routes through loopback and uses distinct logical databases with isolated credentials',()=>{
 const {main,child,live}=combinedConfig(env);
 assert.equal(main.DATABASE_URL,env.DATABASE_URL);
 assert.equal(main.INFERNO_API_URL,'http://127.0.0.1:3001');
 assert.equal(new URL(child.DATABASE_URL).hostname,'postgres.railway.internal');
 assert.equal(new URL(child.DATABASE_URL).pathname,'/inferno');
 assert.equal(new URL(child.DATABASE_URL).search,'?sslmode=require');
 assert.equal(child.PORT,'3001');assert.equal(child.STORE_PROFILE,'WB3');
 assert.equal(child.APP_ADMIN_TOKEN,'child-token');
 for(const k of ['WB_TOKEN','WB2_TOKEN','KASPI_TOKEN','OZON_PERFORMANCE_CLIENT_SECRET','INFERNO_ADMIN_TOKEN','INFERNO_API_URL'])assert.equal(child[k],undefined);
 assert.equal(live,false);
 assert.equal(child.WAREHOUSE_WRITES_ENABLED,'false');assert.equal(child.MARKET_SYNC_ENABLED,'false');assert.equal(child.WB3_STOCK_PUBLISH_ENABLED,'false');
 assert.equal(child.WAREHOUSE_READONLY_REHEARSAL,'true');
});
test('live flags require explicit cutover and reject accidental same DB or profile',()=>{
 const child=combinedConfig({...env,INFERNO_LOCAL_LIVE:'true'}).child;
 for(const k of ['WAREHOUSE_WRITES_ENABLED','MARKET_SYNC_ENABLED','WB3_STOCK_PUBLISH_ENABLED'])assert.equal(child[k],'true');
 assert.equal(child.WAREHOUSE_READONLY_REHEARSAL,'false');
 assert.throws(()=>combinedConfig({...env,INFERNO_DATABASE_NAME:'railway'}),/distinct database/);
 assert.throws(()=>combinedConfig({...env,STORE_PROFILE:'WB3'}),/main service/);
 assert.throws(()=>combinedConfig({...env,PORT:'3001'}),/Invalid main port/);
 assert.throws(()=>combinedConfig({...env,INFERNO_ADMIN_TOKEN:''}),/token/);
});
test('rehearsal permits read-only snapshots, denies mutation and refresh; app skips workers',()=>{
 for(const [method,path,query,allowed] of [['GET','/health',{},true],['GET','/api/warehouse-state',{},true],['GET','/api/orders',{},true],['PUT','/api/warehouse-state',{},false],['POST','/api/wb3/sync',{},false],['GET','/api/warehouse-state',{refresh:'1'},false],['GET','/api/ads/campaigns',{},false]]){
  let accepted=false,status;const res={status(c){status=c;return this},json(){}};
  readonlyRehearsalGuard({method,path,query},res,()=>accepted=true);
  assert.equal(accepted,allowed);if(!allowed)assert.equal(status,503);
 }
 const server=readFileSync(new URL('../src/server.js',import.meta.url),'utf8');
 assert.ok(server.indexOf('if(readonlyRehearsal)return;')<server.lastIndexOf('startWbSyncLoop();'));
 const rail=JSON.parse(readFileSync(new URL('../../railway.json',import.meta.url),'utf8'));
 assert.match(rail.deploy.startCommand,/INFERNO_EMBEDDED/);assert.match(rail.deploy.startCommand,/else exec npm start/);
 const launcher=readFileSync(new URL('../scripts/start-combined.mjs',import.meta.url),'utf8');
 assert.match(launcher,/pg_try_advisory_lock/);
 assert.ok(launcher.indexOf('await acquireLease();')<launcher.indexOf("launch('src/server.js',config.child)"));
});
