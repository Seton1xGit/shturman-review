import { describe, expect, it, vi } from "vitest";
import { MetrikaClient, MetrikaError } from "../src/server/integrations/metrika";

const token="private-test-metrika-token";
const now=()=>new Date("2026-11-17T09:00:00Z");
const input={counterId:123,goalId:456,campaignId:789,startsOn:"2026-11-01",endsOn:"2026-11-07"};
const metrics=["ym:s:visits","ym:s:goal456reaches","ym:s:goal456users","ym:s:goal456visits"];
const filter="ym:s:automaticDirectClickOrder=='789'";
function counter(id:number) { return {id,name:`Сайт ${id}`,status:"Active",permission:"own",owner_login:"owner",time_zone_name:"Europe/Moscow"}; }
function report() {
  return {query:{ids:[123],dimensions:["ym:s:date"],metrics,date1:input.startsOn,date2:input.endsOn,timezone:"+03:00",filters:filter,limit:1000,offset:1},data:[{dimensions:[{name:"2026-11-01"}],metrics:[5,2,1,1]}],totals:[5,2,1,1],total_rows:1,total_rows_rounded:false,sampled:false,sample_share:1,data_lag:60};
}
function client(body:unknown) { return new MetrikaClient({token,now,fetcher:async()=>Response.json(body)}); }

describe("Прямое чтение Метрики",()=>{
  it("передаёт разрешение только в заголовке фиксированному серверу",async()=>{
    const fetcher=vi.fn<typeof fetch>(async()=>Response.json({rows:1,counters:[counter(123)]}));
    const api=new MetrikaClient({token,fetcher,now});
    expect(await api.counters()).toEqual([counter(123)]);
    const [address,options]=fetcher.mock.calls[0]!;
    const url=new URL(String(address));
    expect(url.origin+url.pathname).toBe("https://api-metrika.yandex.net/management/v1/counters");
    expect(url.searchParams.get("offset")).toBe("1");
    expect(String(address)).not.toContain(token);
    expect(new Headers(options?.headers).get("Authorization")).toBe(`OAuth ${token}`);
    expect(options).toMatchObject({method:"GET",cache:"no-store",redirect:"error"});
    expect(options?.signal).toBeInstanceOf(AbortSignal);
    expect(JSON.stringify(api)).not.toContain(token);
  });
  it("читает все страницы и не превращает первую страницу в полный список",async()=>{
    const offsets:string[]=[];
    const api=new MetrikaClient({token,fetcher:async address=>{const offset=new URL(String(address)).searchParams.get("offset")!;offsets.push(offset);return Response.json({rows:2,counters:[counter(Number(offset))]});}});
    expect((await api.counters()).map(row=>row.id)).toEqual([1,2]); expect(offsets).toEqual(["1","2"]);
  });
  it.each(["duplicate","empty","changed"])("отклоняет неполный или повторяющийся список: %s",async mode=>{
    let calls=0;
    const api=new MetrikaClient({token,fetcher:async()=>{calls++;return Response.json({rows:mode==="changed" && calls>1 ? 3 : 2,counters: calls===1 || mode==="duplicate" ? [counter(1)] : mode==="empty" ? [] : [counter(2)]});}});
    await expect(api.counters()).rejects.toBeInstanceOf(MetrikaError); expect(calls).toBe(2);
  });
  it("сохраняет разные права доступа и не возвращает чужие лишние поля",async()=>{
    const item={...counter(123),permission:"view",measurement_tokens:[{token:"provider-secret"}]};
    expect(await client({rows:1,counters:[item]}).counters()).toEqual([{...counter(123),permission:"view"}]);
  });
  it("читает цели выбранного счётчика и сохраняет условие точного совпадения",async()=>{
    const goal={id:456,name:"Обращение",type:"action",status:"Active",conditions:[{type:"exact",url:"shturman_lead"}]};
    const fetcher=vi.fn<typeof fetch>(async()=>Response.json({goals:[goal]}));
    expect(await new MetrikaClient({token,fetcher}).goals(123)).toEqual([goal]);
    expect(String(fetcher.mock.calls[0]?.[0])).toBe("https://api-metrika.yandex.net/management/v1/counter/123/goals?useDeleted=false");
  });
  it.each([401,403,429,500])("распознаёт сетевой отказ %s и не раскрывает ответ площадки",async status=>{
    const fetcher=vi.fn<typeof fetch>(async()=>new Response(token,{status,headers:{"Retry-After":"7"}}));
    const error=await new MetrikaClient({token,fetcher}).counters().catch(error=>error);
    expect(error).toBeInstanceOf(MetrikaError); expect(error.message).not.toContain(token); expect(fetcher).toHaveBeenCalledTimes(1);
    if(status===429) expect(error).toMatchObject({code:"quota",retryAfterSeconds:7});
  });
  it("не раскрывает сетевую ошибку с закрытыми данными",async()=>{
    const fetcher=vi.fn<typeof fetch>(async()=>{throw new Error(token);});
    await expect(new MetrikaClient({token,fetcher}).counters()).rejects.toMatchObject({code:"unavailable"});
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it.each([{}, {rows:1,counters:[]}, {rows:1,counters:[{...counter(1),id:0}]}])("не принимает повреждённый список за пустой",async body=>{
    await expect(client(body).counters()).rejects.toBeInstanceOf(MetrikaError);
  });
  it("ограничивает размер ответа до разбора JSON",async()=>{
    const fetcher=async()=>new Response("x".repeat(2*1024*1024+1));
    await expect(new MetrikaClient({token,fetcher}).counters()).rejects.toMatchObject({code:"invalid_response"});
  });
  it("строит сопоставимый отчёт с точными идентификаторами и московскими датами",async()=>{
    const fetcher=vi.fn<typeof fetch>(async()=>Response.json(report()));
    const result=await new MetrikaClient({token,now,fetcher}).report(input);
    const url=new URL(String(fetcher.mock.calls[0]?.[0]));
    expect(url.origin+url.pathname).toBe("https://api-metrika.yandex.net/stat/v1/data");
    expect(Object.fromEntries(url.searchParams)).toMatchObject({ids:"123",metrics:metrics.join(","),dimensions:"ym:s:date",filters:filter,timezone:"+03:00",accuracy:"full",date1:input.startsOn,date2:input.endsOn,offset:"1"});
    expect(result).toMatchObject({totals:{visits:5,goalReaches:2,goalUsers:1,goalVisits:1},quality:{usableForOptimization:true,reasons:[]},fetchedAt:now().toISOString()});
    expect(result.rows[0]).toMatchObject({date:"2026-11-01",goalReaches:2,goalUsers:1});
  });
  it.each([
    [{sampled:true},"sampled"], [{total_rows:2},"incomplete"], [{total_rows_rounded:true},"rounded"], [{data_lag:3601},"stale"], [{sample_share:0.5},"sampled"],
  ])("не разрешает автоматические решения по недостаточно точному отчёту",async(change,reason)=>{
    const result=await client({...report(),...change}).report(input);
    expect(result.quality.usableForOptimization).toBe(false); expect(result.quality.reasons).toContain(reason); expect(result.usableUntil).toBeNull();
  });
  it("сохраняет уникальный итог периода и не складывает посетителей по дням",async()=>{
    const body=report(); body.data.push({dimensions:[{name:"2026-11-02"}],metrics:[4,1,1,1]}); body.total_rows=2; body.totals=[9,3,1,2];
    expect((await client(body).report(input)).totals.goalUsers).toBe(1);
  });
  it("различает точный нулевой отчёт и отсутствие результата",async()=>{
    const body={...report(),data:[],totals:[0,0,0,0],total_rows:0,sample_share:0};
    expect((await client(body).report(input)).totals.goalReaches).toBe(0);
    await expect(client({}).report(input)).rejects.toBeInstanceOf(MetrikaError);
  });
  it.each(["dates","counter","goal","timezone","filter","duplicate-day","bad-value"])("отклоняет ответ на другой запрос или плохие строки: %s",async change=>{
    const body=report();
    if(change==="dates")body.query.date1="2026-10-01";
    if(change==="counter")body.query.ids=[124];
    if(change==="goal")body.query.metrics=["ym:s:visits"];
    if(change==="timezone")body.query.timezone="+05:00";
    if(change==="filter")body.query.filters="";
    if(change==="duplicate-day"){body.data.push(body.data[0]!);body.total_rows=2;}
    if(change==="bad-value")body.data[0]!.metrics=[-1,2,1,1];
    await expect(client(body).report(input)).rejects.toBeInstanceOf(MetrikaError);
  });
  it.each([{counterId:0},{goalId:0},{campaignId:1.2},{startsOn:"2026-02-30"},{endsOn:"2026-10-01"},{endsOn:"2030-01-01"}])("отказывает неверному запросу до сети",async change=>{
    const fetcher=vi.fn<typeof fetch>();
    await expect(new MetrikaClient({token,now,fetcher}).report({...input,...change})).rejects.toThrow();
    expect(fetcher).not.toHaveBeenCalled();
  });
  it("передаёт автоматическую модель явно, помимо фильтра кампании",async()=>{
    const fetcher=vi.fn<typeof fetch>(async()=>Response.json(report()));
    await new MetrikaClient({token,now,fetcher}).report(input);
    expect(new URL(String(fetcher.mock.calls[0]?.[0])).searchParams.get("attribution")).toBe("automatic");
  });
  it("отклоняет нечитаемый ответ, не превращая его в нулевую статистику",async()=>{
    await expect(new MetrikaClient({token,fetcher:async()=>new Response("bad json")}).counters()).rejects.toMatchObject({code:"invalid_response"});
  });
  it("сохраняет точный пустой список счётчиков",async()=>{
    expect(await client({rows:0,counters:[]}).counters()).toEqual([]);
  });
  it("читает другие типы целей без ошибочного требования полей JavaScript-события",async()=>{
    expect(await client({goals:[{id:1,name:"Звонок",type:"phone",conditions:[{type:"all_phones"}]}]}).goals(123)).toEqual([{id:1,name:"Звонок",type:"phone"}]);
    await expect(client({goals:[{id:1,name:"Действие",type:"action",conditions:[]} ,{id:1,name:"Дубль",type:"action",conditions:[]}]}).goals(123)).rejects.toMatchObject({code:"invalid_response"});
  });
  it("не принимает строку вне запрошенного периода",async()=>{
    const body=report(); body.data[0]!.dimensions[0]!.name="2026-10-01";
    await expect(client(body).report(input)).rejects.toMatchObject({code:"invalid_response"});
  });
  it("отмечает получение после ответа, чтобы не преувеличить свежесть данных",async()=>{
    let calls=0; const clock=()=>new Date(calls++===0 ? "2026-11-17T09:00:00Z" : "2026-11-17T09:00:03Z");
    const result=await new MetrikaClient({token,now:clock,fetcher:async()=>Response.json(report())}).report(input);
    expect(result.fetchedAt).toBe("2026-11-17T09:00:03.000Z");
  });
});
