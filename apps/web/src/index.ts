import { app } from './app';
import { runBackup } from './backup';
import { runDocumentAiReads } from './documents/ai';
import { runDriveBackups } from './drive/drive-backup';
import { receiveEmail } from './email';
import { errorSummary } from './log';
import {
  runDocumentMatching,
  runTemplateSplits,
  runMaintenance,
  runRates,
  runRecurrenceDetection,
} from './maintenance';
import { createGateway, isProtocolPath } from './mcp/gateway';
import { withReadReplicas } from './read-replica';
import { runMonthlySummaries } from './summary/send';
import type { Bindings } from './types';

/**
 * Hodinový cron obnovuje kurzy a přečte pár dokladů zařazených ke čtení přes AI. Každý jiný (noční `30 1 * * *` a dočasný jednorázový rozvrh pro
 * dohnání zmeškané noci, docs/backup.md) spustí noční běh: záloha do R2, týdenní záloha rodin na Disk,
 * údržba, detekce pravidelných plateb, párování dokladů, měsíční souhrn. Musí sedět s wrangler.jsonc.
 */
const HOURLY = '20 * * * *';

export default {
  fetch: withReadReplicas(createGateway(app.fetch), isProtocolPath),
  async email(message, env) {
    await receiveEmail(message, env);
  },
  async scheduled(controller, env, ctx) {
    const rates = () => runRates(env).then((r) => console.log('rates done', JSON.stringify(r)));
    if (controller.cron === HOURLY) {
      ctx.waitUntil(rates().catch((err) => console.error('rates failed', errorSummary(err))));
      ctx.waitUntil(
        runDocumentAiReads(env)
          .then((r) => console.log('document ai done', JSON.stringify(r)))
          .catch((err) => console.error('document ai failed', errorSummary(err))),
      );
      return;
    }
    ctx.waitUntil(
      runBackup(env)
        .then((r) => console.log('backup done', r.date, Object.keys(r.tables).length))
        .catch((err) => console.error('backup failed', errorSummary(err)))
        .then(() =>
          runDriveBackups(env)
            .then((r) => console.log('drive backups done', JSON.stringify(r)))
            .catch((err) => console.error('drive backups failed', errorSummary(err))),
        )
        .then(() => runMaintenance(env))
        .then((r) => console.log('maintenance done', JSON.stringify(r)))
        .then(() =>
          runRecurrenceDetection(env)
            .then((r) => console.log('recurrence done', JSON.stringify(r)))
            .catch((err) => console.error('recurrence failed', errorSummary(err))),
        )
        .then(() =>
          runTemplateSplits(env)
            .then((r) => console.log('template splits done', JSON.stringify(r)))
            .catch((err) => console.error('template splits failed', errorSummary(err))),
        )
        .then(() =>
          runDocumentMatching(env)
            .then((r) => console.log('document matching done', JSON.stringify(r)))
            .catch((err) => console.error('document matching failed', errorSummary(err))),
        )
        .then(() =>
          runMonthlySummaries(env)
            .then((r) => console.log('monthly summary done', JSON.stringify(r)))
            .catch((err) => console.error('monthly summary failed', errorSummary(err))),
        )
        .then(rates)
        .catch((err) => console.error('nightly failed', errorSummary(err))),
    );
  },
} satisfies ExportedHandler<Bindings>;
