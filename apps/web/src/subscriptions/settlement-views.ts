import { investmentMoney } from '../investments/money';
import { escape, formatDate } from '../layout';
import { INTERVAL_LABELS } from '../recurrence/routes';
import type { TenantScope } from '../tenancy';
import { button } from '../ui';
import { priceAt } from './schedule';
import type { IncomingCandidate, MonthLine } from './settlement';
import type { Debt, ParticipantSettlement, SubscriptionSettlement } from './settlement-read';

const money = (amount: number, currency: string) => escape(investmentMoney(amount, currency));

export async function personNames(scope: TenantScope): Promise<Map<string, string>> {
  const rows = await scope
    .prepare('SELECT id, name FROM persons WHERE tenant_id = ?1')
    .all<{ id: string; name: string }>();
  return new Map(rows.results.map((r) => [r.id, r.name]));
}

export function balanceText(balance: number, currency: string): string {
  if (balance > 0) return `dluží ${money(balance, currency)}`;
  if (balance < 0) return `přeplatek ${money(-balance, currency)}`;
  return 'vyrovnáno';
}

export function shareText(p: ParticipantSettlement, s: SubscriptionSettlement, today: string) {
  const r = p.row;
  if (r.share_numerator !== null) {
    const price = priceAt(s.terms.prices, today);
    return `${r.share_numerator}/${r.share_denominator}${price ? ` <span class="muted">z ceny ${money(price.amount, price.currency)}</span>` : ''}`;
  }
  return money(r.share_amount!, r.currency!);
}

const balances = (p: ParticipantSettlement) =>
  p.payer
    ? '<span class="muted">plátce, nic nedluží</span>'
    : p.balances.length
      ? p.balances
          .map(
            (b) =>
              `<div${b.balance > 0 ? ' class="error-text"' : ''}>${escape(b.currency)}: podíly ${money(b.owed, b.currency)}, zaplaceno ${money(b.paid, b.currency)}, ${balanceText(b.balance, b.currency)}</div>`,
          )
          .join('')
      : '<span class="muted">zatím nic splatného</span>';

/**
 * Vyúčtování účastníků v detailu předplatného. `payments` u hosta nikdy nenese bankovní údaje; plátce, účastníci
 * a částky jsou data předplatného.
 */
export function settlementSection(
  s: SubscriptionSettlement,
  opts: { owner: boolean; action: string; today: string; unmatched: boolean },
): string {
  if (!s.participants.length) return '';
  const rows = s.participants
    .map((p) => {
      const unpriced = p.items.filter((i) => i.amount === null).length;
      const approx = p.items.some((i) => !i.exact);
      const payments = p.payments
        .map(
          (pay) =>
            `<div>${escape(formatDate(pay.booked_at))} · ${money(pay.amount, pay.currency)}${
              opts.owner
                ? `<form class="inline" method="post" action="${escape(opts.action)}/platby/${encodeURIComponent(pay.id)}/odebrat">${button('Odebrat', { variant: 'reject', icon: 'unlink' })}</form>`
                : ''
            }</div>`,
        )
        .join('');
      return `<tr><td>${escape(p.row.name)}</td><td>${shareText(p, s, opts.today)}</td><td>${p.items.length}${unpriced ? `<div class="error-text">${unpriced} bez ceny</div>` : ''}${approx ? '<div class="muted">podíl zaokrouhlen dolů</div>' : ''}</td><td>${payments || '–'}</td><td>${balances(p)}</td></tr>`;
    })
    .join('');
  return `<h2>Vyúčtování účastníků</h2><p class="muted">Podíl je splatný se stejnou splatností jako předplatné (roční jednou ročně) z ceny platné k té splatnosti, nejpozději k dnešku. Zůstatky se vedou zvlášť v každé měně, kurz se neodhaduje. Platba je vždy skutečný příchozí pohyb potvrzený vlastníkem.</p><div class="table-wrap"><table><thead><tr><th>Účastník</th><th>Podíl</th><th>Splatných období</th><th>Spárované platby</th><th>Zůstatek</th></tr></thead><tbody>${rows}</tbody></table></div>${opts.unmatched ? '<p class="muted">Účastník bez zadaného protiúčtu nebo jména plátce se nepáruje automaticky.</p>' : ''}`;
}

export function candidateSection(
  candidates: IncomingCandidate[],
  names: Map<string, string>,
  opts: { owner: boolean; actionFor: (participantId: string) => string; truncated: boolean },
): string {
  if (!candidates.length && !opts.truncated) return '';
  const items = candidates
    .map((c) => {
      const m = c.move;
      const who = c.participantIds.map((id) => escape(names.get(id) ?? 'Účastník')).join(', ');
      const forms = opts.owner
        ? c.participantIds
            .map(
              (id) =>
                `<form class="inline" method="post" action="${escape(opts.actionFor(id))}"><input type="hidden" name="transaction" value="${escape(m.id)}">${button(c.participantIds.length > 1 ? `Započíst: ${names.get(id) ?? 'účastník'}` : 'Započíst', { variant: 'secondary', icon: 'link' })}</form>`,
            )
            .join('')
        : '';
      return `<li>${escape(formatDate(m.bookedAt))} · <strong>${money(m.amount, m.currency)}</strong> · ${escape(m.counterpartyName ?? m.counterpartyAccount ?? 'protistrana neuvedena')}${m.vs ? ` · VS ${escape(m.vs)}` : ''} · ${c.state === 'unique' ? `jednoznačně ${who}` : `<span class="error-text">sedí více účastníkům: ${who}</span>`}${forms}</li>`;
    })
    .join('');
  return `<h2>Příchozí platby účastníků ke kontrole</h2>${opts.truncated ? '<p class="error-text">V období je příliš mnoho příchozích pohybů; jednoznačnost se nehlásí, zužte období.</p>' : ''}<ul class="plain">${items}</ul>`;
}

export function debtTable(debts: Debt[], names: Map<string, string>): string {
  if (!debts.length) return '<p class="muted">Nikdo nikomu nic nedluží.</p>';
  const creditor = (d: Debt) =>
    escape(d.creditorPersonId ? (names.get(d.creditorPersonId) ?? 'Plátce') : 'plátce neuveden');
  return `<div class="table-wrap" role="region" tabindex="0" aria-label="Kdo komu dluží"><table><thead><tr><th>Kdo</th><th>Komu</th><th class="num">Částka</th></tr></thead><tbody>${debts
    .map((d) =>
      d.amount > 0
        ? `<tr class="row-warn"><td>${escape(d.debtorName)}</td><td>${creditor(d)}</td><td class="num nowrap">${money(d.amount, d.currency)}</td></tr>`
        : `<tr><td>${creditor(d)}</td><td>${escape(d.debtorName)} <span class="muted">(přeplatek)</span></td><td class="num nowrap">${money(-d.amount, d.currency)}</td></tr>`,
    )
    .join('')}</tbody></table></div>`;
}

export function monthTable(
  rows: {
    subscription: SubscriptionSettlement;
    participant: ParticipantSettlement;
    lines: MonthLine[];
  }[],
  base: string,
): string {
  const body = rows
    .flatMap(({ subscription, participant, lines }) =>
      lines.map(
        (l) =>
          `<tr><td><a href="${base}/${encodeURIComponent(subscription.subscription.id)}">${escape(subscription.subscription.name)}</a><div class="muted">${escape(INTERVAL_LABELS[subscription.subscription.frequency] ?? subscription.subscription.frequency)}</div></td><td>${escape(participant.row.name)}</td><td class="num nowrap">${money(l.owed, l.currency)}</td><td class="num nowrap">${money(l.paid, l.currency)}</td><td>${balanceText(l.balanceAtEnd, l.currency)}</td></tr>`,
      ),
    )
    .join('');
  return body
    ? `<div class="table-wrap" role="region" tabindex="0" aria-label="Měsíční vyúčtování"><table><thead><tr><th>Předplatné</th><th>Účastník</th><th class="num">Podíly splatné v měsíci</th><th class="num">Zaplaceno v měsíci</th><th>Zůstatek ke konci měsíce</th></tr></thead><tbody>${body}</tbody></table></div>`
    : '<p class="muted">V tomto měsíci ani dříve není nic splatného.</p>';
}
