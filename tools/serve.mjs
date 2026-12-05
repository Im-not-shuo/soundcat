import http from 'node:http';
import https from 'node:https';
import {readFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import path from 'node:path';
const args=process.argv.slice(2);
const value=(flag,fallback)=>{const index=args.indexOf(flag);return index<0?fallback:args[index+1];};
if(args.includes('--help')){console.log('node tools/serve.mjs [--host 127.0.0.1] [--port 8765] [--https --cert cert.pem --key key.pem]');process.exit(0);}
const secure=args.includes('--https'),host=value('--host','127.0.0.1'),port=Number(value('--port','8765'));
if(!Number.isInteger(port)||port<1||port>65535)throw new Error('端口无效。');
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const allowed=new Set(['index.html','style.css','modem.js','files.js','estimates.js','tuning.js','protocol.js','audio.js','simplex.js','spectrum.js','awake.js','app.js']);
const types={'.html':'text/html; charset=utf-8','.css':'text/css; charset=utf-8','.js':'text/javascript; charset=utf-8'};
const handler=async(req,res)=>{
  let name;try{name=decodeURIComponent(new URL(req.url,'http://localhost').pathname).slice(1)||'index.html';}catch{res.writeHead(400);res.end();return;}
  if(!['GET','HEAD'].includes(req.method)||!allowed.has(name)){res.writeHead(404);res.end('Not found');return;}
  try{const body=await readFile(path.join(root,name));res.writeHead(200,{'Content-Type':types[path.extname(name)],'Cache-Control':'no-store','X-Content-Type-Options':'nosniff'});res.end(req.method==='HEAD'?undefined:body);}
  catch{res.writeHead(500);res.end('Unable to read application');}
};
let server;
if(secure){const cert=value('--cert'),key=value('--key');if(!cert||!key)throw new Error('HTTPS 需要 --cert 和 --key；手机需要信任该证书。');server=https.createServer({cert:await readFile(cert),key:await readFile(key)},handler);}
else server=http.createServer(handler);
server.listen(port,host,()=>console.log(`Soundcat: ${secure?'https':'http'}://${host}:${port}\n手机访问必须使用受信任的 HTTPS；文件和请求仍只通过声波传输。`));
