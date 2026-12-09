import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { migrate } from "../src/server/migrations";
import { createBudget, createBusiness } from "../src/server/businesses/store";
import { BusinessAcquisitionSettings } from "../src/server/businesses/acquisition-settings";

let pool:Pool;const owners:string[]=[];
beforeAll(async()=>{
  const url=process.env.TEST_DATABASE_URL;
  if(!url||!new URL(url).pathname.endsWith("_test")||url===process.env.DATABASE_URL)throw Error("Separate database required");
  pool=new Pool({connectionString:url,max:6});await migrate(pool,process.env.AUTH_SECRET??"");
},120000);
afterEach(async()=>{await pool.query('DELETE FROM "user" WHERE id=ANY($1::text[])',[owners.splice(0)]);});
afterAll(async()=>{await pool?.end();});
async function fixture(){
  const owner=randomUUID(),business=randomUUID();owners.push(owner);
  await pool.query('INSERT INTO "user"(id,name,email,"emailVerified","createdAt","updatedAt") VALUES($1,\'Acquisition fixture\',$2,false,now(),now())',[owner,`${owner}@example.test`]);
  await createBusiness(pool,owner,{id:business,name:"Салон",services:"Маникюр и уход",city:"Город",website:"https://example.test",offer:"Запись на удобное время"});
  const service=new BusinessAcquisitionSettings(pool),command=(amountRubles:string|null,expectedRevision=0,operationId=randomUUID())=>({amountRubles,expectedRevision,operationId});
  return{owner,business,service,command};
}
it("отсутствие значения читается без записи и без придуманной цены",async()=>{
  const f=await fixture();
  expect(await f.service.read(f.owner,f.business)).toEqual({businessId:f.business,revision:0,versionId:null,maximumAcquisitionKopecks:null,amountRubles:null,changedAt:null,currency:"RUB"});
  expect((await pool.query("SELECT count(*) FROM business_acquisition_setting_versions WHERE business_id=$1",[f.business])).rows[0].count).toBe("0");
});
it.each([{amount:"0.01",kopecks:"1"},{amount:"1500,50",kopecks:"150050"},{amount:"90071992547409.93",kopecks:"9007199254740993"},{amount:"92233720368547758.07",kopecks:"9223372036854775807"}])("сохраняет точную сумму $amount",async({amount,kopecks})=>{
  const f=await fixture(),saved=await f.service.save(f.owner,f.business,f.command(amount));
  expect(saved.current).toMatchObject({revision:1,maximumAcquisitionKopecks:kopecks});
  expect(await f.service.read(f.owner,f.business)).toEqual(saved.current);
});
it.each([{amount:"0"},{amount:"-1"},{amount:"1.001"},{amount:"1e3"},{amount:"1 500"},{amount:""},{amount:"NaN"},{amount:"92233720368547758.08"}])("отвергает сумму $amount без записей",async({amount})=>{
  const f=await fixture();await expect(f.service.save(f.owner,f.business,f.command(amount))).rejects.toThrow();
  expect((await f.service.read(f.owner,f.business)).revision).toBe(0);
});
it("снятие создаёт историю, повтор старой команды возвращает текущее значение",async()=>{
  const f=await fixture(),first=f.command("1500.50"),one=await f.service.save(f.owner,f.business,first);
  const clear=await f.service.save(f.owner,f.business,f.command(null,1));
  expect(clear.current).toMatchObject({revision:2,maximumAcquisitionKopecks:null,amountRubles:null});
  expect(await f.service.save(f.owner,f.business,first)).toEqual({current:clear.current,appliedRevision:one.appliedRevision,operationId:first.operationId});
  expect((await pool.query("SELECT count(*) FROM business_acquisition_setting_versions WHERE business_id=$1",[f.business])).rows[0].count).toBe("2");
});
it("повтор с тем же смыслом не дублирует запись, изменённый номер команды конфликтует",async()=>{
  const f=await fixture(),command=f.command("1500");const a=await f.service.save(f.owner,f.business,command);
  expect(await f.service.save(f.owner,f.business,{...command,amountRubles:"1500,00"})).toEqual(a);
  await expect(f.service.save(f.owner,f.business,{...command,amountRubles:"1501"})).rejects.toMatchObject({status:409});
  expect((await pool.query("SELECT count(*) FROM audit_events WHERE business_id=$1 AND kind='business_acquisition_setting_changed'",[f.business])).rows[0].count).toBe("1");
});
it("две вкладки не перезаписывают друг друга",async()=>{
  const f=await fixture();const results=await Promise.allSettled([f.service.save(f.owner,f.business,f.command("1000")),f.service.save(f.owner,f.business,f.command("2000"))]);
  expect(results.filter(x=>x.status==="fulfilled")).toHaveLength(1);
  const failure=results.find(x=>x.status==="rejected");expect(failure?.status==="rejected"&&failure.reason).toMatchObject({status:409});
  expect((await f.service.read(f.owner,f.business)).revision).toBe(1);
});
it("одновременный повтор возвращает одну запись и одну историю",async()=>{
  const f=await fixture(),command=f.command("1000");
  const [a,b]=await Promise.all([f.service.save(f.owner,f.business,command),f.service.save(f.owner,f.business,command)]);expect(a).toEqual(b);
  expect((await pool.query("SELECT count(*) FROM audit_events WHERE business_id=$1 AND kind='business_acquisition_setting_changed'",[f.business])).rows[0].count).toBe("1");
});
it("чужой владелец не читает и не меняет ориентир",async()=>{
  const a=await fixture(),b=await fixture();await a.service.save(a.owner,a.business,a.command("1500"));
  await expect(a.service.read(b.owner,a.business)).rejects.toMatchObject({status:404});
  await expect(a.service.save(b.owner,a.business,a.command("2000"))).rejects.toMatchObject({status:404});
  expect((await a.service.read(a.owner,a.business)).amountRubles).toBe("1500.00");
});
it("ориентир не меняет деньги, сайт, аналитику или фоновые задачи",async()=>{
  const f=await fixture();await createBudget(pool,f.owner,f.business,{id:randomUUID(),amountRubles:"5000",startsOn:"2030-01-01",endsOn:"2030-01-07"});
  const snapshot=async()=>({business:(await pool.query("SELECT row_to_json(b) value FROM businesses b WHERE id=$1",[f.business])).rows,
    budgets:(await pool.query("SELECT row_to_json(b) value FROM budget_plans b WHERE business_id=$1",[f.business])).rows,
    jobs:(await pool.query("SELECT row_to_json(j) value FROM jobs j WHERE owner_id=$1 ORDER BY id",[f.owner])).rows});
  const before=await snapshot();await f.service.save(f.owner,f.business,f.command("1000"));expect(await snapshot()).toEqual(before);
});
it("история неизменяема, пропущенная ревизия и отсутствие аудита отвергаются SQL",async()=>{
  const f=await fixture(),one=await f.service.save(f.owner,f.business,f.command("1000"));
  await expect(pool.query("UPDATE business_acquisition_setting_versions SET maximum_acquisition_kopecks=1 WHERE id=$1",[one.current.versionId])).rejects.toThrow("immutable");
  await expect(pool.query("DELETE FROM business_acquisition_setting_versions WHERE id=$1",[one.current.versionId])).rejects.toThrow("immutable");
  await expect(pool.query("INSERT INTO business_acquisition_setting_versions(id,owner_id,business_id,revision,previous_version_id,operation_id,request_hash) VALUES($1,$2,$3,3,$4,$5,$6)",
    [randomUUID(),f.owner,f.business,one.current.versionId,randomUUID(),"0".repeat(64)])).rejects.toThrow("exact previous revision");
  await expect(pool.query("INSERT INTO business_acquisition_setting_versions(id,owner_id,business_id,revision,previous_version_id,operation_id,request_hash) VALUES($1,$2,$3,2,$4,$5,$6)",
    [randomUUID(),f.owner,f.business,one.current.versionId,randomUUID(),"0".repeat(64)])).rejects.toThrow("own audit record");
  expect((await f.service.read(f.owner,f.business)).revision).toBe(1);
});
it("настоящая ошибка аудита отменяет значение, после удаления условия повтор работает",async()=>{
  const f=await fixture(),command=f.command("1000"),name=`fail_acquisition_${randomUUID().replaceAll("-","")}`;
  await pool.query(`CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'fixture audit failure'; END; $$`);
  await pool.query(`CREATE TRIGGER ${name} BEFORE INSERT ON audit_events FOR EACH ROW WHEN(NEW.owner_id='${f.owner}') EXECUTE FUNCTION ${name}()`);
  try{
    await expect(f.service.save(f.owner,f.business,command)).rejects.toThrow("fixture audit failure");
    expect((await f.service.read(f.owner,f.business)).revision).toBe(0);
    expect((await pool.query("SELECT count(*) FROM business_acquisition_setting_versions WHERE business_id=$1",[f.business])).rows[0].count).toBe("0");
  }finally{await pool.query(`DROP TRIGGER ${name} ON audit_events`);await pool.query(`DROP FUNCTION ${name}()`);}
  expect((await f.service.save(f.owner,f.business,command)).current.revision).toBe(1);
});
it("сохранение ориентира и бюджета одного бизнеса совместимо при конкуренции",async()=>{
  const f=await fixture(),budgetId=randomUUID();
  const [saved,plan]=await Promise.all([f.service.save(f.owner,f.business,f.command("1000")),
    createBudget(pool,f.owner,f.business,{id:budgetId,amountRubles:"5000",startsOn:"2030-01-01",endsOn:"2030-01-07"})]);
  expect(saved.current).toMatchObject({revision:1,amountRubles:"1000.00"});expect(plan).toBe(budgetId);
  expect((await pool.query("SELECT limit_kopecks,reserved_kopecks,settled_kopecks FROM budget_plans WHERE id=$1",[budgetId])).rows[0]).toEqual({limit_kopecks:"500000",reserved_kopecks:"0",settled_kopecks:"0"});
});
