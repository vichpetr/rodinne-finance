import { Hono } from 'hono';
import { setFlash } from './flash';
import { button, infoTip } from './ui';
import { escape, tenantPage } from './layout';
import { PAGE_SIZE, pageNumber, pager } from './listing';
import {
  decideSuggestion,
  isLearningRace,
  LEARNING_DIRECTION_ERROR,
  LearningError,
  type Suggestion,
} from './rule-learning';
import { RULE_PERSON_ERROR, RuleError } from './rules';
import { categoryOptions, personOptions } from './transactions';
import type { AppEnv } from './types';

const STATUS = { pending: 'K potvrzení', accepted: 'Přijato', rejected: 'Odmítnuto' };
const LABELS: Record<string, string> = {
  accountId: 'Účet',
  direction: 'Směr',
  counterpartyAccount: 'Protiúčet',
  counterpartyExact: 'Přesná protistrana',
  counterparty: 'Protistrana obsahuje',
  keyword: 'Text obsahuje',
  vs: 'Variabilní symbol',
  categoryId: 'Kategorie',
  personId: 'Osoba (starší návrh, nelze potvrdit)',
  type: 'Typ',
  recurrence: 'Pravidelnost',
};
const VALUES: Record<string, string> = {
  in: 'příjem',
  out: 'výdaj',
  income: 'příjem',
  expense: 'výdaj',
  internal_transfer: 'vlastní převod',
  investment: 'investice',
  extraordinary: 'mimořádné',
  tenant_transfer: 'převod mezi rodinami',
  one_off: 'jednorázově',
  monthly: 'měsíčně',
  quarterly: 'čtvrtletně',
  yearly: 'ročně',
  irregular: 'nepravidelně',
};

export function learningRoutes() {
  const app = new Hono<AppEnv>();
  app.get('/navrhy', async (c) => {
    const tenant = c.get('tenant');
    tenant.require('transactions', 'read');
    const base = `/t/${encodeURIComponent(tenant.tenantId)}/pravidla/navrhy`;
    const pageNo = pageNumber(c.req.query('strana'));
    const [suggestions, total, accounts, categories, persons] = await Promise.all([
      tenant
        .prepare(
          `SELECT id, conditions, actions, origin_transaction_id, confirmations, status, rule_id, evidence
        FROM rule_suggestions WHERE tenant_id = ?1 ORDER BY status <> 'pending', created_at DESC, id LIMIT ?2 OFFSET ?3`,
          PAGE_SIZE,
          (pageNo - 1) * PAGE_SIZE,
        )
        .all<Suggestion>(),
      tenant
        .prepare('SELECT count(*) AS n FROM rule_suggestions WHERE tenant_id = ?1')
        .first<{ n: number }>(),
      tenant
        .prepare('SELECT id, name FROM accounts WHERE tenant_id = ?1')
        .all<{ id: string; name: string }>(),
      categoryOptions(tenant),
      personOptions(tenant),
    ]);
    const names: Record<string, Map<string, string>> = {
      accountId: new Map(accounts.results.map((a) => [a.id, a.name])),
      categoryId: new Map(categories.map((a) => [a.id, a.label])),
      personId: new Map(persons.map((a) => [a.id, a.name])),
    };
    const definition = (json: string) => {
      const value: unknown = JSON.parse(json);
      if (!value || typeof value !== 'object' || Array.isArray(value))
        return 'Neplatný starší návrh';
      return Object.entries(value)
        .map(
          ([key, val]) =>
            `${escape(Object.hasOwn(LABELS, key) ? LABELS[key]! : key)}: ${escape((Object.hasOwn(names, key) ? names[key]?.get(String(val)) : undefined) ?? (Object.hasOwn(VALUES, String(val)) ? VALUES[String(val)]! : String(val)))}`,
        )
        .join('<br>');
    };
    const canWrite = tenant.can('transactions', 'write');
    const rows = suggestions.results
      .map((s) => {
        const actions =
          s.status === 'pending' && canWrite
            ? `<div class="actions">${s.confirmations > 0 ? `<form method="post" action="${base}/${encodeURIComponent(s.id)}/potvrdit" class="inline">${button('Potvrdit pravidlo', { icon: 'check' })}</form>` : ''}
           <form method="post" action="${base}/${encodeURIComponent(s.id)}/odmitnout" class="inline">${button('Odmítnout', { variant: 'reject', icon: 'close' })}</form></div>`
            : '';
        const legacy =
          s.evidence === '[]' && s.confirmations > 0
            ? '<div class="muted">Starší návrh; pro automatické potvrzení se započítá jen doložený původní pohyb.</div>'
            : '';
        return `<tr><td>${definition(s.conditions)}</td><td>${definition(s.actions)}</td><td>${s.confirmations}${legacy}</td><td>${STATUS[s.status]}${actions}</td></tr>`;
      })
      .join('');
    return c.html(
      await tenantPage(
        c,
        'Návrhy pravidel',
        `<p><a href="/t/${encodeURIComponent(tenant.tenantId)}/pohyby">← Pohyby</a></p><h1>Návrhy pravidel ${infoTip('navrhy', 'Oprava zařazení vytvoří návrh. Dvě shodné opravy různých pohybů jej potvrdí automaticky. Protichůdné návrhy zůstávají k ručnímu potvrzení. Pravidlo se použije na budoucí nezařazené pohyby.', 'Jak vznikají návrhy pravidel')}</h1>` +
          (rows
            ? `<div class="table-wrap"><table><thead><tr><th>Podmínky</th><th>Zařazení</th><th>Potvrzení</th><th>Stav</th></tr></thead><tbody>${rows}</tbody></table></div>`
            : '<p class="muted">Zatím nejsou žádné návrhy.</p>') +
          pager(base, {}, pageNo, total?.n ?? 0),
      ),
    );
  });
  for (const [action, accept] of [
    ['potvrdit', true],
    ['odmitnout', false],
  ] as const) {
    app.post(`/navrhy/:id/${action}`, async (c) => {
      const tenant = c.get('tenant');
      tenant.require('transactions', 'write');
      try {
        await decideSuggestion(tenant, c.req.param('id'), c.get('user').id, accept);
      } catch (error) {
        if (
          (error instanceof RuleError && error.message === RULE_PERSON_ERROR) ||
          (error instanceof LearningError && error.message === LEARNING_DIRECTION_ERROR)
        )
          return c.text(error.message, 409);
        if (error instanceof LearningError || error instanceof RuleError || isLearningRace(error))
          return c.text(
            'Návrh už nelze zpracovat. Obnov stránku a zkontroluj jeho aktuální stav a zařazení.',
            409,
          );
        throw error;
      }
      setFlash(c, accept ? 'suggestion_confirmed' : 'suggestion_rejected');
      return c.redirect(`/t/${encodeURIComponent(tenant.tenantId)}/pravidla/navrhy`, 303);
    });
  }
  return app;
}
