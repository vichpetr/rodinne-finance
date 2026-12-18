import { proposeApproved } from '../mcp/approved-changes';
import { ToolError } from '../mcp/tools';
import { normAccount } from '../rules';
import type { TenantScope } from '../tenancy';
import { listTemplates, type Template } from './domain';
import { splitPresentSql } from './sql';

/** Automatika se dívá jen na nedávné platby; starší rozdělí vlastník ručně. */
export const AUTO_WINDOW_DAYS = 60;
/** Nejvýš tolik nových návrhů na rodinu a běh. */
export const AUTO_LIMIT = 20;

/** Velikost stránky kandidátů. */
const PAGE = 500;

export type AutoRun = { proposed: string[]; skipped: number };

const ruled = (t: Template) => !t.archived && (t.match_account !== null || t.match_vs !== null);

/**
 * Navrhne rozpad podle šablony u nedávných nerozdělených plateb, které sedí na pravidlo šablony (protiúčet a/nebo
 * VS, měna, platnost). Každý pohyb dostane vlastní neměnný návrh ke schválení (sada bez autora); nic se neuloží
 * bez výslovného schválení vlastníkem a pohyb s návrhem se podruhé nenavrhuje. Pohyb, který na víc šablon sedí,
 * se nenavrhne vůbec (nejednoznačné).
 */
export async function proposeTemplateSplits(scope: TenantScope, today: string): Promise<AutoRun> {
  const run: AutoRun = { proposed: [], skipped: 0 };
  const templates = (await listTemplates(scope)).filter(ruled);
  if (!templates.length) return run;
  const since = new Date(Date.parse(`${today}T00:00:00Z`) - AUTO_WINDOW_DAYS * 86400000)
    .toISOString()
    .slice(0, 10);
  type Candidate = {
    id: string;
    booked_at: string;
    currency: string;
    counterparty_account: string | null;
    vs: string | null;
  };
  // Stránkuje se podle (booked_at, id), aby nesedící platby na začátku okna nezakryly sedící platby za nimi.
  const page = (after: Candidate | null) =>
    scope
      .prepare(
        `SELECT t.id, t.booked_at, t.currency, t.counterparty_account, t.vs FROM transactions t
         WHERE t.tenant_id = ?1 AND substr(t.booked_at, 1, 10) BETWEEN ?2 AND ?3
          AND (?4 IS NULL OR t.booked_at > ?4 OR (t.booked_at = ?4 AND t.id > ?5))
          AND NOT ${splitPresentSql('t')}
          AND NOT EXISTS (SELECT 1 FROM split_rule_proposals p WHERE p.tenant_id = t.tenant_id AND p.transaction_id = t.id)
          AND (t.vs IS NOT NULL OR t.counterparty_account IS NOT NULL)
         ORDER BY t.booked_at, t.id LIMIT ${PAGE}`,
        since,
        today,
        after?.booked_at ?? null,
        after?.id ?? null,
      )
      .all<Candidate>();
  let last: Candidate | null = null;
  for (;;) {
    const candidates = await page(last);
    if (!candidates.results.length) break;
    last = candidates.results[candidates.results.length - 1]!;
    for (const tx of candidates.results) {
      if (run.proposed.length >= AUTO_LIMIT) return run;
      await consider(tx);
    }
    if (candidates.results.length < PAGE) break;
  }
  return run;

  async function consider(tx: Candidate) {
    const day = tx.booked_at.slice(0, 10),
      vs = tx.vs?.trim().replace(/^0+/, '') || null,
      account = tx.counterparty_account ? normAccount(tx.counterparty_account) : null;
    const matching = templates.filter(
      (t) =>
        t.currency === tx.currency &&
        (!t.valid_from || day >= t.valid_from) &&
        (!t.valid_to || day <= t.valid_to) &&
        (t.match_vs === null || t.match_vs === vs) &&
        (t.match_account === null || t.match_account === account),
    );
    if (matching.length !== 1) {
      if (matching.length) run.skipped++;
      return;
    }
    const template = matching[0]!;
    const claim = await scope
      .prepare(
        `INSERT INTO split_rule_proposals (tenant_id, transaction_id, template_id) VALUES (?1, ?2, ?3)
         ON CONFLICT DO NOTHING`,
        tx.id,
        template.id,
      )
      .run();
    if (!claim.meta.changes) return;
    let id: string;
    try {
      id = await proposeApproved(
        scope,
        // Bez autora: návrh vytvořila automatika, schvaluje ho až vlastník (Ke schválení zobrazuje jen sady ui/mcp).
        null,
        {
          reason: `Rozpad podle šablony „${template.name}“ (automatický návrh podle pravidla šablony)`,
          operations: [
            { kind: 'split_transaction', transactionId: tx.id, templateId: template.id },
          ],
        },
        'ui',
      );
    } catch (error) {
      // Návrh nevznikl (pohyb teď nejde rozdělit, např. nemá typ); zkusí se další noc.
      await scope
        .prepare(
          'DELETE FROM split_rule_proposals WHERE tenant_id = ?1 AND transaction_id = ?2 AND change_set_id IS NULL',
          tx.id,
        )
        .run();
      if (!(error instanceof ToolError)) throw error;
      run.skipped++;
      return;
    }
    // Návrh už existuje: záznam pohybu zůstává, i kdyby se nepodařilo doplnit ID sady.
    run.proposed.push(id);
    await scope
      .prepare(
        'UPDATE split_rule_proposals SET change_set_id = ?3 WHERE tenant_id = ?1 AND transaction_id = ?2',
        tx.id,
        id,
      )
      .run();
  }
}
