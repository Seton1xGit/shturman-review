import { randomUUID } from 'node:crypto';

function loginPage(value) {
  try {
    const url=new URL(value);
    return url.origin==='https://passport.yandex.ru' && !url.username && !url.password
      && /^\/(?:pwl-yandex\/auth|auth)(?:\/|$)/.test(url.pathname);
  } catch { return false; }
}

export function loginQrChoice(url,snapshot) {
  if(!loginPage(url) || typeof snapshot!=='string' || snapshot.length>512*1024)return {kind:'unavailable'};
  if(/(?:код|QR)[^\n]{0,40}(?:устарел|ист[её]к)|(?:срок|время)[^\n]{0,40}(?:ист[её]к|закончил)/i.test(snapshot))return {kind:'restart_required'};
  if(/(?:Просканируйте|Отсканируйте)\s+QR|Войти\s+по\s+QR[-‑]коду/i.test(snapshot))return {kind:'displayed'};
  const targets=[];
  for(const line of snapshot.split('\n')) {
    if(!/^\s*-\s*(?:button|link) "QR[-‑ ]код"(?:\s|$)/.test(line))continue;
    const match=/\[ref=([A-Za-z0-9]+)\]/.exec(line);
    if(match)targets.push(match[1]);
  }
  return targets.length===1 ? {kind:'choose',target:targets[0]} : {kind:'unavailable'};
}

export async function readLoginQrFrame(session,expiresAt) {
  const url=session.page.url();
  if(!loginPage(url) || !Number.isSafeInteger(expiresAt) || expiresAt<=Date.now())throw Error('QR-код недоступен');
  const snapshot=await session.channel.call('browser_snapshot',{depth:8});
  const text=(snapshot.content??[]).filter(item=>item.type==='text').map(item=>item.text).join('\n');
  if(snapshot.isError || loginQrChoice(url,text).kind!=='displayed')throw Error('QR-код ещё не показан');
  const locator=session.page.locator('[data-testid="page-auth-magic"] img.QrComponent-image_loaded');
  await locator.waitFor({state:'visible',timeout:5000});
  if(await locator.count()!==1)throw Error('Изображение QR-кода не подтверждено');
  const box=await locator.boundingBox();
  if(!box || box.width<160 || box.width>600 || Math.abs(box.width-box.height)>2)throw Error('Размер QR-кода не подтверждён');
  const png=await locator.screenshot({type:'png',animations:'disabled',timeout:5000});
  if(session.page.url()!==url || png.length<24 || png.length>1024*1024 || !png.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])))throw Error('Снимок QR-кода не подтверждён');
  const width=png.readUInt32BE(16),height=png.readUInt32BE(20);
  if(width<160 || width>600 || height!==width)throw Error('Размер снимка QR-кода не подтверждён');
  const end=Math.min(expiresAt,Date.now()+30000);
  if(end<=Date.now())throw Error('Попытка подключения истекла');
  return {frameId:randomUUID(),mimeType:'image/png',data:png.toString('base64'),width,height,expiresAt:end,manualInputAvailable:false};
}

export async function selectLoginQr(session) {
  const url=session.page.url();
  if(!loginPage(url))return {kind:'unavailable'};
  const result=await session.channel.call('browser_snapshot',{depth:8});
  if(result.isError)throw Error('Не удалось прочитать страницу QR-кода');
  const snapshot=(result.content??[]).filter(item=>item.type==='text').map(item=>item.text).join('\n');
  if(session.page.url()!==url)return {kind:'unavailable'};
  const choice=loginQrChoice(url,snapshot);
  if(choice.kind!=='choose')return choice;
  const clicked=await session.channel.call('browser_click',{target:choice.target});
  if(clicked.isError)throw Error('Не удалось открыть QR-код Яндекса');
  return {kind:'selected'};
}
