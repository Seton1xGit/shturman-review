import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { BrowserRpcReplayGuard, openBrowserRpcRequest, openBrowserRpcResponse, sealBrowserRpcRequest, sealBrowserRpcResponse, type BrowserRpcBinding, type BrowserRpcCommand } from "../src/server/integrations/browser-rpc-protocol";

const now=1800000000000, key=Buffer.alloc(32,81).toString("base64");
const binding:BrowserRpcBinding={owner:"rpc-owner",attemptId:randomUUID(),connectionId:randomUUID(),connectionVersion:randomUUID(),clientId:"12345",login:"fixture-owner",expiresAt:now+600000};
const request=()=>sealBrowserRpcRequest(binding,{action:"status"},key,now);

it("шифрует запрос и ответ, не раскрывая владельца и ввод",()=>{
  const command:BrowserRpcCommand={action:"input",frameId:randomUUID(),input:{kind:"type",text:"synthetic_login_secret"}};
  const sealed=sealBrowserRpcRequest(binding,command,key,now);
  expect(JSON.stringify(sealed.wire)).not.toContain("synthetic_login_secret");
  expect(JSON.stringify(sealed.wire)).not.toContain("rpc-owner");
  const opened=openBrowserRpcRequest(sealed.wire,key,now);expect(opened.binding).toEqual(binding);expect(opened.command).toEqual(command);
  const response=sealBrowserRpcResponse(opened,{ok:true,value:{state:"pending",fixture:"response_secret"}},key,now+1);
  expect(JSON.stringify(response)).not.toContain("response_secret");
  expect(openBrowserRpcResponse(response,key,sealed,now+2)).toEqual({ok:true,value:{state:"pending",fixture:"response_secret"}});
});
it.each(["start","status","frame","finish","disconnect"] as const)("принимает только фиксированное действие %s",action=>{
  expect(openBrowserRpcRequest(sealBrowserRpcRequest(binding,{action},key,now).wire,key,now).command).toEqual({action});
});
it("поддерживает большое состояние ответа без обрезки",()=>{
  const r=request(),outcome={ok:true as const,value:{state:"Ж🌿".repeat(50000)}};
  expect(openBrowserRpcResponse(sealBrowserRpcResponse(r,outcome,key,now),key,r,now)).toEqual(outcome);
});
it("не принимает другой ключ и отражённый запрос вместо ответа",()=>{
  const r=request();expect(()=>openBrowserRpcRequest(r.wire,Buffer.alloc(32,82).toString("base64"),now)).toThrow();
  expect(()=>openBrowserRpcResponse(r.wire,key,r,now)).toThrow();
});
it.each(["id","issuedAt","expiresAt","iv","tag","body"] as const)("не принимает подмену поля %s",field=>{
  const r=request();const wire={...r.wire};
  if(field==="id")wire.id=randomUUID();else if(field==="issuedAt"||field==="expiresAt")wire[field]--;
  else wire[field]=(wire[field][0]==="A"?"B":"A")+wire[field].slice(1);
  expect(()=>openBrowserRpcRequest(wire,key,now)).toThrow();
});
it("не принимает ответ другой команды или другого источника",()=>{
  const a=request(),b=request(),response=sealBrowserRpcResponse(a,{ok:true,value:{}},key,now);
  expect(()=>openBrowserRpcResponse(response,key,b,now)).toThrow();
  for(const field of ["owner","attemptId","connectionId","connectionVersion","clientId","login"] as const){
    const changed={...a,binding:{...a.binding,[field]:field==="clientId"?"99999":randomUUID()}};
    expect(()=>openBrowserRpcResponse(response,key,changed,now)).toThrow();
  }
});
it("срок запроса ограничен сроком разрешения и не дольше 20 секунд",()=>{
  const short=sealBrowserRpcRequest({...binding,expiresAt:now+1000},{action:"status"},key,now);
  expect(short.wire.expiresAt).toBe(now+1000);expect(request().wire.expiresAt).toBe(now+20000);
  expect(()=>openBrowserRpcRequest(short.wire,key,now+1000)).toThrow();
  expect(()=>sealBrowserRpcRequest({...binding,expiresAt:now},{action:"status"},key,now)).toThrow();
});
it("не принимает часы слишком далеко в будущем",()=>{
  const r=sealBrowserRpcRequest(binding,{action:"status"},key,now+3000);
  expect(()=>openBrowserRpcRequest(r.wire,key,now)).toThrow();
});
it("повтор не выполняется даже при другом регистре UUID",()=>{
  const guard=new BrowserRpcReplayGuard(key,2),r=request();expect(guard.accept(r.wire,now).binding).toEqual(binding);
  expect(()=>guard.accept({...r.wire,id:r.wire.id.toUpperCase()},now)).toThrow();
});
it("заполненная память повторов не выбрасывает действующие номера",()=>{
  const guard=new BrowserRpcReplayGuard(key,1),a=request(),b=request();guard.accept(a.wire,now);
  expect(()=>guard.accept(b.wire,now)).toThrow();expect(()=>guard.accept(a.wire,now)).toThrow();
  const later=sealBrowserRpcRequest({...binding,expiresAt:now+600000},{action:"status"},key,now+20001);
  expect(guard.accept(later.wire,now+20001).wire.id).toBe(later.wire.id);
});
it.each([{command:{action:"evaluate",code:"x"}},{command:{action:"start",url:"https://foreign.test"}},{command:{action:"input",frameId:randomUUID(),input:{kind:"key",key:"Control_L+l"}}},{command:{action:"input",frameId:randomUUID(),input:{kind:"click",x:-1,y:3}}},{command:{action:"input",frameId:randomUUID(),input:{kind:"type",text:"x".repeat(5000)}}}])("отвергает недопустимые команды $command",({command})=>{
  expect(()=>sealBrowserRpcRequest(binding,command as BrowserRpcCommand,key,now)).toThrow();
});
it("отвергает неизвестные поля оболочки и неограниченный ответ",()=>{
  const r=request();expect(()=>openBrowserRpcRequest({...r.wire,extra:"value"},key,now)).toThrow();
  expect(()=>sealBrowserRpcResponse(r,{ok:true,value:{large:"x".repeat(3*1024*1024)}},key,now)).toThrow();
});

it("старый запрос не принимается после перезапуска службы",()=>{
  const epochA=randomUUID(),epochB=randomUUID();
  const old=sealBrowserRpcRequest(binding,{action:"status"},key,now,epochA);
  const a=new BrowserRpcReplayGuard(key,10,epochA);a.accept(old.wire,now);
  const restarted=new BrowserRpcReplayGuard(key,10,epochB);
  expect(()=>restarted.accept(old.wire,now+1)).toThrow();
  const fresh=sealBrowserRpcRequest(binding,{action:"status"},key,now+1,epochB);
  expect(restarted.accept(fresh.wire,now+1).wire.id).toBe(fresh.wire.id);
});

it("перевод часов назад не возвращает уже забытый номер",()=>{
  const guard=new BrowserRpcReplayGuard(key,2),old=request();guard.accept(old.wire,now);
  const fresh=sealBrowserRpcRequest(binding,{action:"status"},key,now+20001);
  guard.accept(fresh.wire,now+20001);
  expect(()=>guard.accept(old.wire,now+10000)).toThrow();
});
