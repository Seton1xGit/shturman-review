import { customerProjectionStatus, customerProjectionStatusQuery } from "../../../../lib/customer-projection-status";
import { customerProjectionStatusService } from "../../../../server/analytics/customer-projection-status-http";
import { ledgerResponse } from "../../../../server/analytics/customer-ledger-http";
import { errorResponse, requestOwner } from "../../../../server/http";

export const dynamic = "force-dynamic";
export async function GET(request: Request) {
  try {
    const owner = await requestOwner(request), { businessId, ...query } = customerProjectionStatusQuery(new URL(request.url).searchParams);
    return ledgerResponse(customerProjectionStatus.parse(await customerProjectionStatusService().readStatus(owner, businessId, query)));
  } catch (error) { return errorResponse(error); }
}
