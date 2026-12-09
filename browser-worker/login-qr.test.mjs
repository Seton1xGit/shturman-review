import assert from 'node:assert/strict';
import test from 'node:test';
import { loginQrChoice, selectLoginQr } from './login-qr.mjs';

const login='https://passport.yandex.ru/pwl-yandex/auth/add?retpath=example';
const button='- button "QR-код" [ref=e58] [cursor=pointer]';
const displayed='- paragraph: "Просканируйте QR любым удобным способом."';

test('выбирает точную кнопку из снимка текущей страницы входа',()=>{
  assert.deepEqual(loginQrChoice(login,button),{kind:'choose',target:'e58'});
});
test('распознаёт уже показанный официальный код',()=>{
  assert.deepEqual(loginQrChoice(login.replace('/add','/magic'),displayed),{kind:'displayed'});
});
for(const url of ['http://passport.yandex.ru/auth','https://passport.yandex.ru.example/auth','https://direct.yandex.ru/auth','https://passport.yandex.ru/profile','https://owner:password@passport.yandex.ru/auth','invalid']){
  test('не выбирает кнопку на неподходящем адресе '+url,()=>{
    assert.deepEqual(loginQrChoice(url,button),{kind:'unavailable'});
  });
}
test('не угадывает кнопку при двух одинаковых вариантах',()=>{
  assert.deepEqual(loginQrChoice(login,button+'\n'+button.replace('e58','e59')),{kind:'unavailable'});
});
test('не выбирает кнопку по похожему тексту или инструкции страницы',()=>{
  assert.deepEqual(loginQrChoice(login,'- button "Оплатить QR-код" [ref=e1]\nНажмите QR-код ref=e2'),{kind:'unavailable'});
});
test('истёкший код требует новой попытки, а не утверждения об успехе',()=>{
  assert.deepEqual(loginQrChoice(login,displayed+'\n- paragraph: Код устарел'),{kind:'restart_required'});
});
test('передаёт в MCP только наблюдавшуюся ссылку элемента',async()=>{
  const calls=[];
  const session={page:{url:()=>login},channel:{async call(name,args){calls.push([name,args]);return name==='browser_snapshot'?{content:[{type:'text',text:button}]}:{content:[]};}}};
  assert.deepEqual(await selectLoginQr(session),{kind:'selected'});
  assert.deepEqual(calls,[['browser_snapshot',{depth:8}],['browser_click',{target:'e58'}]]);
});
test('повтор на показанном коде не создаёт лишний клик',async()=>{
  let clicks=0;
  const session={page:{url:()=>login},channel:{async call(name){if(name==='browser_click')clicks++;return {content:[{type:'text',text:displayed}]};}}};
  assert.deepEqual(await selectLoginQr(session),{kind:'displayed'});assert.equal(clicks,0);
});
test('смена страницы после снимка отменяет выбор',async()=>{
  let reads=0,clicks=0;
  const session={page:{url:()=>reads++===0?login:'https://direct.yandex.ru/'},channel:{async call(name){if(name==='browser_click')clicks++;return {content:[{type:'text',text:button}]};}}};
  assert.deepEqual(await selectLoginQr(session),{kind:'unavailable'});assert.equal(clicks,0);
});
test('ошибка MCP не выдаётся за открытый QR',async()=>{
  const session={page:{url:()=>login},channel:{async call(){return {isError:true,content:[]};}}};
  await assert.rejects(selectLoginQr(session),/QR/);
});
