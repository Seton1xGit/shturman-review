import { createHmac, randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { test as base, expect, type Page } from "@playwright/test";
import { Pool } from "pg";
import { migrate } from "../../src/server/migrations";
import { createBusiness } from "../../src/server/businesses/store";

const app="http://127.0.0.1:3222", secret="collection-browser-fixture-not-production-0000000";
const heading="Желаемая стоимость нового клиента";
const test=base.extend<{ business:{id:string;pool:Pool} }>({business:async({context},run)=>{
  const url=process.env.TEST_DATABASE_URL;
  if(!url||!new URL(url).pathname.endsWith("_test")||url===process.env.DATABASE_URL)throw Error("Separate database required");
  const pool=new Pool({connectionString:url,max:4}),owner=randomUUID(),id=randomUUID(),token=randomUUID();
  try{
    await migrate(pool,process.env.AUTH_SECRET??"");
    await pool.query('INSERT INTO "user"(id,name,email,"emailVerified","createdAt","updatedAt") VALUES($1,\'Тестовый владелец\',$2,false,now(),now())',[owner,`${owner}@example.test`]);
    await createBusiness(pool,owner,{id,name:"Тестовый салон",services:"Маникюр",city:"Екатеринбург",website:"https://example.test",offer:"Удобная запись"});
    await pool.query('INSERT INTO "session"(id,token,"userId","expiresAt","createdAt","updatedAt") VALUES($1,$2,$3,now()+interval \'1 hour\',now(),now())',[randomUUID(),token,owner]);
    const value=encodeURIComponent(`${token}.${createHmac("sha256",secret).update(token).digest("base64")}`);
    await context.addCookies([{name:"better-auth.session_token",value,url:app,httpOnly:true,sameSite:"Lax"}]);
    await run({id,pool});
  }finally{await pool.query('DELETE FROM "user" WHERE id=$1',[owner]);await pool.end();}
}});
function form(page:Page){return page.getByRole("region",{name:heading,exact:true});}
async function open(page:Page){await page.goto("/dashboard/advertising");await expect(form(page)).toBeVisible();}
async function save(page:Page,value:string){await form(page).getByRole("textbox").fill(value);await form(page).getByRole("button",{name:"Сохранить ориентир",exact:true}).click();await expect(form(page).getByRole("status")).toHaveText("Ориентир сохранён.");}

test("сохраняет точную сумму, меняет и снимает после перезагрузки",async({page,business})=>{
  await open(page);await expect(form(page).getByRole("textbox")).toHaveValue("");
  await save(page,"1500,50");await page.reload();await expect(form(page).getByRole("textbox")).toHaveValue("1500.50");
  await save(page,"2000");await form(page).getByRole("button",{name:"Убрать ориентир",exact:true}).click();
  await expect(form(page).getByRole("status")).toHaveText("Ориентир убран.");await page.reload();await expect(form(page).getByRole("textbox")).toHaveValue("");
  expect((await business.pool.query("SELECT maximum_acquisition_kopecks::text AS amount FROM business_acquisition_setting_versions WHERE business_id=$1 ORDER BY revision",[business.id])).rows).toEqual([{amount:"150050"},{amount:"200000"},{amount:null}]);
});
test("две вкладки сохраняют несохранённый ввод при конфликте",async({page,context,business})=>{
  await open(page);const second=await context.newPage();await open(second);await save(page,"1500");
  await form(second).getByRole("textbox").fill("2500");await form(second).getByRole("button",{name:"Сохранить ориентир",exact:true}).click();
  await expect(form(second).getByRole("alert")).toBeVisible();await expect(form(second).getByRole("textbox")).toHaveValue("2500");
  await form(second).getByRole("button",{name:"Загрузить сохранённое значение",exact:true}).click();await expect(form(second).getByRole("textbox")).toHaveValue("1500.00");
  expect((await business.pool.query("SELECT count(*) FROM business_acquisition_setting_versions WHERE business_id=$1",[business.id])).rows[0].count).toBe("1");await second.close();
});
test("потерянный ответ повторяет ту же команду без второй записи",async({page,business})=>{
  await open(page);const bodies:string[]=[];let first=true;
  await page.route(`**/api/businesses/${business.id}/acquisition-settings`,async route=>{
    if(route.request().method()!=="POST")return route.continue();
    bodies.push(route.request().postData()??"");
    if(first){first=false;const response=await route.fetch();expect(response.status()).toBe(200);await route.abort("failed");}else await route.continue();
  });
  await form(page).getByRole("textbox").fill("1500");await form(page).getByRole("button",{name:"Сохранить ориентир",exact:true}).click();
  await expect(form(page).getByRole("alert")).toHaveText("Не удалось сохранить ориентир. Попробуйте ещё раз.");
  await form(page).getByRole("button",{name:"Сохранить ориентир",exact:true}).click();await expect(form(page).getByRole("status")).toHaveText("Ориентир сохранён.");
  expect(bodies).toHaveLength(2);expect(bodies[1]).toBe(bodies[0]);
  expect((await business.pool.query("SELECT count(*) FROM business_acquisition_setting_versions WHERE business_id=$1",[business.id])).rows[0].count).toBe("1");
});
test("доступен с клавиатуры, сообщает неверную сумму и помещается на телефоне",async({page,business})=>{
  await open(page);const input=form(page).getByRole("textbox");await input.focus();await page.keyboard.type("0");await page.keyboard.press("Tab");await expect(form(page).getByRole("button",{name:"Сохранить ориентир",exact:true})).toBeFocused();await page.keyboard.press("Enter");
  await expect(form(page).getByRole("alert")).toBeVisible();expect((await business.pool.query("SELECT count(*) FROM business_acquisition_setting_versions WHERE business_id=$1",[business.id])).rows[0].count).toBe("0");
  await save(page,"1500");await mkdir("work/acquisition-screenshots",{recursive:true});await form(page).screenshot({path:"work/acquisition-screenshots/desktop.png"});
  await page.setViewportSize({width:390,height:844});await form(page).scrollIntoViewIfNeeded();const box=await form(page).boundingBox();expect(box).not.toBeNull();expect(box!.x).toBeGreaterThanOrEqual(0);expect(box!.x+box!.width).toBeLessThanOrEqual(390);await form(page).screenshot({path:"work/acquisition-screenshots/mobile.png"});
});
