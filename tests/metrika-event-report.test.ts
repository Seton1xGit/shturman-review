import {describe,expect,it,vi} from "vitest";
import {MetrikaClient} from "../src/server/integrations/metrika";

const now=new Date("2026-11-17T13:00:00Z");
const input={counterId:123,goalId:456,entryUrl:"https://salon.example/?shturman_check=once",startsOn:"2026-11-17",endsOn:"2026-11-17"};
const metrics=["ym:s:visits","ym:s:goal456reaches","ym:s:goal456users","ym:s:goal456visits"];
const filter="ym:s:startURL=='https://salon.example/?shturman_check=once'";
function report(){return {query:{ids:[123],dimensions:[],metrics:[...metrics],date1:input.startsOn,date2:input.endsOn,timezone:"+03:00",filters:filter,limit:100,offset:1},data:[{dimensions:[],metrics:[1,1,1,1]}],totals:[1,1,1,1],total_rows:1,total_rows_rounded:false,sampled:false,sample_share:1,data_lag:60};}
function client(body:unknown=report()) {const fetcher=vi.fn<typeof fetch>().mockResolvedValue(Response.json(body));return {fetcher,api:new MetrikaClient({token:"test-event-report-token",fetcher,now:()=>now})};}

describe("Чтение отдельного события без рекламной кампании",()=>{
 it("ограничивает отчёт проверочным адресом и не добавляет фильтр рекламы",async()=>{
  const {api,fetcher}=client();const result=await api.eventReport(input);
  const [address,options]=fetcher.mock.calls[0]!,url=new URL(String(address));
  expect(url.origin).toBe("https://api-metrika.yandex.net");expect(url.pathname).toBe("/stat/v1/data");
  expect(url.searchParams.get("filters")).toBe(filter);expect(url.searchParams.get("filters")).not.toContain("Direct");
  expect(url.searchParams.get("metrics")).toBe(metrics.join(","));expect(url.searchParams.get("accuracy")).toBe("full");expect(url.searchParams.get("timezone")).toBe("+03:00");
  expect(url.search).not.toContain("test-event-report-token");expect(options?.headers).toMatchObject({Authorization:"OAuth test-event-report-token"});expect(options).toMatchObject({method:"GET",redirect:"error",cache:"no-store"});
  expect(result).toMatchObject({request:input,totals:{visits:1,goalReaches:1,goalUsers:1,goalVisits:1},eventObserved:true,quality:{reliable:true,reasons:[]},dataLagSeconds:60,fetchedAt:now.toISOString()});
 });
 it("отличает точное отсутствие события от ошибки",async()=>{const body=report();body.data=[];body.totals=[0,0,0,0];body.total_rows=0;body.sample_share=0;const {api}=client(body);expect(await api.eventReport(input)).toMatchObject({eventObserved:false,quality:{reliable:true,reasons:[]},totals:{goalReaches:0}});});
 it.each([
  ["чужой счётчик",(b:ReturnType<typeof report>)=>{b.query.ids=[124];}],
  ["дополнительный счётчик",(b:ReturnType<typeof report>)=>{b.query.ids.push(124);}],
  ["чужая цель",(b:ReturnType<typeof report>)=>{b.query.metrics[1]="ym:s:goal457reaches";}],
  ["другой адрес",(b:ReturnType<typeof report>)=>{b.query.filters="ym:s:startURL=='https://other.example/'";}],
  ["другая дата",(b:ReturnType<typeof report>)=>{b.query.date1="2026-11-16";}],
  ["другой пояс",(b:ReturnType<typeof report>)=>{b.query.timezone="+00:00";}],
  ["неожиданная группировка",(b:ReturnType<typeof report>)=>{Object.assign(b.query,{dimensions:["ym:s:date"]});}],
  ["не первая страница",(b:ReturnType<typeof report>)=>{b.query.offset=2;}],
  ["иной размер страницы",(b:ReturnType<typeof report>)=>{b.query.limit=50;}],
  ["отрицательное значение",(b:ReturnType<typeof report>)=>{b.totals[1]=-1;}],
  ["неполный набор показателей",(b:ReturnType<typeof report>)=>{b.totals.pop();}],
  ["положительный итог без строк",(b:ReturnType<typeof report>)=>{b.data=[];b.total_rows=0;}],
  ["итог не совпадает со строкой",(b:ReturnType<typeof report>)=>{b.data[0]!.metrics[1]=0;}],
 ])("отклоняет ответ: %s",async(_name,change)=>{const body=report();change(body);await expect(client(body).api.eventReport(input)).rejects.toMatchObject({code:"invalid_response"});});
 it.each([
  ["sampled",{sampled:true}], ["sampled",{sample_share:0.5}], ["rounded",{total_rows_rounded:true}], ["incomplete",{total_rows:2}], ["stale",{data_lag:3600}],
 ])("не подтверждает событие при плохом качестве: %s",async(reason,change)=>{const result=await client({...report(),...change}).api.eventReport(input);expect(result.eventObserved).toBe(false);expect(result.quality.reliable).toBe(false);expect(result.quality.reasons).toContain(reason);});
 it("учитывает время выполнения запроса в свежести",async()=>{let calls=0;const api=new MetrikaClient({token:"test-event-report-token",fetcher:async()=>Response.json({...report(),data_lag:3599}),now:()=>new Date(now.getTime()+(calls++?2000:0))});expect(await api.eventReport(input)).toMatchObject({eventObserved:false,quality:{reliable:false,reasons:["stale"]}});});
 it("экранирует кавычку адреса, не расширяя фильтр",async()=>{const entryUrl="https://salon.example/it's";const body=report();body.query.filters="ym:s:startURL=='https://salon.example/it\\'s'";const {api,fetcher}=client(body);await api.eventReport({...input,entryUrl});expect(new URL(String(fetcher.mock.calls[0]![0])).searchParams.get("filters")).toBe(body.query.filters);});
 it.each([{counterId:0},{goalId:0},{entryUrl:"javascript:alert(1)"},{entryUrl:"https://user:password@salon.example/"},{entryUrl:"https://salon.example/#fragment"},{entryUrl:"broken"},{startsOn:"2026-11-18"},{startsOn:"2026-01-01"},{endsOn:"2026-11-18"}])("отклоняет неверные исходные данные до сети: %j",async(change)=>{const {api,fetcher}=client();await expect(api.eventReport({...input,...change})).rejects.toBeDefined();expect(fetcher).not.toHaveBeenCalled();});
 it("сохраняет закрытую сетевую ошибку закрытой",async()=>{const api=new MetrikaClient({token:"test-event-report-token",fetcher:async()=>{throw Error("private provider detail");}});await expect(api.eventReport(input)).rejects.toMatchObject({code:"unavailable"});await expect(api.eventReport(input)).rejects.not.toThrow("private provider detail");});
});
