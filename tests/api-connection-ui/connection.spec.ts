import { createHmac, randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { Pool } from "pg";
import { test as base, expect } from "@playwright/test";
import { migrate } from "../../src/server/migrations";
import { encryptToken } from "../../src/server/auth/token-crypto";
const app="http://127.0.0.1:3232",secret="api-connection-ui-fixture-not-production-0000000",key=Buffer.alloc(32,104).toString("base64");
const test=base.extend<{owner:string}>({owner:async({context},run)=>{
  const url=process.env.TEST_DATABASE_URL;if(!url || !new URL(url).pathname.endsWith("_test") || url===process.env.DATABASE_URL)throw Error("Separate database required");
  const pool=new Pool({connectionString:url,max:3}),owner=randomUUID(),connection=randomUUID(),token=randomUUID();
  try{
    await migrate(pool,process.env.AUTH_SECRET??"");
    await pool.query('INSERT INTO "user"(id,name,email,"emailVerified","createdAt","updatedAt") VALUES($1,\'Тестовый владелец\',$2,false,now(),now())',[owner,`${owner}@example.test`]);
    await pool.query('INSERT INTO "session"(id,token,"userId","expiresAt","createdAt","updatedAt") VALUES($1,$2,$3,now()+interval \'1 hour\',now(),now())',[randomUUID(),token,owner]);
    const sealed=encryptToken(JSON.stringify({accessToken:"fixture-not-real",expiresIn:0}),`${owner}:direct:tokens:${connection}`,key);
    await pool.query("INSERT INTO direct_connections(owner_id,id,client_id,login,currency,account_type,status,tokens_envelope,verified_at) VALUES($1,$2,'12345','fixture-owner','RUB','CLIENT','connected',$3,now())",[owner,connection,sealed]);
    await context.addCookies([{name:"better-auth.session_token",value:encodeURIComponent(`${token}.${createHmac("sha256",secret).update(token).digest("base64")}`),url:app,httpOnly:true,sameSite:"Lax"}]);
    await run(owner);
  }finally{await pool.query('DELETE FROM "user" WHERE id=$1',[owner]);await pool.end();}
}});

test("подключённый кабинет не требует второго браузера и не опрашивает его",async({page,owner})=>{
  expect(owner).toBeTruthy();const browserRequests:string[]=[];page.on("request",r=>{if(r.url().includes("/api/connections/direct/browser"))browserRequests.push(r.url());});
  await page.goto("/dashboard/connections");
  await expect(page.getByText("Доступ к кабинету уже есть. Дополнительный вход не нужен.",{exact:true})).toBeVisible();
  await expect(page.getByText("fixture-owner",{exact:true})).toBeVisible();
  await expect(page.getByRole("button",{name:"Открыть окно Яндекса",exact:true})).toHaveCount(0);
  await expect(page.getByRole("region",{name:"Браузер для проверки вариантов рекламы",exact:true})).toHaveCount(0);
  await page.waitForTimeout(11000);expect(browserRequests).toEqual([]);
  await mkdir("work/api-connection-screenshots",{recursive:true});await page.screenshot({path:"work/api-connection-screenshots/dashboard.png",fullPage:true});
});
test("старая ссылка возвращает к обычному подключению",async({page,owner})=>{
  expect(owner).toBeTruthy();await page.goto("/dashboard/direct-browser");await expect(page).toHaveURL(app+"/dashboard/connections");
  await expect(page.getByRole("region",{name:"Подключение Яндекс Директа",exact:true})).toBeVisible();await expect(page.locator("canvas")).toHaveCount(0);
});
test("повторное подключение открывает настоящий адрес OAuth в обычном окне",async({page,context,owner})=>{
  expect(owner).toBeTruthy();await context.route("https://oauth.yandex.ru/**",route=>route.fulfill({contentType:"text/html; charset=utf-8",body:"<!doctype html><h1>Тестовая страница внешнего окна</h1>"}));
  await page.goto("/dashboard/connections");await page.getByRole("button",{name:"Подключить заново",exact:true}).click();
  const link=page.getByRole("link",{name:"Открыть Яндекс для подключения ↗",exact:true});await expect(link).toBeVisible();
  const url=new URL((await link.getAttribute("href"))!);expect(url.origin).toBe("https://oauth.yandex.ru");expect(url.searchParams.get("client_id")).toBe("a".repeat(32));expect(url.searchParams.get("response_type")).toBe("code");
  const popupPromise=page.waitForEvent("popup");await link.click();const popup=await popupPromise;await expect(popup).toHaveURL(url.href);
  await expect(popup.getByRole("heading",{name:"Тестовая страница внешнего окна"})).toBeVisible();await popup.close();
  await expect(page.getByRole("region",{name:"Подключение Яндекс Директа",exact:true})).toContainText("fixture-owner");
});
test("старая ссылка без входа не раскрывает кабинет",async({page,context,owner})=>{
  expect(owner).toBeTruthy();await context.clearCookies();await page.goto("/dashboard/direct-browser");await expect(page).toHaveURL(app+"/");await expect(page.getByText("fixture-owner",{exact:true})).toHaveCount(0);
});
