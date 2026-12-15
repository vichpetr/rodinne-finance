import { escape } from '../layout';
import type { MonthlySummary, SectionStatus, SummaryLink } from './data';

const STATUS_LABELS: Record<SectionStatus, string> = {
  ok: '',
  incomplete: 'neúplné',
  unavailable: 'nedostupné',
};

const INTRO_COMPLETE =
  'Souhrn dostupných dat rodiny za kalendářní měsíc. Podrobnosti jsou jen v aplikaci po přihlášení.';
const INTRO_INCOMPLETE =
  'Souhrn je NEÚPLNÝ: některé podklady chybí nebo nejdou ověřit (viz označené části). Částky jsou známý mezisoučet, ne úplný výsledek. Podrobnosti jsou jen v aplikaci po přihlášení.';

/** Odkaz jen do aplikace: relativní cesta `/t/…`, v e-mailu doplněná o adresu aplikace. */
function href(link: SummaryLink, origin: string): string {
  if (!link.path.startsWith('/t/')) throw new Error('summary link outside the app');
  return `${origin}${link.path}`;
}

/** Obsah souhrnu jako HTML fragment (třídy, žádné inline styly); stejný text jako `summaryText`. */
export function summaryFragment(s: MonthlySummary, origin = ''): string {
  const sections = s.sections
    .map((sec) => {
      const badge = STATUS_LABELS[sec.status]
        ? ` <span class="summary-badge summary-${sec.status}">(${escape(STATUS_LABELS[sec.status])})</span>`
        : '';
      const items = sec.items.length
        ? `<ul>${sec.items.map((i) => `<li>${escape(i)}</li>`).join('')}</ul>`
        : '';
      const links = sec.links.length
        ? `<p class="summary-links">${sec.links.map((l) => `<a href="${escape(href(l, origin))}">${escape(l.label)}</a>`).join(' · ')}</p>`
        : '';
      return `<section class="summary-section summary-${sec.status}"><h2>${escape(sec.title)}${badge}</h2>${sec.paragraphs.map((p) => `<p>${escape(p)}</p>`).join('')}${items}${links}</section>`;
    })
    .join('');
  return `<div class="summary"><h1>${escape(s.heading)}</h1><p class="summary-intro">${escape(s.complete ? INTRO_COMPLETE : INTRO_INCOMPLETE)}</p>${sections}</div>`;
}

const FOOTER =
  'E-mail neobsahuje čísla účtů ani jiné citlivé údaje; odkazy vedou jen do aplikace, kde se musíte přihlásit. Odběr zrušíte na stránce Měsíční souhrn v aplikaci.';

/** Prostý text se stejným obsahem jako HTML. */
export function summaryText(s: MonthlySummary, origin: string): string {
  const lines = [s.heading, '', s.complete ? INTRO_COMPLETE : INTRO_INCOMPLETE];
  for (const sec of s.sections) {
    lines.push(
      '',
      `${sec.title}${STATUS_LABELS[sec.status] ? ` (${STATUS_LABELS[sec.status]})` : ''}`,
    );
    lines.push(...sec.paragraphs);
    lines.push(...sec.items.map((i) => `- ${i}`));
    lines.push(...sec.links.map((l) => `${l.label}: ${href(l, origin)}`));
  }
  lines.push('', '--', FOOTER, `${origin}/t/${encodeURIComponent(s.tenantId)}/souhrn`);
  return lines.join('\n');
}

const EMAIL_CSS =
  'body{font-family:system-ui,sans-serif;color:#1b1f24;max-width:640px;margin:0 auto;padding:16px;line-height:1.45}' +
  'h1{font-size:20px}h2{font-size:16px;margin:20px 0 6px}.summary-badge{font-weight:normal;color:#8a5300}' +
  '.summary-unavailable .summary-badge{color:#555}.summary-intro{background:#f4f4f5;padding:8px 12px}' +
  '.summary-footer{color:#555;font-size:13px;margin-top:24px}';

export function summaryHtml(s: MonthlySummary, origin: string): string {
  const settings = `${origin}/t/${encodeURIComponent(s.tenantId)}/souhrn`;
  return `<!doctype html><html lang="cs"><head><meta charset="utf-8"><title>${escape(s.subject)}</title><style>${EMAIL_CSS}</style></head><body>${summaryFragment(s, origin)}<p class="summary-footer">${escape(FOOTER)} <a href="${escape(settings)}">${escape(settings)}</a></p></body></html>`;
}
