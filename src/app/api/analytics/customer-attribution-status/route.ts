import { customerAttributionStatus } from "../../../../lib/customer-attribution-status";
import { customerProjectionStatusQuery } from "../../../../lib/customer-projection-status";
import { CustomerAttributionEvidence } from "../../../../server/analytics/customer-attribution-evidence";
import { ledgerResponse } from "../../../../server/analytics/customer-ledger-http";
import { getPool } from "../../../../server/db";
import { DomainError } from "../../../../server/errors";
import { errorResponse,requestOwner } from "../../../../server/http";

export const dynamic="force-dynamic";
export async function GET(request:Request){
  try{
    const owner=await requestOwner(request),{businessId,...query}=customerProjectionStatusQuery(new URL(request.url).searchParams);
    const key=process.env.TOKEN_ENCRYPTION_KEY;
    if(!key)throw new DomainError("Проверка рекламной связи временно недоступна. Проверьте настройку сервиса.",503);
    return ledgerResponse(customerAttributionStatus.parse(await new CustomerAttributionEvidence(getPool(),key).readPersonStatus(owner,businessId,query)));
  }catch(error){return errorResponse(error);}
}
