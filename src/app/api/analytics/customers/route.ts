import { ledgerPeople } from "../../../../lib/customer-ledger-api";
import { customerLedgerQuery, customerLedgerService, ledgerResponse } from "../../../../server/analytics/customer-ledger-http";
import { errorResponse, requestOwner } from "../../../../server/http";

export const dynamic = "force-dynamic";
export async function GET(request: Request) {
  try {
    const owner = await requestOwner(request), { businessId, testMode, limit, cursor } = customerLedgerQuery(request, "customers");
    const result = await customerLedgerService().people(owner, businessId, { testMode, limit, cursor });
    return ledgerResponse(ledgerPeople.parse({ businessId, testMode, ...result }));
  } catch (error) { return errorResponse(error); }
}
