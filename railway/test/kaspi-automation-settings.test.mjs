import test from 'node:test';
import assert from 'node:assert/strict';
import {makeKaspiAutomationSettingsRouter,selectedKaspiAutomationCampaigns} from '../src/kaspi-automation-settings.js';
const handler=(router,method)=>router.stack.find(layer=>layer.route?.methods[method]).route.stack.at(-1).handle;
test('campaign options are opt-in and reject strings and malformed keys',()=>{
 assert.deepEqual(selectedKaspiAutomationCampaigns(),[]);
 assert.deepEqual(selectedKaspiAutomationCampaigns({kaspiAutomationCampaigns:{'1:2':true,'1:3':false,'2:3':'true','**':true}}),['1:2']);
});
test('editing one option preserves other settings, disallows another account and respects the worker lock',async()=>{
 let dbState={settings:{other:'unchanged',kaspiAutomationCampaigns:{'11:99':true}}};
 let busy=false;
 const calls=[];
 const db={async query(sql,args){
  calls.push(sql);
  if(sql.includes('try_advisory'))return {rows:[{locked:!busy}]};
  if(sql.startsWith('SELECT payload'))return {rows:[{payload:structuredClone(dbState)}]};
  if(sql.startsWith('UPDATE'))dbState=JSON.parse(args[0]);
  return {rows:[]};
 }};
 const router=makeKaspiAutomationSettingsRouter({db,run:fn=>fn(db),connection:async()=>({connected:true,accountId:'11'})});
 assert.equal(router.stack.filter(layer=>!layer.route).length,2,'owner and origin checks');
 async function put(body){
  const response={code:200,status(code){this.code=code;return this;},json(data){this.body=data;return this;}};
  await handler(router,'put')({body},response,error=>{throw error;});return response;
 }
 assert.equal((await put({key:'77:2',enabled:true})).code,409);
 assert.equal(calls.length,0);
 assert.deepEqual((await put({key:'11:22',enabled:true})).body.selected,['11:22','11:99']);
 assert.equal(dbState.settings.other,'unchanged');
 busy=true;assert.equal((await put({key:'11:22',enabled:false})).code,409);
 assert.equal(dbState.settings.kaspiAutomationCampaigns['11:22'],true);
 busy=false;assert.deepEqual((await put({key:'11:22',enabled:false})).body.selected,['11:99']);
});
