import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:net';
import test from 'node:test';
import WebSocket from 'ws';
import { createDesktopServer } from './desktop-server.mjs';
import { desktopPublicKey, desktopSigningKey, signDesktopPermission } from './desktop-capability.mjs';

const binding=()=>({owner:'fixture-owner',attemptId:randomUUID(),connectionId:randomUUID(),connectionVersion:randomUUID(),clientId:'123',login:'fixture',expiresAt:Date.now()+60000});
async function fixture(t, options={}) {
  const key=desktopSigningKey(randomBytes(32).toString('base64'));let starts=0,stops=0;
  const tcp=createServer(socket=>socket.pipe(socket));await new Promise(resolve=>tcp.listen(0,'127.0.0.1',resolve));
  const runtime=createDesktopServer({publicKey:desktopPublicKey(key),createSession:async()=>{
    starts++;if(options.startError)throw Error('private-fixture-error');
    return{password:'fixture-password',vncPort:tcp.address().port,browserEndpoint:'ws://127.0.0.1:1',close:async()=>{stops++;if(options.closeError)throw Error('private-cleanup-error');}};
  },...options.clock});
  await new Promise(resolve=>runtime.server.listen(0,'127.0.0.1',resolve));
  const base='http://127.0.0.1:'+runtime.server.address().port;
  t.after(async()=>{await runtime.close().catch(()=>{});await new Promise(resolve=>tcp.close(resolve));});
  const permission=(purpose,b)=>signDesktopPermission(key,purpose,b);
  const call=(purpose,b,token=permission(purpose,b))=>fetch(base+'/'+purpose,{method:'POST',headers:{'x-shturman-desktop':token}});
  return{base,permission,call,counts:()=>({starts,stops})};
}
test('health is read-only and unprivileged start is rejected',async t=>{const f=await fixture(t);assert.equal((await fetch(f.base+'/health')).status,200);assert.equal((await fetch(f.base+'/start',{method:'POST'})).status,409);assert.deepEqual(f.counts(),{starts:0,stops:0});});
test('same permission cannot start twice',async t=>{const f=await fixture(t),b=binding(),token=f.permission('start',b);assert.equal((await f.call('start',b,token)).status,200);assert.equal((await f.call('start',b,token)).status,409);assert.deepEqual(f.counts(),{starts:1,stops:0});});
test('same attempt can reconnect without creating another desktop',async t=>{const f=await fixture(t),b=binding();assert.equal((await f.call('start',b)).status,200);assert.equal((await f.call('start',b)).status,200);assert.equal((await f.call('status',b)).status,200);assert.deepEqual(f.counts(),{starts:1,stops:0});});
for(const field of ['owner','attemptId','connectionId','connectionVersion','clientId','login','expiresAt'])test(`different ${field} cannot read, stop or replace a desktop`,async t=>{
 const f=await fixture(t),b=binding();await f.call('start',b);const other={...b,[field]:field==='clientId'?'456':field==='owner'?'other':field==='login'?'other-login':field==='expiresAt'?b.expiresAt+1:randomUUID()};
 for(const action of ['start','status','stop'])assert.equal((await f.call(action,other)).status,409);
 assert.deepEqual(f.counts(),{starts:1,stops:0});assert.equal((await f.call('status',b)).status,200);
});
test('after full cleanup another owner can start',async t=>{const f=await fixture(t),b=binding();await f.call('start',b);assert.equal((await f.call('stop',b)).status,200);const other={...binding(),owner:'second'};assert.equal((await f.call('start',other)).status,200);assert.deepEqual(f.counts(),{starts:2,stops:1});});
test('repeated signed cleanup is safe after the same attempt stopped',async t=>{const f=await fixture(t),b=binding();await f.call('start',b);await f.call('stop',b);assert.equal((await f.call('stop',b)).status,200);assert.deepEqual(f.counts(),{starts:1,stops:1});});
test('failed cleanup locks the manager instead of reusing its screen',async t=>{const f=await fixture(t,{closeError:true}),b=binding();await f.call('start',b);assert.equal((await f.call('stop',b)).status,409);assert.equal((await fetch(f.base+'/health')).status,503);assert.equal((await f.call('start',binding())).status,409);assert.deepEqual(f.counts(),{starts:1,stops:1});});
test('failed launch does not leak its reason or return a ready desktop',async t=>{const f=await fixture(t,{startError:true});const r=await f.call('start',binding());assert.equal(r.status,409);assert.deepEqual(await r.json(),{error:'desktop_unavailable'});});
test('signed view stream transports bytes and is closed by revocation',async t=>{
 const f=await fixture(t),b=binding();await f.call('start',b);
 const ws=new WebSocket(f.base.replace('http','ws')+'/view',{headers:{'x-shturman-desktop':f.permission('view',b)}});
 await new Promise((resolve,reject)=>{ws.once('open',resolve);ws.once('error',reject);});
 const message=new Promise(resolve=>ws.once('message',resolve));ws.send(Buffer.from('fixture-frame'));assert.equal((await message).toString(),'fixture-frame');
 const closed=new Promise(resolve=>ws.once('close',resolve));await f.call('stop',b);await closed;assert.equal(ws.readyState,WebSocket.CLOSED);
});
test('view permission cannot access the Playwright control stream',async t=>{
 const f=await fixture(t),b=binding();await f.call('start',b);
 const ws=new WebSocket(f.base.replace('http','ws')+'/browser',{headers:{'x-shturman-desktop':f.permission('view',b)}});
 const error=await new Promise(resolve=>{ws.once('error',resolve);ws.once('open',()=>resolve(Error('unexpected open')));});assert.match(error.message,/403/);
});
test('actual lease expiry closes the desktop automatically',async t=>{const f=await fixture(t),b={...binding(),expiresAt:Date.now()+250};await f.call('start',b);await new Promise(resolve=>setTimeout(resolve,350));assert.deepEqual(f.counts(),{starts:1,stops:1});assert.equal((await fetch(f.base+'/health')).status,200);});
