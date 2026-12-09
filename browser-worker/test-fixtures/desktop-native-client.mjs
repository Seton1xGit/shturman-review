import assert from 'node:assert/strict';
import { writeFile, rm } from 'node:fs/promises';
import { chromium } from 'playwright';

const address='http://127.0.0.1:3115';
const browser=await chromium.launch({headless:true,chromiumSandbox:true});
const page=await browser.newPage({viewport:{width:1280,height:1000}});
async function state(){const r=await fetch(address+'/state');assert.equal(r.status,200);return r.json();}
async function until(check){const limit=Date.now()+10000;while(Date.now()<limit){if(await check())return;await new Promise(r=>setTimeout(r,100));}throw Error('Real remote field did not reach expected value');}
async function click(selector){const data=await state(),p=data.geometry.find(p=>p.selector===selector),box=await page.locator('#screen canvas').boundingBox();assert.ok(p&&box);await page.mouse.click(box.x+p.x/1120*box.width,box.y+p.y/900*box.height);}
await rm('/outputs/result.json',{force:true});await rm('/outputs/error.json',{force:true});const checks=[];
try{
 await page.goto(address);await page.getByText('Настоящий браузер подключён',{exact:true}).waitFor();
 await click('#phone');await page.keyboard.press('Control+a');await page.keyboard.press('Backspace');await page.keyboard.type('79990001122',{delay:30});await until(async()=>(await state()).phone==='79990001122');checks.push('physical VNC click and digit keys reached the actual Chromium DOM');
 await page.keyboard.press('Backspace');await until(async()=>(await state()).phone==='7999000112');checks.push('Backspace edits the actual remote field');
 await page.keyboard.press('Tab');await page.keyboard.press('Control+a');await page.keyboard.press('Backspace');const keyboard=await page.context().newCDPSession(page);
 await page.keyboard.press('Alt+Shift');
 await page.keyboard.down('Shift');
 await page.evaluate(()=>{window.keyEvents=[];document.addEventListener('keydown',e=>window.keyEvents.push({key:e.key,code:e.code,target:e.target.tagName}),true)});
 for(const [key,code,keyCode,modifiers] of [['Й','KeyQ',81,8],['о','KeyJ',74,0],['г','KeyU',85,0],['а','KeyF',70,0]]) {
  await keyboard.send('Input.dispatchKeyEvent',{type:'keyDown',key,code,windowsVirtualKeyCode:keyCode,modifiers,text:key,unmodifiedText:key.toLowerCase()});
  await keyboard.send('Input.dispatchKeyEvent',{type:'keyUp',key,code,windowsVirtualKeyCode:keyCode,modifiers});
  if(modifiers===8)await page.keyboard.up('Shift');
 }await until(async()=>(await state()).message==='Йога');checks.push('Tab and Cyrillic key events work with the remote Russian layout');await page.keyboard.press('Alt+Shift');
 await page.keyboard.press('Control+a');await writeFile('/outputs/clipboard-mode.json',JSON.stringify(await page.evaluate(()=>({state:window.fixtureRfb._rfbConnectionState,viewOnly:window.fixtureRfb._viewOnly,formats:window.fixtureRfb._clipboardServerCapabilitiesFormats,actions:window.fixtureRfb._clipboardServerCapabilitiesActions}))));await page.evaluate(()=>window.fixtureRfb.clipboardPasteFrom('clipboard-fixture'));
 await new Promise(r=>setTimeout(r,200));await page.keyboard.press('Control+v');await until(async()=>(await state()).message==='clipboard-fixture');checks.push('explicit clipboard transfer and native paste work');
 const before=(await state()).submissions;
 await click('button');await until(async()=>(await state()).submissions===before+1);
 await page.keyboard.press('Enter');await until(async()=>(await state()).submissions===before+2 && (await state()).result==='Форма отправлена');checks.push('mouse and Enter each submit the actual form');
 await page.screenshot({path:'/outputs/desktop-connected.png',fullPage:true});
 await fetch(address+'/revoke');await page.getByText('Соединение закрыто',{exact:true}).waitFor();checks.push('revoking the application login closes the actual noVNC stream');
 await page.screenshot({path:'/outputs/desktop.png',fullPage:true});
 await writeFile('/outputs/result.json',JSON.stringify({passed:checks.length,checks,actualXvfb:true,actualX11vnc:true,actualNoVNC:true,actualChromium:true,providerLogin:false,syntheticDataOnly:true}));
 console.log(JSON.stringify({passed:checks.length,providerLogin:false}));
}catch(error){await page.screenshot({path:'/outputs/failure.png',fullPage:true}).catch(()=>{});await writeFile('/outputs/error.json',JSON.stringify({message:error.message,state:await state().catch(()=>null),diagnostic:await fetch(address+'/diagnostic').then(r=>r.json()).catch(()=>null),keys:await page.evaluate(()=>window.keyEvents??[])}));throw error;}
finally{await browser.close();}
