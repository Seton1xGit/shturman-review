import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { MetrikaManagement } from "../src/server/integrations/metrika-management";

it("отправляет числовые флаги кода: настоящий API отвергает boolean в visor",async()=>{
  const fetcher=vi.fn<typeof fetch>(async(_url,options)=>{
    const {counter}=JSON.parse(String(options?.body));
    if(counter.code_options.visor!==0||counter.code_options.clickmap!==0)return Response.json({errors:[{error_type:"invalid_json",message:"path: counter.code_options.visor"}]},{status:400});
    return Response.json({counter:{...counter,id:81,status:"Active",permission:"own"}});
  });
  const result=await new MetrikaManagement({token:"fixture-token",fetcher}).createCounter({name:"Проверка",website:"https://salon.example.test",operationId:randomUUID()});
  expect(result.id).toBe(81);
  expect(fetcher).toHaveBeenCalledTimes(1);
});
