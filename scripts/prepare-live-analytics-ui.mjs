import{createHmac,randomUUID}from'node:crypto';
import{readFile,writeFile,unlink}from'node:fs/promises';
import pg from'pg';
import{chromium}from'@playwright/test';
const database=process.env.TEST_DATABASE_URL;
if(!database||!new URL(database).pathname.endsWith('_test')||database===process.env.DATABASE_URL)throw Error('Separate test database required');
const path='work/metrika-ui-context.json',codePath='work/metrika-ui-code.txt',base='http://127.0.0.1:3111';
const pool=new pg.Pool({connectionString:database,max:2});let browser,sessionId;let stage='identity';
try{
  let context;try{context=JSON.parse(await readFile(path,'utf8'));}catch(error){if(error.code!=='ENOENT')throw error;context={owner:randomUUID(),usesTestSession:true,website:'http://127.0.0.2'};await pool.query('INSERT INTO "user"(id,name,email,"emailVerified","createdAt","updatedAt") VALUES($1,\'Проверка пути аналитики\',$2,false,now(),now())',[context.owner,`${context.owner}@example.test`]);await writeFile(path,JSON.stringify(context),{mode:0o600});}
  const identity=(await pool.query('SELECT id FROM "user" WHERE id=$1 AND name=\'Проверка пути аналитики\' AND email=id||\'@example.test\'',[context.owner])).rows[0];
  if(!identity)throw Error('Technical identity mismatch');
  sessionId=randomUUID();const token=randomUUID();await pool.query('INSERT INTO "session"(id,token,"userId","expiresAt","createdAt","updatedAt") VALUES($1,$2,$3,now()+interval \'1 hour\',now(),now())',[sessionId,token,context.owner]);
  stage='open_browser';browser=await chromium.launch();const browserContext=await browser.newContext({baseURL:base});
  const signature=createHmac('sha256','browser-fixture-secret-not-production-0000000').update(token).digest('base64');
  await browserContext.addCookies([{name:'better-auth.session_token',value:encodeURIComponent(`${token}.${signature}`),url:base,httpOnly:true,sameSite:'Lax'}]);
  stage='open_dashboard';const page=await browserContext.newPage();await page.goto('/dashboard');
  if(!context.businessId){stage='business_form';
    await page.getByLabel('Название бизнеса',{exact:true}).fill('Технический сайт создания аналитики');
    await page.getByLabel('Какие услуги вы предлагаете',{exact:true}).fill('Проверка аналитики без рекламы');
    await page.getByLabel('Город и район обслуживания',{exact:true}).fill('Техническая проверка');
    await page.getByLabel('Сайт для обращений',{exact:true}).fill(context.website);
    await page.getByLabel('Что предложите новым клиентам',{exact:true}).fill('Только проверка счётчика и событий. Реклама не запускается.');
    const saved=page.waitForResponse(response=>response.url().endsWith('/api/businesses')&&response.request().method()==='POST');
    await page.getByRole('button',{name:'Сохранить описание',exact:true}).click();if((await saved).status()!==201)throw Error('Technical business was not saved');
    const business=(await pool.query("SELECT id FROM businesses WHERE owner_id=$1 AND website=$2 AND name='Технический сайт создания аналитики'",[context.owner,context.website])).rows[0];
    if(!business)throw Error('Technical business missing');context.businessId=business.id;await writeFile(path,JSON.stringify(context),{mode:0o600});await page.reload();
  }
  const connected=await pool.query("SELECT id FROM metrika_connections WHERE owner_id=$1 AND business_id=$2 AND status='connected'",[context.owner,context.businessId]);
  if(connected.rowCount){console.log(JSON.stringify({reviewReady:true,alreadyConnected:true,usesTestSession:true}));}
  else{stage='begin_metrika';
    const region=page.getByRole('region',{name:'Подключение аналитики',exact:true});
    const began=page.waitForResponse(response=>response.url().endsWith('/api/connections/metrika')&&response.request().method()==='POST');
    await region.getByRole('button',{name:/^(Подключить аналитику|Начать подключение аналитики заново)$/}).click();
    const response=await began;if(response.status()!==200)throw Error('Authorization did not begin');const attempt=await response.json();
    const authorizationUrl=await region.getByRole('link',{name:'Открыть Яндекс для аналитики ↗',exact:true}).getAttribute('href');
    const url=new URL(authorizationUrl);if(url.origin!=='https://oauth.yandex.ru'||url.pathname!=='/authorize'||url.searchParams.get('scope')!=='metrika:read metrika:write')throw Error('Unexpected authorization destination');
    context={...context,attemptId:attempt.attemptId,authorizationUrl};await writeFile(path,JSON.stringify(context),{mode:0o600});await unlink(codePath).catch(()=>{});
    console.log(JSON.stringify({awaitingMetrikaAuthorization:true,usesTestSession:true,technicalOnly:true}));
    const deadline=Date.now()+9*60*1000;let code;
    while(Date.now()<deadline){try{code=(await readFile(codePath,'utf8')).trim();break;}catch(error){if(error.code!=='ENOENT')throw error;}await new Promise(resolve=>setTimeout(resolve,500));}
    if(!code||!/^[A-Za-z0-9_-]{4,512}$/.test(code))throw Error('No valid code before attempt expiry');
    await region.getByLabel('2. Код из Яндекса',{exact:true}).fill(code);
    const redeemed=page.waitForResponse(response=>response.url().endsWith('/api/connections/metrika')&&response.request().method()==='POST');
    await region.getByRole('button',{name:'Найти мой сайт',exact:true}).click();if((await redeemed).status()!==200)throw Error('Code redemption failed');
    await region.getByRole('button',{name:'Создать счётчик для моего сайта',exact:true}).waitFor();
    context.reviewReady=true;await writeFile(path,JSON.stringify(context),{mode:0o600});console.log(JSON.stringify({reviewReady:true,usesTestSession:true,realMetrikaGrant:true}));
  }
}catch(error){console.log(JSON.stringify({failed:true,stage,errorClass:error?.constructor?.name,errorCode:typeof error?.code==='string'&&/^[A-Z0-9_]{3,30}$/.test(error.code)?error.code:null,safeReason:['Technical identity mismatch','Technical business was not saved','Technical business missing','Authorization did not begin','Unexpected authorization destination','No valid code before attempt expiry','Code redemption failed'].includes(error?.message)?error.message:'No private data logged'}));process.exitCode=1;}
finally{await browser?.close();await unlink(codePath).catch(()=>{});if(sessionId)await pool.query('DELETE FROM "session" WHERE id=$1',[sessionId]);await pool.end();}
