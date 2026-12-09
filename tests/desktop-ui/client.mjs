import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { chromium } from 'playwright';
const address='http://127.0.0.1:3115';
const browser=await chromium.launch({headless:true,chromiumSandbox:true});
const page=await browser.newPage({viewport:{width:1440,height:1200}});
const sockets=[];page.on('websocket',socket=>sockets.push(socket.url()));
const errors=[];page.on('pageerror',error=>errors.push(error.message));
async function state(){return fetch(address+'/state').then(r=>r.json());}
async function until(check){const deadline=Date.now()+15000;while(Date.now()<deadline){if(await check())return;await new Promise(r=>setTimeout(r,100));}throw Error('Real UI condition timed out');}
async function click(selector){const data=await state(),p=data.geometry.find(p=>p.selector===selector),box=await page.locator('canvas').boundingBox();assert.ok(p&&box);await page.mouse.click(box.x+p.x/1120*box.width,box.y+p.y/900*box.height);}
const checks=[];
try{
 await page.goto(address);
 await page.getByText('Экран подключён. Нажмите нужное поле и печатайте прямо в окне.',{exact:true}).waitFor();
 const canvas=await page.locator('canvas').elementHandle();assert.ok(canvas);
 await click('#phone');await page.keyboard.type('79990001122',{delay:30});
 await until(async()=>(await state()).phone==='79990001122');checks.push('actual product React screen accepts physical VNC digit keys');
 await until(async()=>(await fetch(address+'/fixture-metrics').then(r=>r.json())).statusRequests>=2);
 assert.equal(await canvas.evaluate(node=>node.isConnected),true);
 assert.equal(sockets.length,1); // status polling must not reopen the screen
 await page.keyboard.press('Backspace');await until(async()=>(await state()).phone==='7999000112');
 checks.push('two actual six-second product status polls preserve the same canvas and keyboard focus');
 await click('#message');await page.getByRole('button',{name:'Сменить раскладку в окне'}).click();
 const keyboard=await page.context().newCDPSession(page);
 for(const [key,code,keyCode] of [['й','KeyQ',81],['о','KeyJ',74],['г','KeyU',85],['а','KeyF',70]]){
  await keyboard.send('Input.dispatchKeyEvent',{type:'keyDown',key,code,windowsVirtualKeyCode:keyCode,text:key,unmodifiedText:key});
  await keyboard.send('Input.dispatchKeyEvent',{type:'keyUp',key,code,windowsVirtualKeyCode:keyCode});
 }
 await until(async()=>(await state()).message==='йога');checks.push('actual product layout button and Cyrillic key events work');
 await page.screenshot({path:'/outputs/react-desktop-connected.png',fullPage:true});
 await fetch(address+'/revoke');await page.getByText('Соединение с экраном закрыто. Можно повторить соединение.',{exact:true}).waitFor();
 checks.push('revocation closes the actual product screen');assert.deepEqual(errors,[]);
 await writeFile('/outputs/react-result.json',JSON.stringify({passed:checks.length,checks,actualProductComponents:true,actualNoVNC:true,actualRemoteChromium:true,statusApiFixture:true,providerLogin:false}));
 console.log(JSON.stringify({passed:checks.length}));
}catch(error){await page.screenshot({path:'/outputs/react-failure.png',fullPage:true}).catch(()=>{});await writeFile('/outputs/react-error.json',JSON.stringify({error:error.message,errors,metrics:await fetch(address+'/fixture-metrics').then(r=>r.json()).catch(()=>null)}));throw error;}
finally{await browser.close();}
