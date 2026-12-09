import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { transaction } from "../db";
import { DomainError } from "../errors";
import { recordEvent } from "../businesses/store";
import { responsiveAdRequest } from "./responsive-ad";

const copySchema = z.object({ titles: z.array(z.string()), texts: z.array(z.string()), href: z.string() }).strict();
export const saveDraftInput = z.object({ id: z.uuid(), planId: z.uuid(), operationId: z.uuid(), expectedRevision: z.number().int().min(0).max(2147483646), copy: copySchema }).strict();
export const approveDraftInput = z.object({ id: z.uuid(), operationId: z.uuid(), expectedRevision: z.number().int().positive().max(2147483646) }).strict();
export type DraftCopy = z.infer<typeof copySchema>;
export type CampaignDraft = { id: string; plan_id: string; revision: number; status: "draft" | "approved"; copy: DraftCopy };
type StoredDraft = CampaignDraft & { last_operation_id: string };
const columns = "id,plan_id,revision,status,copy,last_operation_id";
function first<T>(rows: T[]): T {
  const row=rows[0];
  if (!row) throw new Error("База не вернула сохранённую запись");
  return row;
}
function publicDraft(row: StoredDraft): CampaignDraft {
  return { id: row.id, plan_id: row.plan_id, revision: row.revision, status: row.status, copy: row.copy };
}
function sameCopy(a: DraftCopy,b: DraftCopy) {
  return a.href===b.href && JSON.stringify(a.titles)===JSON.stringify(b.titles) && JSON.stringify(a.texts)===JSON.stringify(b.texts);
}
async function lockPlan(client: PoolClient, owner: string, planId: string) {
  const result = await client.query<{business_id:string;status:string}>("SELECT business_id,status FROM budget_plans WHERE id=$1 AND owner_id=$2 FOR UPDATE",[planId,owner]);
  if (!result.rowCount) throw new DomainError("Бюджет не найден",404);
  if (first(result.rows).status!=="draft") throw new DomainError("Этот бюджет уже используется или закрыт. Черновик менять нельзя.",409);
  return first(result.rows);
}
export async function listDrafts(pool: Pool,owner: string): Promise<CampaignDraft[]> {
  return (await pool.query<CampaignDraft>("SELECT id,plan_id,revision,status,copy FROM campaign_drafts WHERE owner_id=$1 ORDER BY updated_at DESC,id",[owner])).rows;
}
export async function saveDraft(pool: Pool,owner: string,input: z.infer<typeof saveDraftInput>): Promise<CampaignDraft> {
  const data=saveDraftInput.parse(input);
  const material=responsiveAdRequest({groupId:1,...data.copy}).Ads[0]?.ResponsiveAd;
  if (!material) throw new Error("Объявление не подготовлено");
  const copy: DraftCopy={titles:material.Titles,texts:material.Texts,href:material.Href};
  return transaction(pool,async client=>{
    const plan=await lockPlan(client,owner,data.planId);
    const existing=await client.query<StoredDraft>(`SELECT ${columns} FROM campaign_drafts WHERE plan_id=$1 AND owner_id=$2 FOR UPDATE`,[data.planId,owner]);
    const previous=existing.rows[0];
    if (previous) {
      if (previous.id!==data.id) throw new DomainError("Для бюджета уже есть черновик. Обновите страницу.",409);
      if (previous.last_operation_id===data.operationId) {
        if (previous.status!=="draft" || previous.revision!==data.expectedRevision+1 || !sameCopy(previous.copy,copy)) throw new DomainError("Операция уже использована для других данных",409);
        return publicDraft(previous);
      }
      if (previous.revision!==data.expectedRevision) throw new DomainError("Черновик изменён в другой вкладке. Обновите страницу перед сохранением.",409);
      const saved=await client.query<StoredDraft>(`UPDATE campaign_drafts SET copy=$1,revision=revision+1,status='draft',approved_at=NULL,last_operation_id=$2,updated_at=now() WHERE id=$3 AND owner_id=$4 RETURNING ${columns}`,[JSON.stringify(copy),data.operationId,data.id,owner]);
      await recordEvent(client,owner,plan.business_id,`draft:${data.id}:${first(saved.rows).revision}`,"campaign_draft_saved","Тексты черновика изменены. Прежнее подтверждение снято; показы не запущены.",{draftId:data.id,revision:first(saved.rows).revision,before:publicDraft(previous),after:publicDraft(first(saved.rows))});
      return publicDraft(first(saved.rows));
    }
    if (data.expectedRevision!==0) throw new DomainError("Черновик не найден. Обновите страницу.",409);
    const saved=await client.query<StoredDraft>(`INSERT INTO campaign_drafts(id,plan_id,business_id,owner_id,copy,last_operation_id) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING RETURNING ${columns}`,[data.id,data.planId,plan.business_id,owner,JSON.stringify(copy),data.operationId]);
    if (!saved.rowCount) throw new DomainError("Этот черновик уже существует. Обновите страницу.",409);
    await recordEvent(client,owner,plan.business_id,`draft:${data.id}:1`,"campaign_draft_saved","Черновик объявления сохранён. В Яндекс он не отправлен; деньги не расходуются.",{draftId:data.id,revision:1,after:publicDraft(first(saved.rows))});
    return publicDraft(first(saved.rows));
  });
}
export async function approveDraft(pool: Pool,owner: string,input: z.infer<typeof approveDraftInput>): Promise<CampaignDraft> {
  const data=approveDraftInput.parse(input);
  return transaction(pool,async client=>{
    // Resolve first, then use the same plan -> draft lock order as saving.
    const found=await client.query<{plan_id:string}>("SELECT plan_id FROM campaign_drafts WHERE id=$1 AND owner_id=$2",[data.id,owner]);
    if (!found.rowCount) throw new DomainError("Черновик не найден",404);
    const plan=await lockPlan(client,owner,first(found.rows).plan_id);
    const previous=(await client.query<StoredDraft>(`SELECT ${columns} FROM campaign_drafts WHERE id=$1 AND owner_id=$2 FOR UPDATE`,[data.id,owner])).rows[0];
    if (!previous) throw new DomainError("Черновик не найден",404);
    if (previous.last_operation_id===data.operationId && previous.status==="approved" && previous.revision===data.expectedRevision+1) return publicDraft(previous);
    if (previous.last_operation_id===data.operationId || previous.revision!==data.expectedRevision || previous.status!=="draft") throw new DomainError("Черновик уже изменён. Обновите страницу и проверьте тексты заново.",409);
    responsiveAdRequest({groupId:1,...previous.copy});
    const saved=(await client.query<StoredDraft>(`UPDATE campaign_drafts SET status='approved',approved_at=now(),revision=revision+1,last_operation_id=$1,updated_at=now() WHERE id=$2 AND owner_id=$3 RETURNING ${columns}`,[data.operationId,data.id,owner])).rows[0];
    if (!saved) throw new Error("База не подтвердила сохранение");
    await recordEvent(client,owner,plan.business_id,`draft:${data.id}:${saved.revision}`,"campaign_draft_approved","Тексты объявления подтверждены владельцем. Реклама ещё не создана и не запущена.",{draftId:data.id,revision:saved.revision,before:publicDraft(previous),after:publicDraft(saved)});
    return publicDraft(saved);
  });
}
