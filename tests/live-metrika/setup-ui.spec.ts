import {createHmac,randomUUID} from "node:crypto";
import {readFile,mkdir,writeFile} from "node:fs/promises";
import {expect,test} from "@playwright/test";
import {Pool} from "pg";

test("Счётчик и цели создаются из интерфейса, потеря ответа и перезагрузка не создают дубли",async({page,context})=>{
  const database=process.env.TEST_DATABASE_URL;
  if(!database||!new URL(database).pathname.endsWith("_test")||database===process.env.DATABASE_URL)throw new Error("Только отдельная тестовая база");
  const saved=JSON.parse(await readFile("work/metrika-ui-context.json","utf8"));
  const pool=new Pool({connectionString:database,max:2});const sessionId=randomUUID(),token=randomUUID();
  try{
    const business=await pool.query("SELECT 1 FROM businesses b JOIN \"user\" u ON u.id=b.owner_id WHERE b.id=$1 AND b.owner_id=$2 AND b.website='http://127.0.0.2' AND b.name='Технический сайт создания аналитики' AND u.name='Проверка пути аналитики'",[saved.businessId,saved.owner]);
    expect(business.rowCount).toBe(1);
    await pool.query('INSERT INTO "session"(id,token,"userId","expiresAt","createdAt","updatedAt") VALUES($1,$2,$3,now()+interval \'1 hour\',now(),now())',[sessionId,token,saved.owner]);
    const signature=createHmac("sha256","browser-fixture-secret-not-production-0000000").update(token).digest("base64");
    await context.addCookies([{name:"better-auth.session_token",value:encodeURIComponent(`${token}.${signature}`),url:"http://127.0.0.1:3111",httpOnly:true,sameSite:"Lax"}]);
    const before=(await pool.query("SELECT kind,state,provider_id::text FROM analytics_operations WHERE owner_id=$1 AND business_id=$2",[saved.owner,saved.businessId])).rows;
    let counterRequests=0,deliberatelyLostResponse=false;
    await page.route("**/api/analytics/setup",async route=>{
      if(route.request().method()!=="POST"){await route.continue();return;}
      const input=route.request().postDataJSON();
      if(input.operation.kind==="counter"){
        counterRequests++;
        if(!before.some(row=>row.kind==="counter"&&row.state==="verified")&&!deliberatelyLostResponse){
          const actual=await route.fetch();expect(actual.status()).toBe(200);expect(await actual.json()).toMatchObject({state:"verified",connectionConfirmed:true});
          deliberatelyLostResponse=true;await route.abort("failed");return;
        }
      }
      await route.continue();
    });
    await page.goto("/dashboard/connections");
    const analytics=page.getByRole("region",{name:"Подключение аналитики",exact:true});
    if(!before.some(row=>row.kind==="counter"&&row.state==="verified")){
      await analytics.getByRole("button",{name:"Создать счётчик для моего сайта",exact:true}).click();
      await expect(analytics.getByRole("region",{name:"Создание счётчика",exact:true}).getByRole("status")).toContainText("Нет связи с сервисом");
      expect(deliberatelyLostResponse).toBe(true);expect(counterRequests).toBe(1);
      await page.reload();
    }
    await expect(analytics.getByText("Подключён счётчик:",{exact:false})).toBeVisible();
    await expect(analytics.getByRole("button",{name:"Создать счётчик для моего сайта",exact:true})).toHaveCount(0);
    const goals=analytics.getByRole("region",{name:"Подготовка учёта обращений",exact:true});
    const prepared=goals.getByRole("button",{name:"Правила учёта подготовлены",exact:true});
    if(before.filter(row=>row.kind!=="counter"&&row.state==="verified").length<2){
      await goals.getByRole("button",{name:/^(Подготовить учёт обращений|Проверить результат настройки)$/}).click();
    }
    await expect(prepared).toBeDisabled();
    const operations=(await (await page.request.get(`/api/analytics/setup?businessId=${saved.businessId}`)).json()).operations;
    expect(operations).toHaveLength(3);expect(operations.every((row:{state:string})=>row.state==="verified")).toBe(true);
    const counter=operations.find((row:{kind:string})=>row.kind==="counter"),lead=operations.find((row:{kind:string})=>row.kind==="lead_goal");
    await goals.getByText("Как передавать успешную заявку",{exact:true}).click();
    await expect(goals.getByLabel("Код успешного обращения",{exact:true})).toHaveValue(`ym(${counter.providerId}, 'reachGoal', '${lead.eventName}');`);
    expect(await page.locator('script[src*="metrika"]').count()).toBe(0);expect(await page.evaluate(()=>"ym" in window)).toBe(false);
    const installation=analytics.getByRole("region",{name:"Установка кода аналитики",exact:true});
    await installation.getByRole("button",{name:"Получить код установки",exact:true}).click();await expect(installation.getByLabel("Код счётчика",{exact:true})).toBeVisible();
    expect(await installation.getByLabel("Код счётчика",{exact:true}).inputValue()).toContain(String(counter.providerId));
    const output="work/screenshots";await mkdir(output,{recursive:true});
    await page.setViewportSize({width:1280,height:1000});await goals.screenshot({path:`${output}/shturman-goals-desktop.png`});
    await page.setViewportSize({width:390,height:844});expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);await goals.screenshot({path:`${output}/shturman-goals-mobile.png`});
    const countBeforeReload=counterRequests;await page.reload();await expect(page.getByRole("button",{name:"Правила учёта подготовлены",exact:true})).toBeDisabled();expect(counterRequests).toBe(countBeforeReload);
    await writeFile("work/metrika-ui-result.json",JSON.stringify({counterId:counter.providerId,goalIds:operations.filter((row:{kind:string})=>row.kind!=="counter").map((row:{providerId:number})=>row.providerId),operations:3,deliberatelyLostResponse,counterRequests,restoredWithoutDuplicate:true,usesTestSession:true,productionDatabaseUnchanged:true}),{mode:0o600});
  }finally{await pool.query('DELETE FROM "session" WHERE id=$1',[sessionId]);await pool.end();}
});
