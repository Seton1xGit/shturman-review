import { createHmac,randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { Pool } from "pg";
import { test as base,expect,type Page } from "@playwright/test";
import { migrate } from "../../src/server/migrations";
import { encryptToken } from "../../src/server/auth/token-crypto";

const app="http://127.0.0.1:3232",secret="api-connection-ui-fixture-not-production-0000000",key=Buffer.alloc(32,104).toString("base64");
const test=base.extend<{owner:{id:string;pool:Pool}}>({owner:async({context},run)=>{
  const url=process.env.TEST_DATABASE_URL;
  if(!url || !new URL(url).pathname.endsWith("_test") || url===process.env.DATABASE_URL)throw Error("Separate database required");
  const pool=new Pool({connectionString:url,max:3}),id=randomUUID(),connection=randomUUID(),token=randomUUID();
  try{
    await migrate(pool,process.env.AUTH_SECRET??"");
    await pool.query('INSERT INTO "user"(id,name,email,"emailVerified","createdAt","updatedAt") VALUES($1,\'Тестовый владелец\',$2,false,now(),now())',[id,`${id}@example.test`]);
    await pool.query('INSERT INTO "session"(id,token,"userId","expiresAt","createdAt","updatedAt") VALUES($1,$2,$3,now()+interval \'1 hour\',now(),now())',[randomUUID(),token,id]);
    const sealed=encryptToken(JSON.stringify({accessToken:"fixture-not-real",expiresIn:0}),`${id}:direct:tokens:${connection}`,key);
    await pool.query("INSERT INTO direct_connections(owner_id,id,client_id,login,currency,account_type,status,tokens_envelope,verified_at) VALUES($1,$2,'12345','fixture-owner','RUB','CLIENT','connected',$3,now())",[id,connection,sealed]);
    await context.addCookies([{name:"better-auth.session_token",value:encodeURIComponent(`${token}.${createHmac("sha256",secret).update(token).digest("base64")}`),url:app,httpOnly:true,sameSite:"Lax"}]);
    await run({id,pool});
  }finally{await pool.query('DELETE FROM "user" WHERE id=$1',[id]);await pool.end();}
}});

async function browserFixture(page:Page){
  const image=await page.evaluate(()=>{
    const c=document.createElement("canvas");c.width=312;c.height=312;
    const ctx=c.getContext("2d")!;ctx.fillStyle="white";ctx.fillRect(0,0,312,312);ctx.fillStyle="#196e56";
    for(const [x,y] of [[20,20],[232,20],[20,232]] as const){ctx.fillRect(x,y,60,60);ctx.clearRect(x+10,y+10,40,40);ctx.fillRect(x+20,y+20,20,20);}
    ctx.font="16px sans-serif";ctx.fillText("Тестовое изображение",60,160);
    return c.toDataURL("image/png").split(",")[1];
  });
  const state={attempt:null as string|null,confirmed:false,failStart:false,confirmOnQr:false,confirmOnFrame:false,actions:[] as string[]};
  const pending=()=>({attemptId:state.attempt,state:"pending",manualInputAvailable:true,verificationAvailable:true,identityVerificationAvailable:state.confirmed});
  let releaseFrame:(()=>void)|undefined;
  const hold={enabled:false,release:()=>releaseFrame?.()};
  await page.route("**/api/connections/direct/browser",async route=>{
    if(route.request().method()==="GET"){
      const current=state.attempt?{id:state.attempt,status:"pending",expiresAt:new Date(Date.now()+300000).toISOString()}:null;
      return route.fulfill({json:{configured:true,verificationAvailable:true,current,history:current?[current]:[]}});
    }
    const body=route.request().postDataJSON() as {action:string;attemptId:string};state.actions.push(body.action);
    if(body.action==="start"){
      state.attempt=body.attemptId;
      if(state.failStart)return route.fulfill({status:503,json:{error:"Ответ о начале подключения потерян."}});
      return route.fulfill({json:pending()});
    }
    if(body.action==="status")return route.fulfill({json:pending()});
    if(body.action==="qr"){if(state.confirmOnQr)state.confirmed=true;return route.fulfill({json:pending()});}
    if(body.action==="qr_frame"){
      if(state.confirmOnFrame){state.confirmed=true;return route.fulfill({status:409,json:{error:"Страница кода сменилась после подтверждения."}});}
      if(hold.enabled)await new Promise<void>(resolve=>{releaseFrame=resolve;});
      return route.fulfill({json:{attemptId:body.attemptId,frameId:randomUUID(),mimeType:"image/png",data:image,width:312,height:312,expiresAt:Date.now()+30000,manualInputAvailable:false,verificationAvailable:true}});
    }
    if(body.action==="finish")return route.fulfill({json:{attemptId:body.attemptId,state:"connected",verified:true,manualInputAvailable:false,verificationAvailable:true,expiresAt:new Date(Date.now()+300000).toISOString()}});
    if(body.action==="disconnect"){state.attempt=null;return route.fulfill({json:{attemptId:body.attemptId,localRevoked:true,browserClosed:true,verificationAvailable:true}});}
    return route.fulfill({status:400,json:{error:"Неизвестная команда"}});
  });
  return {state,hold};
}

test("владелец видит код без полей пароля, а успех появляется после проверки кабинета",async({page,owner})=>{
  expect(owner.id).toBeTruthy();const f=await browserFixture(page);await page.setViewportSize({width:1280,height:1000});
  await page.goto("/dashboard/experiments");await expect(page.getByRole("heading",{level:1,name:"Вход для экспериментов"})).toBeVisible();
  const start=page.getByRole("button",{name:"Показать QR-код Яндекса"});await expect(start).toBeDisabled();
  await page.getByRole("checkbox").check();await start.click();
  await expect(page.getByRole("img",{name:"Страница Яндекса с QR-кодом для подтверждения входа"})).toBeVisible();
  await expect(page.getByRole("textbox")).toHaveCount(0);await expect(page.getByText("Вход подтверждён и принадлежность кабинета проверена.")).toHaveCount(0);
  await mkdir("work/experiment-browser-screenshots",{recursive:true});await page.screenshot({path:"work/experiment-browser-screenshots/desktop.png",fullPage:true});
  f.state.confirmed=true;await expect(page.getByText("Вход подтверждён и принадлежность кабинета проверена.")).toBeVisible();
  expect(f.state.actions.filter(x=>x==="start")).toHaveLength(1);expect(f.state.actions.filter(x=>x==="finish")).toHaveLength(1);
  expect(f.state.actions.every(x=>["start","status","qr","qr_frame","finish"].includes(x))).toBe(true);
});

test("на телефоне код помещается, отключение не оставляет успешный вход",async({page,owner})=>{
  expect(owner.id).toBeTruthy();const f=await browserFixture(page);await page.setViewportSize({width:390,height:844});
  await page.goto("/dashboard/experiments");await page.getByRole("checkbox").check();await page.getByRole("button",{name:"Показать QR-код Яндекса"}).click();
  const image=page.getByRole("img");await expect(image).toBeVisible();const box=await image.boundingBox();expect(box!.width).toBeGreaterThan(240);
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
  await mkdir("work/experiment-browser-screenshots",{recursive:true});await page.screenshot({path:"work/experiment-browser-screenshots/mobile.png",fullPage:true});
  await page.getByRole("button",{name:"Отключить браузер"}).click();await expect(page.getByRole("status")).toHaveText("Браузер отключён.");
  await expect(image).toHaveCount(0);expect(f.state.actions.filter(x=>x==="disconnect")).toHaveLength(1);expect(f.state.actions).not.toContain("finish");
});

test("потерянный ответ проверяется без повторного старта",async({page,owner})=>{
  expect(owner.id).toBeTruthy();const f=await browserFixture(page);f.state.failStart=true;
  await page.goto("/dashboard/experiments");await page.getByRole("checkbox").check();await page.getByRole("button",{name:"Показать QR-код Яндекса"}).click();
  await expect(page.getByRole("status")).toHaveText("Ответ о начале подключения потерян.");
  await page.getByRole("button",{name:"Проверить состояние"}).click();await expect(page.getByRole("img")).toBeVisible();
  expect(f.state.actions.filter(x=>x==="start")).toHaveLength(1);
});

test("страница требует личного входа",async({page,context})=>{
  await context.clearCookies();await page.goto("/dashboard/experiments");await expect(page).toHaveURL(app+"/");
});

test("подтверждение во время выбора QR не требует снимка страницы входа",async({page,owner})=>{
  expect(owner.id).toBeTruthy();const f=await browserFixture(page);f.state.confirmOnQr=true;
  await page.goto("/dashboard/experiments");await page.getByRole("checkbox").check();await page.getByRole("button",{name:"Показать QR-код Яндекса"}).click();
  await expect(page.getByText("Вход подтверждён и принадлежность кабинета проверена.")).toBeVisible();
  expect(f.state.actions).not.toContain("qr_frame");expect(f.state.actions.filter(x=>x==="finish")).toHaveLength(1);
});

test("смена QR-страницы перед снимком проверяет вход вместо разрыва подключения",async({page,owner})=>{
  expect(owner.id).toBeTruthy();const f=await browserFixture(page);f.state.confirmOnFrame=true;
  await page.goto("/dashboard/experiments");await page.getByRole("checkbox").check();await page.getByRole("button",{name:"Показать QR-код Яндекса"}).click();
  await expect(page.getByText("Вход подтверждён и принадлежность кабинета проверена.")).toBeVisible();
  expect(f.state.actions.filter(x=>x==="start")).toHaveLength(1);expect(f.state.actions.filter(x=>x==="finish")).toHaveLength(1);
});
