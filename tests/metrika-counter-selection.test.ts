import { describe, expect, it } from "vitest";
import { errorResponse } from "../src/server/http";
import { MetrikaClient, MetrikaError } from "../src/server/integrations/metrika";
import { eligibleCounters } from "../src/server/connections/metrika";

describe("Действующий ответ Метрики с site2",()=>{
  it("показывает безопасную причину отказа доступа вместо общей ошибки сохранения",async()=>{
    const response=errorResponse(new MetrikaError("unauthorized"));
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({message:"Подключите Метрику заново"});
  });
  it("сохраняет site2 из прямого ответа и не выбирает старое поле вместо него",async()=>{
    const current={id:42,name:"Салон",status:"Active",permission:"edit",time_zone_name:"Europe/Moscow",site:"wrong.example.test",site2:{site:"salon.example.test"}};
    const client=new MetrikaClient({token:"fixture-token",fetcher:async()=>Response.json({rows:1,counters:[current]})});
    const parsed=await client.counters();
    expect(eligibleCounters(parsed,"https://salon.example.test")[0]?.id).toBe(42);
    expect(eligibleCounters(parsed,"https://wrong.example.test")).toEqual([]);
  });
  it("выбирает основной домен из site2.site",()=>{
    const current={id:41,name:"Салон",status:"Active" as const,permission:"own" as const,time_zone_name:"Europe/Moscow",site2:{site:"salon.example.test"}};
    expect(eligibleCounters([current],"https://salon.example.test")).toEqual([{id:41,name:"Салон",site:"salon.example.test",timeZone:"Europe/Moscow",permission:"own"}]);
  });
});
