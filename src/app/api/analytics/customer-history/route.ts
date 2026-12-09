import { customerHistoryPage, customerHistoryPerson, customerHistoryQuery, customerHistoryWrite } from "../../../../lib/customer-history";
import { customerHistoryService } from "../../../../server/analytics/customer-history-http";
import { ledgerResponse } from "../../../../server/analytics/customer-ledger-http";
import { DomainError } from "../../../../server/errors";
import { errorResponse, readJson, requestOwner } from "../../../../server/http";

export const dynamic = "force-dynamic";
export async function GET(request: Request) {
  try {
    const owner = await requestOwner(request), { businessId, ...query } = customerHistoryQuery(new URL(request.url).searchParams);
    return ledgerResponse(customerHistoryPage.parse(await customerHistoryService().read(owner, businessId, query)));
  } catch (error) { return errorResponse(error); }
}
export async function POST(request: Request) {
  try {
    const owner = await requestOwner(request, true);
    if (new URL(request.url).search) throw new DomainError("Параметры изменения передаются только в форме.");
    const { businessId, command } = customerHistoryWrite.parse(await readJson(request));
    return ledgerResponse({ person: customerHistoryPerson.parse(await customerHistoryService().change(owner, businessId, command)) });
  } catch (error) { return errorResponse(error); }
}
