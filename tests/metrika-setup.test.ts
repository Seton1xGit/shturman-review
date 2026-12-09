import { describe, expect, it, vi } from "vitest";
import { MetrikaClient } from "../src/server/integrations/metrika";

const counter={id:41,name:"Салон",status:"Active",permission:"own",site2:{site:"salon.example.test"},time_zone_name:"Europe/Moscow",code:'<!-- Yandex.Metrika -->\n<script>ym(41,"init",{});</script>'};
const token="fixture-access-not-real";
describe("Прямое чтение кода счётчика",()=>{
  it("передаёт разрешение только фиксированному серверу и сохраняет код текстом",async()=>{
    const fetcher=vi.fn<typeof fetch>(async()=>Response.json({counter:{...counter,measurement_tokens:[{token:"private-extra-field"}]}}));
    const result=await new MetrikaClient({token,fetcher}).counter(41);
    expect(fetcher).toHaveBeenCalledTimes(1);
    const [url,options]=fetcher.mock.calls[0]!;
    expect(String(url)).toBe("https://api-metrika.yandex.net/management/v1/counter/41");
    expect(options).toMatchObject({method:"GET",headers:{Authorization:`OAuth ${token}`},redirect:"error",cache:"no-store"});
    expect(result.code).toBe(counter.code);
    expect(JSON.stringify(result)).not.toContain("private-extra-field");
  });
  it.each([0,-1,1.5,Number.MAX_SAFE_INTEGER+1,NaN])("не отправляет неверный номер %s",async value=>{
    const fetcher=vi.fn<typeof fetch>();
    await expect(new MetrikaClient({token,fetcher}).counter(value)).rejects.toThrow();
    expect(fetcher).not.toHaveBeenCalled();
  });
  it.each([undefined,null,42,"", " ","x".repeat(65537)])("отвергает отсутствующий, неверный или слишком длинный код: %s",async code=>{
    await expect(new MetrikaClient({token,fetcher:async()=>Response.json({counter:{...counter,code}})}).counter(41)).rejects.toMatchObject({code:"invalid_response"});
  });
  it("не принимает сведения другого счётчика",async()=>{
    await expect(new MetrikaClient({token,fetcher:async()=>Response.json({counter:{...counter,id:42}})}).counter(41)).rejects.toMatchObject({code:"invalid_response"});
  });
  it.each([{status:"Deleted"},{permission:"view"},{permission:"analyst"}])("не отдаёт код после удаления или потери полного доступа: %j",async change=>{
    await expect(new MetrikaClient({token,fetcher:async()=>Response.json({counter:{...counter,...change}})}).counter(41)).rejects.toMatchObject({code:"forbidden"});
  });
  it.each([[401,"unauthorized"],[403,"forbidden"],[404,"unavailable"],[429,"quota"]])("показывает безопасную причину ответа %s",async(status,code)=>{
    const provider=JSON.stringify({message:token});
    await expect(new MetrikaClient({token,fetcher:async()=>new Response(provider,{status:Number(status)})}).counter(41)).rejects.toMatchObject({code});
  });
});
