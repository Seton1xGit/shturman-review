import { createHmac,randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { Pool } from "pg";
import { test as base,expect,type Page } from "@playwright/test";
import { migrate } from "../../src/server/migrations";
import { attributionEvidenceFixture } from "../helpers/attribution-evidence-fixture";

const app="http://127.0.0.1:3223",key=Buffer.alloc(32,21).toString("base64"),confirmed="По сохранённым данным первая оплата связана с нашей рекламной кампанией.";
type Fixture=Awaited<ReturnType<typeof attributionEvidenceFixture>>&{pool:Pool};
const test=base.extend<{customer:Fixture}>({customer:async({context},run)=>{
  const url=process.env.TEST_DATABASE_URL;if(!url||!new URL(url).pathname.endsWith("_test")||url===process.env.DATABASE_URL)throw Error("Separate database required");
  const pool=new Pool({connectionString:url,max:5}),owners:string[]=[];
  try{
    await migrate(pool,process.env.AUTH_SECRET??"");const f=await attributionEvidenceFixture(pool,owners,key),token=randomUUID();
    await pool.query('UPDATE "user" SET name=\'Тестовый владелец\' WHERE id=$1',[f.owner]);await pool.query("UPDATE businesses SET name='Тестовый салон' WHERE id=$1",[f.business]);
    await pool.query('INSERT INTO "session"(id,token,"userId","expiresAt","createdAt","updatedAt") VALUES($1,$2,$3,now()+interval \'1 hour\',now(),now())',[randomUUID(),token,f.owner]);
    const value=encodeURIComponent(`${token}.${createHmac("sha256","collection-browser-fixture-not-production-0000000").update(token).digest("base64")}`);
    await context.addCookies([{name:"better-auth.session_token",value,url:app,httpOnly:true,sameSite:"Lax"}]);await run({...f,pool});
  }finally{await pool.query('DELETE FROM "user" WHERE id=ANY($1::text[])',[owners]);await pool.end();}
}});
async function open(page:Page){
  await page.goto("/dashboard/customers");const panel=page.getByRole("region",{name:"Заявки и клиенты",exact:true});await expect(panel.locator(".ledger-row")).toHaveCount(1);await panel.locator(".ledger-row").getByRole("button").click();
  const status=panel.getByRole("region",{name:"Связь оплаты с рекламой",exact:true});await expect(status.getByRole("button",{name:"Обновить результат проверки",exact:true})).toBeEnabled();return{panel,status};
}
async function complete(f:Fixture){for(let turn=0;turn<8;turn++)if(await f.evidence.step(await f.claim()))break;expect(await f.evidence.read(f.owner,f.business,f.scan.id)).toMatchObject({state:"confirmed",current:true});}

test("показывает настоящий сохранённый результат отдельно от отправки и снимает устаревший успех",async({page,customer:f})=>{
  const {panel,status}=await open(page);await expect(status).toContainText("Результат ещё не готов");await complete(f);
  await status.getByRole("button",{name:"Обновить результат проверки",exact:true}).click();await expect(status).toContainText(confirmed);
  const projection=panel.getByRole("region",{name:"Передача оплаты в Метрику",exact:true});await expect(projection).toContainText("Результат проверки рекламного источника показан отдельно");
  await expect(projection).not.toContainText("Связь с рекламой ещё не подтверждена");
  await mkdir("work/attribution-status-screenshots",{recursive:true});await status.screenshot({path:"work/attribution-status-screenshots/desktop.png"});
  await page.setViewportSize({width:390,height:844});await status.scrollIntoViewIfNeeded();expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);await status.screenshot({path:"work/attribution-status-screenshots/mobile.png"});
  await f.pool.query("UPDATE direct_connections SET status='disconnected',tokens_envelope=NULL WHERE owner_id=$1",[f.owner]);await status.getByRole("button",{name:"Обновить результат проверки",exact:true}).click();
  await expect(status).toContainText("Прежний результат больше не актуален");await expect(status).not.toContainText(confirmed);
  expect((await f.pool.query("SELECT count(*) FROM customer_projection_attempts WHERE owner_id=$1",[f.owner])).rows[0].count).toBe("1");
});
test("сетевая ошибка скрывает прежний успех, повтор читает настоящий результат",async({page,customer:f})=>{
  await complete(f);const {status}=await open(page);await expect(status).toContainText(confirmed);let fail=true;
  await page.route("**/api/analytics/customer-attribution-status?**",async route=>{if(fail){fail=false;await route.abort("failed");}else await route.continue();});
  await status.getByRole("button",{name:"Обновить результат проверки",exact:true}).click();await expect(status.getByRole("alert")).toContainText("Не удалось прочитать результат");await expect(status).not.toContainText(confirmed);
  await status.getByRole("button",{name:"Обновить результат проверки",exact:true}).click();await expect(status).toContainText(confirmed);await expect(status.getByRole("alert")).toHaveCount(0);
});
test("поздний успех настоящей оплаты не появляется у тестового человека",async({page,customer:f})=>{
  await complete(f);const{panel,status}=await open(page);await expect(status).toContainText(confirmed);
  const lead=await f.ledger.receive(f.owner,f.business,{operationId:randomUUID(),externalId:randomUUID(),occurredAt:new Date(Date.now()-180000).toISOString(),testMode:true});
  await f.ledger.change(f.owner,f.business,{action:"confirm_paid",operationId:randomUUID(),leadId:lead.id,expectedRevision:lead.revision,paidAt:new Date(Date.now()-90000).toISOString(),customer:{reference:"тест-клиент"}});
  let release!:()=>void,entered!:()=>void;const held=new Promise<void>(resolve=>{release=resolve;}),requested=new Promise<void>(resolve=>{entered=resolve;});
  await page.route("**/api/analytics/customer-attribution-status?**",async route=>{
    if(new URL(route.request().url()).searchParams.get("testMode")!=="false")return route.continue();const response=await route.fetch();entered();await held;await route.fulfill({response});
  });
  await status.getByRole("button",{name:"Обновить результат проверки",exact:true}).click();await requested;
  await panel.getByLabel("Какие заявки показать").selectOption("true");await expect(panel.locator(".ledger-row")).toHaveCount(1);await panel.locator(".ledger-row").getByRole("button").click();
  await expect(status).toContainText("Тестовые оплаты не учитываются");release();await expect(status).not.toContainText(confirmed);
});
test("поздний успех другого человека не попадает в выбранную карточку",async({page,customer:f})=>{
  await complete(f);const{panel,status}=await open(page);await expect(status).toContainText(confirmed);
  const lead=await f.ledger.receive(f.owner,f.business,{operationId:randomUUID(),externalId:randomUUID(),occurredAt:new Date(Date.now()-180000).toISOString(),testMode:false});
  await f.ledger.change(f.owner,f.business,{action:"confirm_paid",operationId:randomUUID(),leadId:lead.id,expectedRevision:lead.revision,paidAt:new Date(Date.now()-90000).toISOString(),customer:{reference:"другой-клиент"}});
  let release!:()=>void,entered!:()=>void;const held=new Promise<void>(resolve=>{release=resolve;}),requested=new Promise<void>(resolve=>{entered=resolve;});
  await page.route("**/api/analytics/customer-attribution-status?**",async route=>{
    if(new URL(route.request().url()).searchParams.get("personId")!==f.personId)return route.continue();const response=await route.fetch();entered();await held;await route.fulfill({response});
  });
  await status.getByRole("button",{name:"Обновить результат проверки",exact:true}).click();await requested;
  await panel.getByRole("button",{name:"Обновить заявки",exact:true}).click();await expect(panel.locator(".ledger-row")).toHaveCount(2);
  await panel.locator(".ledger-row").filter({hasText:lead.externalId.slice(-8).toUpperCase()}).getByRole("button").click();
  await expect(status).toContainText("Результата проверки рекламной связи пока нет");release();await expect(status).not.toContainText(confirmed);
});
