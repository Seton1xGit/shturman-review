import { getPool } from "../../../../../server/db";
import { DomainError } from "../../../../../server/errors";
import { errorResponse, readJson, requestOwner } from "../../../../../server/http";
import { DirectBrowserConnections } from "../../../../../server/connections/direct-browser";
import { browserControlResponse, configuredBrowserRpc, directBrowserControlRequest, DirectBrowserControl } from "../../../../../server/connections/direct-browser-control";

import { DirectBrowserIdentity } from "../../../../../server/connections/direct-browser-identity";
import { directConfiguration } from "../../../../../server/connections/direct";

export const dynamic = "force-dynamic";

function control(allowLocalRevocation = false) {
  const key = process.env.TOKEN_ENCRYPTION_KEY;
  if (!key) throw new DomainError("Отдельный браузер ещё не настроен.", 503);
  let rpc: ReturnType<typeof configuredBrowserRpc>;
  try { rpc = configuredBrowserRpc(); }
  catch (error) { if (!allowLocalRevocation || !(error instanceof DomainError) || error.status !== 503) throw error; }
  const config = rpc ? directConfiguration() : undefined;
  return new DirectBrowserControl(new DirectBrowserConnections(getPool(), key), rpc, config ? new DirectBrowserIdentity(getPool(), config) : undefined);
}
async function failure(error: unknown) {
  const response = errorResponse(error);
  return browserControlResponse(await response.json(), response.status);
}
export async function GET(request: Request) {
  try {
    const owner = await requestOwner(request);
    if (new URL(request.url).search) throw new DomainError("Уберите лишние параметры запроса.");
    return browserControlResponse(await control().state(owner));
  } catch (error) { return failure(error); }
}
export async function POST(request: Request) {
  try {
    const owner = await requestOwner(request, true);
    if (new URL(request.url).search) throw new DomainError("Уберите лишние параметры запроса.");
    const input = directBrowserControlRequest.parse(await readJson(request));
    if (process.env.BROWSER_DESKTOP_ENABLED === 'true' && (input.action === 'frame' || input.action === 'input')) throw new DomainError('Откройте новое окно входа в Яндекс. Управление по снимкам отключено.',409);
    return browserControlResponse(await control(input.action === "disconnect").execute(owner, input));
  } catch (error) { return failure(error); }
}
