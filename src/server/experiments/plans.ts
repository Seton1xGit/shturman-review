import { createHash, randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { transaction } from "../db";
import { DomainError } from "../errors";
import { recordEvent } from "../businesses/store";
import { readExperimentPublication } from "../campaigns/publications";
import { responsiveAdRequest } from "../campaigns/responsive-ad";
import type { DraftCopy } from "../campaigns/drafts";

const identifier = z.uuid().transform(value => value.toLowerCase());
const command = z.object({
  operationId: identifier, publicationId: identifier, changedField: z.enum(["title", "text"]),
  replacement: z.string().trim().min(1).max(81), hypothesis: z.string().trim().min(10).max(500),
  minimumImprovementBasisPoints: z.number().int().min(1).max(10000),
  analysisOn: z.iso.date().refine(value => value >= "2000-01-01"),
}).strict();
type Row = {
  id: string; owner_id: string; business_id: string; plan_id: string; publication_id: string;
  publication_source_hash: string; operation_id: string; request_hash: string; hypothesis: string;
  changed_field: "title" | "text"; replacement: string; baseline_copy: DraftCopy; candidate_copy: DraftCopy;
  minimum_improvement_basis_points: number; analysis_on: string; created_at: Date;
};
const columns = "*,to_char(analysis_on,'YYYY-MM-DD') AS analysis_on";

export class ExperimentPlans {
  constructor(private readonly pool: Pool) {}

  private async view(db: PoolClient, row: Row) {
    const publication = await readExperimentPublication(db, row.owner_id, row.publication_id);
    return {
      id: row.id, businessId: row.business_id, planId: row.plan_id, publicationId: row.publication_id,
      operationId: row.operation_id, hypothesis: row.hypothesis, changedField: row.changed_field,
      baseline: row.baseline_copy, candidate: row.candidate_copy, analysisOn: row.analysis_on,
      minimumImprovementBasisPoints: row.minimum_improvement_basis_points,
      primaryMetric: "confirmed_first_paid_customers" as const, sampleBasisPoints: [5000, 5000] as const,
      state: "planned" as const, sourceCurrent: publication.state === "prepared",
      canSpend: false as const, dispatchAllowed: false as const, providerStarted: false as const,
      conclusion: null, createdAt: row.created_at.toISOString(),
    };
  }

  async read(owner: string, business: string, id: string) {
    z.uuid().parse(business); z.uuid().parse(id);
    return transaction(this.pool, async db => {
      await db.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");
      const row = (await db.query<Row>(`SELECT ${columns} FROM advertising_experiment_plans WHERE id=$1 AND business_id=$2 AND owner_id=$3`, [id, business, owner])).rows[0];
      if (!row) throw new DomainError("План проверки не найден.", 404);
      return this.view(db, row);
    });
  }

  async register(owner: string, businessInput: string, input: unknown) {
    const business = z.uuid().parse(businessInput).toLowerCase();
    const value = command.parse(input);
    const hash = createHash("sha256").update(JSON.stringify(["experiment-plan:v1", owner, business,
      value.publicationId, value.changedField, value.replacement, value.hypothesis,
      value.minimumImprovementBasisPoints, value.analysisOn])).digest("hex");
    return transaction(this.pool, async db => {
      if (!(await db.query('SELECT id FROM "user" WHERE id=$1 FOR KEY SHARE', [owner])).rowCount ||
        !(await db.query("SELECT id FROM businesses WHERE id=$1 AND owner_id=$2 FOR SHARE", [business, owner])).rowCount)
        throw new DomainError("Бизнес не найден.", 404);
      await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [`experiment-plan:${owner}:${business}:${value.operationId}`]);
      const replay = (await db.query<Row>(`SELECT ${columns} FROM advertising_experiment_plans WHERE owner_id=$1 AND business_id=$2 AND operation_id=$3`, [owner, business, value.operationId])).rows[0];
      if (replay) {
        if (replay.request_hash !== hash) throw new DomainError("Этот номер сохранения уже использован для другого плана.", 409);
        return this.view(db, replay);
      }
      const parent = (await db.query<{ plan_id: string; draft_id: string; source_hash: string }>(
        "SELECT plan_id,draft_id,source_hash FROM campaign_publications WHERE id=$1 AND owner_id=$2 AND business_id=$3", [value.publicationId, owner, business])).rows[0];
      if (!parent) throw new DomainError("Подготовка рекламы не найдена.", 404);
      if (!(await db.query("SELECT id FROM budget_plans WHERE id=$1 AND business_id=$2 AND owner_id=$3 FOR SHARE", [parent.plan_id, business, owner])).rowCount)
        throw new DomainError("Бюджет не найден.", 404);
      await db.query("SELECT id FROM campaign_drafts WHERE id=$1 AND owner_id=$2 FOR SHARE", [parent.draft_id, owner]);
      await db.query("SELECT id FROM direct_connections WHERE owner_id=$1 FOR SHARE", [owner]);
      const publication = await readExperimentPublication(db, owner, value.publicationId);
      if (publication.state !== "prepared") throw new DomainError("Исходная реклама изменилась. Подготовьте проверку заново.", 409);
      if (value.analysisOn < publication.snapshot.budget.endsOn || value.analysisOn < new Date().toISOString().slice(0, 10))
        throw new DomainError("Назначьте анализ после завершения рекламного периода.", 400);
      const baseline = publication.snapshot.draft.copy;
      const titles = [...baseline.titles], texts = [...baseline.texts];
      if (value.changedField === "title") titles[0] = value.replacement;
      else texts[0] = value.replacement;
      const material = responsiveAdRequest({ groupId: 1, titles, texts, href: baseline.href }).Ads[0]!.ResponsiveAd;
      const candidate: DraftCopy = { titles: material.Titles, texts: material.Texts, href: material.Href };
      if (value.replacement === (value.changedField === "title" ? baseline.titles[0] : baseline.texts[0])) throw new DomainError("Для проверки измените один заголовок или текст.", 400);
      const id = randomUUID();
      const row = (await db.query<Row>(`INSERT INTO advertising_experiment_plans(id,owner_id,business_id,plan_id,publication_id,publication_source_hash,operation_id,request_hash,hypothesis,changed_field,replacement,baseline_copy,candidate_copy,minimum_improvement_basis_points,analysis_on)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) RETURNING ${columns}`,
      [id, owner, business, parent.plan_id, publication.id, parent.source_hash, value.operationId, hash, value.hypothesis, value.changedField,
        value.replacement, JSON.stringify(baseline), JSON.stringify(candidate), value.minimumImprovementBasisPoints, value.analysisOn])).rows[0]!;
      await recordEvent(db, owner, business, `experiment-plan:${id}`, "advertising_experiment_planned",
        "Сохранён план сравнения двух вариантов объявления. Проверка в Яндексе ещё не запущена; деньги не расходуются.",
        { experimentPlanId: id, publicationId: publication.id, changedField: value.changedField, analysisOn: value.analysisOn, minimumImprovementBasisPoints: value.minimumImprovementBasisPoints });
      return this.view(db, row);
    });
  }
}
