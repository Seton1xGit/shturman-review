import { CustomerAttributionEvidence } from "./server/analytics/customer-attribution-evidence";
import { CustomerAttributionDays } from "./server/analytics/customer-attribution-days";
import { CustomerAttribution, recoverFailedAttributionChecks } from "./server/analytics/customer-attribution";
import { getPool } from "./server/db";
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { metrikaConfiguration } from "./server/connections/metrika";
import { directConfiguration } from "./server/connections/direct";
import { runWorker } from "./server/jobs/worker-loop";
import { createWorkerPool } from "./server/jobs/worker-pool";

import { CustomerAttributionSourceChecks } from "./server/analytics/customer-attribution-source-checks";
const sourcePool = getPool(), pool = createWorkerPool(sourcePool), stopping = new AbortController();
const metrika = metrikaConfiguration(), attribution = metrika ? new CustomerAttribution(pool, metrika.encryptionKey) : null;
const attributionDays = metrika ? new CustomerAttributionDays(pool, metrika.encryptionKey) : null;
const attributionEvidence = metrika ? new CustomerAttributionEvidence(pool, metrika.encryptionKey) : null;
const attributionSourceChecks = metrika ? new CustomerAttributionSourceChecks(pool, metrika.encryptionKey) : null;
let nextAttributionSchedule = 0;
process.once("SIGTERM", () => stopping.abort());
process.once("SIGINT", () => stopping.abort());
try {
  await runWorker(pool, directConfiguration(), fetch, {
    metrikaConfig: metrika,
    signal: stopping.signal,
    heartbeat: async () => {
      await writeFile(join(tmpdir(), "shturman-worker-heartbeat"), new Date().toISOString());
      if (!stopping.signal.aborted && Date.now() >= nextAttributionSchedule) {
        nextAttributionSchedule = Date.now() + 30000;
        try { await recoverFailedAttributionChecks(pool, 4); if (attribution) await attribution.schedule(4); if (attributionDays) await attributionDays.schedule(4); if (attributionEvidence) await attributionEvidence.schedule(4); if (attributionSourceChecks) await attributionSourceChecks.schedule(4); } catch { if (!stopping.signal.aborted) console.log("Не удалось назначить проверку обработки оплат; повторим автоматически."); }
      }
    },
  });
} finally { await pool.end(); await sourcePool.end(); }
