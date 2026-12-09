import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { counterCreationRequest, actionGoalRequest, MetrikaManagement } from "../src/server/integrations/metrika-management";

const input={name:"Технический сайт",website:"https://salon.example.test",operationId:randomUUID()};
const counter={...counterCreationRequest(input).counter,id:81,status:"Active",permission:"own",code:"<script>installation</script>"};
const goalInput={counterId:81,name:"Обращение",eventName:"shturman_fixture_lead"};
const goal={...actionGoalRequest(goalInput).goal,id:91};

describe("Независимое чтение после изменения Метрики",()=>{
  it("подтверждает параметры отдельным GET, не повторяя создание",async()=>{
    const fetcher=vi.fn<typeof fetch>(async()=>Response.json({counter}));
    const result=await new MetrikaManagement({token:"fixture-token",fetcher}).verifyCounter(81,input);
    expect(result).toMatchObject({id:81,configurationVerified:true,code:counter.code});
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(String(fetcher.mock.calls[0]![0])).toBe("https://api-metrika.yandex.net/management/v1/counter/81");
    expect(fetcher.mock.calls[0]![1]?.method).toBe("GET");
  });
  it.each([{autogoals_enabled:undefined},{code_options:undefined},{autogoals_enabled:true},{code_options:{visor:true,clickmap:false}},{code_options:{visor:false,clickmap:true}},{name:"Другое имя"},{site2:{site:"other.example.test"}},{permission:"edit"},{time_zone_name:"Asia/Yekaterinburg"}])("не подтверждает отсутствующие или изменённые параметры %j",async change=>{
    const fetcher=vi.fn<typeof fetch>(async()=>Response.json({counter:{...counter,...change}}));
    await expect(new MetrikaManagement({token:"fixture-token",fetcher}).verifyCounter(81,input)).rejects.toMatchObject({status:409});
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it("подтверждает точное событие отдельным чтением списка целей",async()=>{
    const fetcher=vi.fn<typeof fetch>(async()=>Response.json({goals:[goal]}));
    expect(await new MetrikaManagement({token:"fixture-token",fetcher}).verifyActionGoal(91,goalInput)).toEqual({id:91,eventName:goalInput.eventName,configurationVerified:true});
    const [url,options]=fetcher.mock.calls[0]!;
    expect(new URL(String(url)).pathname).toBe("/management/v1/counter/81/goals");
    expect(options?.method).toBe("GET");
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it.each([{id:92},{name:"Другая цель"},{type:"url"},{conditions:[{type:"contain",url:goalInput.eventName}]},{conditions:[{type:"exact",url:"shturman_other"}]},{conditions:[...goal.conditions,...goal.conditions]},{status:"Deleted"}])("не подтверждает другую или удалённую цель %j",async change=>{
    const fetcher=vi.fn<typeof fetch>(async()=>Response.json({goals:[{...goal,...change}]}));
    await expect(new MetrikaManagement({token:"fixture-token",fetcher}).verifyActionGoal(91,goalInput)).rejects.toMatchObject({status:409});
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it("не создаёт пропавшую цель при проверке",async()=>{
    const fetcher=vi.fn<typeof fetch>(async()=>Response.json({goals:[]}));
    await expect(new MetrikaManagement({token:"fixture-token",fetcher}).verifyActionGoal(91,goalInput)).rejects.toMatchObject({status:409});
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(fetcher.mock.calls[0]![1]?.method).toBe("GET");
  });
});
