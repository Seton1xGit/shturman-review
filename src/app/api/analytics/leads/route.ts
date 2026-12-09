import { ledgerList, ledgerWrite } from "../../../../lib/customer-ledger-api";
import { customerLeadView } from "../../../../lib/customer-ledger";
import { customerLedgerQuery, customerLedgerService, ledgerResponse } from "../../../../server/analytics/customer-ledger-http";
import { DomainError } from "../../../../server/errors";
import { errorResponse, readJson, requestOwner } from "../../../../server/http";

export const dynamic = "force-dynamic";
export async function GET(request: Request) {
  try {
    const owner = await requestOwner(request), query = customerLedgerQuery(request, "leads"), service = customerLedgerService();
    const { businessId, testMode, limit, cursor, startsOn, endsOn } = query;
    const summary = await service.summary(owner, businessId, { testMode, startsOn, endsOn });
    const page = await service.list(owner, businessId, { testMode, limit, cursor });
    return ledgerResponse(ledgerList.parse({ businessId, testMode, listScope: "all_time", ...page, summary }));
  } catch (error) { return errorResponse(error); }
}
export async function POST(request: Request) {
  try {
    const owner = await requestOwner(request, true);
    if (new URL(request.url).search) throw new DomainError("Параметры изменения передаются только в форме.");
    const { businessId, testMode, command } = ledgerWrite.parse(await readJson(request)), service = customerLedgerService();
    if ((await service.get(owner, businessId, command.leadId)).testMode !== testMode) throw new DomainError("Выбран другой режим заявок.", 409);
    return ledgerResponse({ lead: customerLeadView.parse(await service.change(owner, businessId, command)) });
  } catch (error) { return errorResponse(error); }
}
