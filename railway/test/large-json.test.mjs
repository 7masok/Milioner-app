import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import http from 'node:http';
import {gunzipSync} from 'node:zlib';
import {sendLargeJson} from '../src/large-json.js';
test('large JSON respects negotiated encoding, preserves all records and compresses repeated material',async t=>{
 const app=express(),data={revision:42,products:Array.from({length:3000},(_,i)=>({id:String(i),name:'Данные склада',quantity:10,market:'WB3',warehouse:'Инферно'}))};
 app.get('/snapshot',(req,res)=>sendLargeJson(req,res,data));
 const server=app.listen(0,'127.0.0.1');await new Promise(r=>server.on('listening',r));t.after(()=>server.close());
 async function get(encoding){return new Promise((resolve,reject)=>http.get({host:'127.0.0.1',port:server.address().port,path:'/snapshot',headers:{'Accept-Encoding':encoding}},r=>{const chunks=[];r.on('data',x=>chunks.push(x));r.on('end',()=>resolve({headers:r.headers,body:Buffer.concat(chunks)}));r.on('error',reject)}).on('error',reject));}
 const raw=await get('identity'),zipped=await get('gzip, deflate, br'),refused=await get('gzip;q=0, identity');
 assert.equal(raw.headers['content-encoding'],undefined);assert.equal(refused.headers['content-encoding'],undefined);
 assert.equal(zipped.headers['content-encoding'],'gzip');assert.match(zipped.headers.vary,/Accept-Encoding/i);assert.match(zipped.headers['content-type'],/application\/json/);
 assert.deepEqual(JSON.parse(gunzipSync(zipped.body)),data);assert.deepEqual(JSON.parse(raw.body),data);
 assert.equal(raw.body.length,refused.body.length);assert.ok(zipped.body.length<raw.body.length/5);
});
