import { app } from './app';
import { runBackup } from './backup';
import { receiveEmail } from './email';
import { runMaintenance, runRates } from './maintenance';
import { createGateway } from './mcp/gateway';
import type { Bindings } from './types';

/** Noční cron (záloha a údržba); ostatní běhy jen obnovují kurzy. Musí sedět s wrangler.jsonc. */
const NIGHTLY = '30 1 * * *';

export default {
  fetch: createGateway(app.fetch),
  async email(message, env) {
    await receiveEmail(message, env);
  },
  async scheduled(controller, env, ctx) {
    const rates = () => runRates(env).then((r) => console.log('rates done', JSON.stringify(r)));
    if (controller.cron !== NIGHTLY) {
      ctx.waitUntil(rates());
      return;
    }
    ctx.waitUntil(
      runBackup(env)
        .then((r) => console.log('backup done', r.date, Object.keys(r.tables).length))
        .then(() => runMaintenance(env))
        .then((r) => console.log('maintenance done', JSON.stringify(r)))
        .then(rates),
    );
  },
} satisfies ExportedHandler<Bindings>;
