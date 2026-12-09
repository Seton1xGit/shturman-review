import { z } from 'zod';
import { getPool } from '@/server/db';
import { DomainError } from '@/server/errors';
import { errorResponse, readJson, requestOwner } from '@/server/http';
import { DirectBrowserConnections } from '@/server/connections/direct-browser';
import { desktopSigningKey, signDesktopPermission } from '../../../../../../../browser-worker/desktop-capability.mjs';

export const dynamic = 'force-dynamic';
const input = z.object({ attemptId:z.uuid() }).strict();
const desktopState = z.object({ready:z.literal(true),password:z.string().min(1).max(64),expiresAt:z.number().int()}).strict();
export async function POST(request:Request) {
  try {
    const owner=await requestOwner(request,true);
    if(process.env.BROWSER_DESKTOP_ENABLED!=='true' || !process.env.BROWSER_RPC_KEY || !process.env.BROWSER_RPC_URL || !process.env.TOKEN_ENCRYPTION_KEY)throw new DomainError('Удалённый экран ещё не настроен.',503);
    if(new URL(request.url).search)throw new DomainError('Уберите лишние параметры запроса.');
    const {attemptId}=input.parse(await readJson(request)), signingKey=desktopSigningKey(process.env.BROWSER_RPC_KEY);
    const store=new DirectBrowserConnections(getPool(),process.env.TOKEN_ENCRYPTION_KEY);
    const result=await store.withLiveAttempt(owner,attemptId,async binding=>{
      const response=await fetch(new URL('/desktop/status',process.env.BROWSER_RPC_URL),{method:'POST',headers:{'x-shturman-desktop':signDesktopPermission(signingKey,'status',binding)},signal:AbortSignal.timeout(6000),redirect:'error',cache:'no-store'});
      if(!response.ok)throw new DomainError('Экран закрыт. Начните новое подключение.',409);
      const text=await response.text();if(text.length>1024)throw new DomainError('Ответ экрана не подтверждён.',502);
      const status=desktopState.parse(JSON.parse(text));
      if(status.expiresAt!==binding.expiresAt)throw new DomainError('Попытка подключения изменилась.',409);
      return {...status,token:signDesktopPermission(signingKey,'view',binding)};
    });
    return Response.json(result,{headers:{'Cache-Control':'no-store','X-Content-Type-Options':'nosniff'}});
  }catch(error){return errorResponse(error);}
}
