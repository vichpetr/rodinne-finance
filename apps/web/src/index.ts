import { app } from './app';
import { runBackup } from './backup';
import type { Bindings } from './types';

export default {
  fetch: app.fetch,
  async scheduled(_controller, env, ctx) {
    ctx.waitUntil(
      runBackup(env).then((r) => console.log('backup done', r.date, Object.keys(r.tables).length)),
    );
  },
} satisfies ExportedHandler<Bindings>;
