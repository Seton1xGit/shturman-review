import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { migrate } from "../src/server/migrations";
import { createBusiness, createBudget } from "../src/server/businesses/store";
import { approveDraft, listDrafts, saveDraft } from "../src/server/campaigns/drafts";

let pool: Pool;
const ownerA = randomUUID(); const ownerB = randomUUID();
const copy = { titles: ["Маникюр и уход за руками", "Запись в салон"], texts: ["Условия и запись на сайте."], href: "https://example.org/booking" };
beforeAll(async () => {
  const connectionString = process.env.TEST_DATABASE_URL;
  if (!connectionString || !new URL(connectionString).pathname.endsWith("_test") || connectionString === process.env.DATABASE_URL) throw new Error("Нужна отдельная тестовая база");
  pool = new Pool({ connectionString, max: 5 });
  await migrate(pool, process.env.AUTH_SECRET ?? "");
  await pool.query('INSERT INTO "user"(id,name,email,"emailVerified","createdAt","updatedAt") VALUES($1,$2,$3,false,now(),now()),($4,$5,$6,false,now(),now())', [ownerA,"Draft A",`${ownerA}@example.test`,ownerB,"Draft B",`${ownerB}@example.test`]);
});
afterAll(async () => { if (pool) { await pool.query('DELETE FROM "user" WHERE id=ANY($1::text[])', [[ownerA,ownerB]]); await pool.end(); } });
async function draftInput() {
  const businessId = randomUUID(); const planId = randomUUID();
  await createBusiness(pool,ownerA,{id:businessId,name:"Тестовый салон",services:"Маникюр и уход",city:"Екатеринбург",website:copy.href,offer:"Уход за руками по записи"});
  await createBudget(pool,ownerA,businessId,{id:planId,amountRubles:"5000",startsOn:"2030-01-01",endsOn:"2030-01-07"});
  return {id:randomUUID(),planId,operationId:randomUUID(),expectedRevision:0,copy};
}
describe("Сохранённые черновики на PostgreSQL", () => {
  it("сохраняет без разрешения показов и переживает повтор операции", async () => {
    const input = await draftInput();
    const saved = await saveDraft(pool,ownerA,input);
    expect(saved).toMatchObject({id:input.id,plan_id:input.planId,revision:1,status:"draft",copy});
    expect(await saveDraft(pool,ownerA,input)).toEqual(saved);
    const audit = await pool.query("SELECT count(*)::int count FROM audit_events WHERE owner_id=$1 AND kind='campaign_draft_saved' AND details->>'draftId'=$2",[ownerA,input.id]);
    expect(audit.rows[0].count).toBe(1);
    const plan = await pool.query("SELECT status,reserved_kopecks,settled_kopecks FROM budget_plans WHERE id=$1",[input.planId]);
    expect(plan.rows[0]).toEqual({status:"draft",reserved_kopecks:"0",settled_kopecks:"0"});
  });
  it("чужой владелец не читает, не сохраняет и не подтверждает черновик", async () => {
    const input = await draftInput(); await saveDraft(pool,ownerA,input);
    expect(await listDrafts(pool,ownerB)).toEqual([]);
    await expect(saveDraft(pool,ownerB,input)).rejects.toMatchObject({status:404});
    await expect(approveDraft(pool,ownerB,{id:input.id,operationId:randomUUID(),expectedRevision:1})).rejects.toMatchObject({status:404});
  });
  it("при параллельном редактировании принимает только одну версию", async () => {
    const input = await draftInput(); await saveDraft(pool,ownerA,input);
    const results = await Promise.allSettled(["Один вариант","Другой вариант"].map(title => saveDraft(pool,ownerA,{...input,operationId:randomUUID(),expectedRevision:1,copy:{...copy,titles:[title]}})));
    expect(results.filter(result=>result.status==="fulfilled")).toHaveLength(1);
    expect(results.filter(result=>result.status==="rejected")).toHaveLength(1);
    expect((await listDrafts(pool,ownerA)).find(row=>row.id===input.id)?.revision).toBe(2);
  });
  it("подтверждение повторяется без дублей, правка снимает подтверждение", async () => {
    const input = await draftInput(); await saveDraft(pool,ownerA,input);
    const confirm = {id:input.id,operationId:randomUUID(),expectedRevision:1};
    expect(await approveDraft(pool,ownerA,confirm)).toMatchObject({status:"approved",revision:2});
    expect(await approveDraft(pool,ownerA,confirm)).toMatchObject({status:"approved",revision:2});
    await expect(saveDraft(pool,ownerA,{...input,operationId:randomUUID(),expectedRevision:1})).rejects.toMatchObject({status:409});
    expect(await saveDraft(pool,ownerA,{...input,operationId:randomUUID(),expectedRevision:2,copy:{...copy,texts:["Уход и запись на сайте."]}})).toMatchObject({status:"draft",revision:3});
    const audit=await pool.query("SELECT count(*)::int count FROM audit_events WHERE owner_id=$1 AND kind='campaign_draft_approved' AND details->>'draftId'=$2",[ownerA,input.id]);
    expect(audit.rows[0].count).toBe(1);
  });
  it("отклоняет повтор операции с другими данными и второй черновик бюджета", async () => {
    const input=await draftInput(); await saveDraft(pool,ownerA,input);
    await expect(saveDraft(pool,ownerA,{...input,copy:{...copy,titles:["Другие данные"]}})).rejects.toMatchObject({status:409});
    await expect(saveDraft(pool,ownerA,{...input,id:randomUUID(),operationId:randomUUID()})).rejects.toMatchObject({status:409});
  });
  it("запрещает плохие материалы и изменение закрытого бюджета", async () => {
    const input=await draftInput();
    await expect(saveDraft(pool,ownerA,{...input,copy:{...copy,href:"javascript:alert(1)"}})).rejects.toThrow();
    expect((await listDrafts(pool,ownerA)).some(row=>row.id===input.id)).toBe(false);
    await saveDraft(pool,ownerA,input);
    await pool.query("UPDATE budget_plans SET status='closed' WHERE id=$1",[input.planId]);
    await expect(saveDraft(pool,ownerA,{...input,expectedRevision:1,operationId:randomUUID()})).rejects.toMatchObject({status:409});
    await expect(approveDraft(pool,ownerA,{id:input.id,operationId:randomUUID(),expectedRevision:1})).rejects.toMatchObject({status:409});
  });
  it("сама база не позволяет привязать черновик к чужому бюджету", async () => {
    const input=await draftInput();
    const plan=await pool.query("SELECT business_id FROM budget_plans WHERE id=$1",[input.planId]);
    await expect(pool.query("INSERT INTO campaign_drafts(id,plan_id,business_id,owner_id,copy,last_operation_id) VALUES($1,$2,$3,$4,$5,$6)",[input.id,input.planId,plan.rows[0].business_id,ownerB,JSON.stringify(copy),input.operationId])).rejects.toMatchObject({code:"23503"});
  });
});
