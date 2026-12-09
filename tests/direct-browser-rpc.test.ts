import { createServer, type Server } from "node:http";
import { randomUUID } from "node:crypto";
import { afterEach, expect, it } from "vitest";
import { DirectBrowserRpcClient } from "../src/server/integrations/direct-browser-rpc";
import { BrowserRpcReplayGuard, sealBrowserRpcEpoch, sealBrowserRpcResponse, type BrowserRpcBinding } from "../src/server/integrations/browser-rpc-protocol";

const key=Buffer.alloc(32,81).toString("base64");const servers:Server[]=[];
afterEach(async()=>{for(const server of servers){server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));}servers.length=0;});
const binding=():BrowserRpcBinding=>({owner:"http-fixture",attemptId:randomUUID(),connectionId:randomUUID(),connectionVersion:randomUUID(),clientId:"12345",login:"fixture-owner",expiresAt:Date.now()+600000});
async function endpoint(mode="normal"){
  const calls:string[]=[];const epoch=randomUUID(),guard=new BrowserRpcReplayGuard(key,100,epoch);
  const server=createServer(async(req,res)=>{
    calls.push(req.method+" "+new URL(req.url!,"http://localhost").pathname);
    if(mode==="redirect"){res.writeHead(302,{Location:"http://127.0.0.1:1/foreign"});res.end();return;}
    res.setHeader("Content-Type","application/json");res.setHeader("Cache-Control","no-store");
    const url=new URL(req.url!,"http://localhost");
    if(url.pathname==="/epoch"){
      res.end(JSON.stringify(sealBrowserRpcEpoch(url.searchParams.get("challenge")!,mode==="wrong-key"?Buffer.alloc(32,82).toString("base64"):key,Date.now(),epoch)));return;
    }
    const chunks:Buffer[]=[];for await(const chunk of req)chunks.push(Buffer.from(chunk));
    const request=guard.accept(JSON.parse(Buffer.concat(chunks).toString("utf8")));
    if(mode==="oversized"){res.end(JSON.stringify({junk:"x".repeat(4*1024*1024)}));return;}
    if(mode==="mismatch")request.binding.owner="foreign-owner";
    const outcome=mode==="busy"?{ok:false as const,error:"busy" as const}:{ok:true as const,value:{state:"pending",echoedAction:request.command.action}};
    res.end(JSON.stringify(sealBrowserRpcResponse(request,outcome,key)));
  });servers.push(server);await new Promise<void>(resolve=>server.listen(0,"127.0.0.1",resolve));
  const address=server.address();if(!address||typeof address==="string")throw Error("No test port");
  return {client:new DirectBrowserRpcClient({url:`http://127.0.0.1:${address.port}`,key}),calls};
}
it("настоящий HTTP обменивается зашифрованными данными и проверяет номер службы",async()=>{
  const f=await endpoint();expect(await f.client.call(binding(),{action:"status"})).toEqual({state:"pending",echoedAction:"status"});
  expect(f.calls).toEqual(["GET /epoch","POST /rpc"]);
});
it.each(["redirect","wrong-key"])("отказ %s до команды не запускает действие",async mode=>{
  const f=await endpoint(mode);await expect(f.client.call(binding(),{action:"status"})).rejects.toThrow();expect(f.calls).toEqual(["GET /epoch"]);
});
it.each(["oversized","mismatch","busy"])("ответ %s не принимается и не повторяет действие",async mode=>{
  const f=await endpoint(mode);await expect(f.client.call(binding(),{action:"status"})).rejects.toThrow();expect(f.calls).toEqual(["GET /epoch","POST /rpc"]);
});
it("адрес и ключ задаются только закрытой конфигурацией",()=>{
  for(const url of ["file:///tmp/service","http://user:password@localhost","http://localhost/path","http://localhost/?secret=1"]){expect(()=>new DirectBrowserRpcClient({url,key})).toThrow();}
});
