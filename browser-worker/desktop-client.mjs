import { signDesktopPermission } from './desktop-capability.mjs';

export function desktopAddress(value) {
  const url=new URL(value);
  // Deployment uses a fixed Compose service, never an address supplied by a user.
  if(url.href!=='http://desktop:3112/')throw Error('Invalid desktop address');
  return url.origin;
}
export async function stopDesktop({url,key,binding}) {
  const response=await fetch(desktopAddress(url)+'/stop',{method:'POST',headers:{'x-shturman-desktop':signDesktopPermission(key,'stop',binding)},signal:AbortSignal.timeout(1800),redirect:'error'});
  if(!response.ok)throw Error('Desktop stop not confirmed');
  const result=await response.json();if(result.stopped!==true)throw Error('Desktop stop not confirmed');
}
export async function connectDesktop({url,key,binding}) {
  const base=desktopAddress(url), privateKey=key;
  async function command(action) {
    const response=await fetch(base+'/'+action,{method:'POST',headers:{'x-shturman-desktop':signDesktopPermission(privateKey,action,binding)},signal:AbortSignal.timeout(action==='start'?20000:8000),redirect:'error'});
    if(!response.ok)throw Error('Desktop command unavailable');
    return response.json();
  }
  try {
    await command('start');
    return { endpoint:base.replace('http:','ws:')+'/browser',headers:{'x-shturman-desktop':signDesktopPermission(privateKey,'browser',binding)},close:()=>stopDesktop({url,key,binding}) };
  } catch(error) {await command('stop').catch(()=>{});throw error;}
}
