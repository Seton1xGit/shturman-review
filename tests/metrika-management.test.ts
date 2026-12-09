import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { actionGoalRequest, counterCreationRequest, MetrikaManagement, MetrikaMutationRejected, UnknownMetrikaMutationError } from "../src/server/integrations/metrika-management";

const input={name:"Салон",website:"https://salon.example.test/book?contact=private#form",operationId:randomUUID()};
const expected=counterCreationRequest(input).counter;
const token="fixture-private-management-token";
const counter={...expected,id:81,status:"Active",permission:"own"};
const goalInput={counterId:81,name:"Обращение",eventName:"shturman_fixture_lead"};
const goal={...actionGoalRequest(goalInput).goal,id:91};

describe("Подготовка ограниченных операций Метрики",()=>{
  it("передаёт только основной домен и устойчивый маркер, не адрес посетителя",()=>{
    expect(expected).toEqual({name:`Салон — Штурман ${input.operationId}`,site2:{site:"salon.example.test"},time_zone_name:"Europe/Moscow",autogoals_enabled:false,code_options:{visor:0,clickmap:0}});
    expect(JSON.stringify(expected)).not.toContain("private");
    expect(counterCreationRequest({...input,website:"https://ПРИМЕР.РФ/path"}).counter.site2.site).toBe("xn--e1afmkfd.xn--p1ai");
    expect(counterCreationRequest({...input,website:"http://salon.example.test."}).counter.site2.site).toBe("salon.example.test");
  });
  it.each(["ftp://salon.example.test","https://user:secret@salon.example.test","https://salon.example.test:8443","not-a-url","https://[::1]"])("отвергает неподходящий сайт %s до сети",async website=>{
    const fetcher=vi.fn<typeof fetch>();
    await expect(new MetrikaManagement({token,fetcher}).createCounter({...input,website})).rejects.toThrow();
    expect(fetcher).not.toHaveBeenCalled();
  });
  it.each([{name:" "},{operationId:"invalid"},{extra:"not-allowed"}])("не принимает неверные параметры счётчика %j",async change=>{
    const fetcher=vi.fn<typeof fetch>();
    await expect(new MetrikaManagement({token,fetcher}).createCounter({...input,...change})).rejects.toThrow();
    expect(fetcher).not.toHaveBeenCalled();
  });
  it("цель использует точное событие вместо нажатия любой кнопки",()=>{
    expect(actionGoalRequest(goalInput)).toEqual({goal:{name:"Обращение",type:"action",conditions:[{type:"exact",url:"shturman_fixture_lead"}]}});
  });
  it.each([{counterId:0},{counterId:1.5},{eventName:"any-form-submit"},{name:"x".repeat(256)},{eventName:"shturman_"}])("не отправляет неподходящую цель %j",async change=>{
    const fetcher=vi.fn<typeof fetch>();
    await expect(new MetrikaManagement({token,fetcher}).createActionGoal({...goalInput,...change})).rejects.toThrow();
    expect(fetcher).not.toHaveBeenCalled();
  });
  it.each(["","bad token","bad\u0000token","x".repeat(4097)])("не принимает неверное разрешение",value=>{
    expect(()=>new MetrikaManagement({token:value})).toThrow("Нет действующего разрешения Метрики");
  });
});
describe("Создание через прямой API Метрики",()=>{
  it("отправляет один POST фиксированному серверу и не выдаёт ответ за проверенную установку",async()=>{
    const fetcher=vi.fn<typeof fetch>(async()=>Response.json({counter:{...counter,measurement_tokens:[token]}}));
    const result=await new MetrikaManagement({token,fetcher}).createCounter(input);
    expect(result).toEqual({id:81,name:expected.name,site:"salon.example.test",timeZone:"Europe/Moscow",configurationVerified:false});
    expect(JSON.stringify(result)).not.toContain(token);
    expect(fetcher).toHaveBeenCalledTimes(1);
    const [url,options]=fetcher.mock.calls[0]!;
    expect(String(url)).toBe("https://api-metrika.yandex.net/management/v1/counters");
    expect(options).toMatchObject({method:"POST",redirect:"error",cache:"no-store",headers:{Authorization:`OAuth ${token}`,"Content-Type":"application/json"}});
    expect(options?.signal).toBeInstanceOf(AbortSignal);
    expect(JSON.parse(String(options?.body))).toEqual({counter:expected});
  });
  it("принимает числовые флаги 0 из совместимого ответа",async()=>{
    const fetcher=vi.fn<typeof fetch>(async()=>Response.json({counter:{...counter,autogoals_enabled:0,code_options:{visor:0,clickmap:0}}}));
    expect((await new MetrikaManagement({token,fetcher}).createCounter(input)).id).toBe(81);
  });
  it("проверяет тип и точное событие созданной цели",async()=>{
    const fetcher=vi.fn<typeof fetch>(async()=>Response.json({goal}));
    const result=await new MetrikaManagement({token,fetcher}).createActionGoal(goalInput);
    expect(result).toEqual({id:91,name:goalInput.name,eventName:goalInput.eventName,configurationVerified:false});
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(String(fetcher.mock.calls[0]![0])).toBe("https://api-metrika.yandex.net/management/v1/counter/81/goals");
    expect(JSON.parse(String(fetcher.mock.calls[0]![1]?.body))).toEqual(actionGoalRequest(goalInput));
  });
  it.each([[400,"invalid_request"],[401,"unauthorized"],[403,"forbidden"],[404,"not_found"],[429,"quota"]])("безопасно отделяет отказ %s",async(status,code)=>{
    const fetcher=vi.fn<typeof fetch>(async()=>new Response(JSON.stringify({message:token}),{status:Number(status),headers:{"Retry-After":"9999"}}));
    try{await new MetrikaManagement({token,fetcher}).createCounter(input);throw new Error("Expected rejection");}
    catch(error){expect(error).toBeInstanceOf(MetrikaMutationRejected);expect(error).toMatchObject({outcome:"rejected",code,status});expect(String(error)).not.toContain(token);if(status===429)expect(error).toMatchObject({retryAfterSeconds:3600});}
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it.each(["invalid","0","-1"])("квота с неверной задержкой %s не вызывает автоматический повтор",async delay=>{
    const fetcher=vi.fn<typeof fetch>(async()=>new Response(null,{status:429,headers:{"Retry-After":delay}}));
    await expect(new MetrikaManagement({token,fetcher}).createCounter(input)).rejects.toMatchObject({outcome:"rejected",retryAfterSeconds:60});
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
});
describe("Неизвестный исход изменения нельзя повторять вслепую",()=>{
  it.each([302,409,500,503,504,201,204])("не считает неподтверждённый статус %s успехом или безопасным отказом",async status=>{
    const fetcher=vi.fn<typeof fetch>(async()=>new Response(null,{status}));
    await expect(new MetrikaManagement({token,fetcher}).createCounter(input)).rejects.toBeInstanceOf(UnknownMetrikaMutationError);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it("потеря соединения не раскрывает причину или ключ и не повторяет запрос",async()=>{
    const fetcher=vi.fn<typeof fetch>(async()=>{throw new Error(token);});
    try{await new MetrikaManagement({token,fetcher}).createActionGoal(goalInput);throw new Error("Expected unknown outcome");}
    catch(error){expect(error).toBeInstanceOf(UnknownMetrikaMutationError);expect(error).toMatchObject({outcome:"unknown"});expect(String(error)).not.toContain(token);}
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it.each(["broken",JSON.stringify({}),JSON.stringify({counter:{...counter,id:0}})])("не принимает повреждённый успешный ответ",async body=>{
    const fetcher=vi.fn<typeof fetch>(async()=>new Response(body));
    await expect(new MetrikaManagement({token,fetcher}).createCounter(input)).rejects.toMatchObject({outcome:"unknown"});
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it("ограничивает объём успешного ответа",async()=>{
    const fetcher=vi.fn<typeof fetch>(async()=>new Response("x".repeat(2*1024*1024+1)));
    await expect(new MetrikaManagement({token,fetcher}).createCounter(input)).rejects.toMatchObject({outcome:"unknown"});
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it.each([{site2:{site:"other.example.test"}},{name:"Другой"},{permission:"edit"},{autogoals_enabled:true},{time_zone_name:"Asia/Yekaterinburg"},{code_options:{visor:true,clickmap:false}},{code_options:{visor:false,clickmap:true}}])("проверяет соответствие результата счётчика %j",async change=>{
    const fetcher=vi.fn<typeof fetch>(async()=>Response.json({counter:{...counter,...change}}));
    await expect(new MetrikaManagement({token,fetcher}).createCounter(input)).rejects.toMatchObject({outcome:"unknown"});
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it.each([{type:"url"},{name:"Другая цель"},{conditions:[{type:"exact",url:"shturman_other"}]},{conditions:[{type:"contain",url:goalInput.eventName}]},{status:"Deleted"}])("проверяет соответствие созданной цели %j",async change=>{
    const fetcher=vi.fn<typeof fetch>(async()=>Response.json({goal:{...goal,...change}}));
    await expect(new MetrikaManagement({token,fetcher}).createActionGoal(goalInput)).rejects.toMatchObject({outcome:"unknown"});
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
});
