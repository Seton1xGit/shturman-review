import { ledgerHistory } from "../../../../lib/customer-ledger-api";
import { customerLedgerQuery, customerLedgerService, ledgerResponse } from "../../../../server/analytics/customer-ledger-http";
import { DomainError } from "../../../../server/errors";
import { errorResponse, requestOwner } from "../../../../server/http";

export const dynamic = "force-dynamic";
export async function GET(request: Request) {
  try {
    const owner = await requestOwner(request), { businessId, testMode, limit, cursor, leadId } = customerLedgerQuery(request, "history"), service = customerLedgerService();
    const lead = await service.get(owner, businessId, leadId!);
    if (lead.testMode !== testMode) throw new DomainError("Выбран другой режим заявок.", 409);
    const page = await service.history(owner, businessId, leadId!, { limit, cursor });
    const current = await service.get(owner, businessId, leadId!);
    if (current.revision !== lead.revision) throw new DomainError("История изменилась во время чтения. Обновите заявку.", 409);
    const ids = [lead.customerId, ...page.changes.flatMap(change => [change.before.customerId, change.after.customerId])].filter((id): id is string => id !== null);
    const people = await service.references(owner, businessId, testMode, [...new Set(ids)]);
    return ledgerResponse(ledgerHistory.parse({ businessId, testMode, lead, ...page, people }));
  } catch (error) { return errorResponse(error); }
}
