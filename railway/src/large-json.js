// Compress only large read-only replies negotiated by the client. No extra
// provider requests, no new persistent cache and no changes to the JSON shape.
import {gzip as compress} from 'node:zlib';
import {promisify} from 'node:util';
const gzip=promisify(compress);
export async function sendLargeJson(req,res,value){
 if(typeof res.vary==='function')res.vary('Accept-Encoding');
 if(typeof req.acceptsEncodings!=='function'||req.acceptsEncodings('gzip','identity')!=='gzip')return res.json(value);
 const text=JSON.stringify(value);
 const size=Buffer.byteLength(text);
 if(size<64*1024)return res.json(value);
 let compressed;
 try{compressed=await gzip(text,{level:1});}catch{return res.json(value);}
 if(compressed.length>=size)return res.json(value);
 res.type('application/json').set('Content-Encoding','gzip');
 return res.send(compressed);
}
