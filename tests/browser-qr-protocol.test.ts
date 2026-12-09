import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { directBrowserControlRequest } from "../src/server/connections/direct-browser-control";
import { openBrowserRpcRequest, sealBrowserRpcRequest, type BrowserRpcBinding, type BrowserRpcCommand } from "../src/server/integrations/browser-rpc-protocol";

const now=Date.now(), key=Buffer.alloc(32,3).toString("base64");
const binding: BrowserRpcBinding={owner:randomUUID(),attemptId:randomUUID(),connectionId:randomUUID(),connectionVersion:randomUUID(),clientId:"123",login:"fixture",expiresAt:now+300000};

describe("команда официального QR-входа",()=>{
  it("передаётся по подписанному протоколу с прежней принадлежностью и сроком",()=>{
    const request=sealBrowserRpcRequest(binding,{action:"qr"},key,now);
    const opened=openBrowserRpcRequest(request.wire,key,now+1);
    expect(opened.binding).toEqual(binding);expect(opened.command).toEqual({action:"qr"});
    expect(request.wire.expiresAt).toBe(now+20000);
  });
  it("принимается только с номером попытки подключения",()=>{
    expect(directBrowserControlRequest.parse({action:"qr",attemptId:binding.attemptId})).toEqual({action:"qr",attemptId:binding.attemptId});
  });
  it("не разрешает клиенту подставить адрес перехода",()=>{
    expect(()=>sealBrowserRpcRequest(binding,{action:"qr",url:"https://example.test/"} as unknown as BrowserRpcCommand,key,now)).toThrow();
  });
  it("не принимает посторонние поля управления",()=>{
    expect(()=>directBrowserControlRequest.parse({action:"qr",attemptId:binding.attemptId,frameId:randomUUID()})).toThrow();
    expect(()=>directBrowserControlRequest.parse({action:"qr",attemptId:binding.attemptId,login:"other"})).toThrow();
  });
});
