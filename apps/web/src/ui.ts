import { icon, type IconName } from './icons';
import { escape } from './layout';

/**
 * Varianty tlačítek: primary (zelená) vytvořit/potvrdit/uložit, secondary (šedá) vedlejší akce,
 * danger (plná červená) nevratné smazání vždy za potvrzením, reject (obrysová červená) vratné
 * odmítnutí nebo odebrání.
 */
export type ButtonVariant = 'primary' | 'secondary' | 'danger' | 'reject';

const variantClass = (v: ButtonVariant) => (v === 'primary' ? '' : v);

/** Obsah tlačítka: ikona a text. Text se escapuje. */
export function label(text: string, name?: IconName): string {
  return `${name ? icon(name, 16) : ''}${escape(text)}`;
}

export function button(
  text: string,
  opts: {
    variant?: ButtonVariant;
    icon?: IconName;
    type?: 'submit' | 'button';
    attrs?: string;
  } = {},
): string {
  const cls = variantClass(opts.variant ?? 'primary');
  return `<button type="${opts.type ?? 'submit'}"${cls ? ` class="${cls}"` : ''}${opts.attrs ? ` ${opts.attrs}` : ''}>${label(text, opts.icon)}</button>`;
}

/** Tlačítko jen s ikonou: popisek pro čtečky v aria-label a stejný text jako tooltip. */
export function iconButton(
  text: string,
  name: IconName,
  opts: { variant?: ButtonVariant; type?: 'submit' | 'button'; attrs?: string } = {},
): string {
  const cls = ['icon-only', variantClass(opts.variant ?? 'secondary')].filter(Boolean).join(' ');
  return `<button type="${opts.type ?? 'submit'}" class="${cls}" aria-label="${escape(text)}" data-tip="${escape(text)}"${opts.attrs ? ` ${opts.attrs}` : ''}>${icon(name, 16)}</button>`;
}

/** Odkaz vzhledu ikonového tlačítka (např. přechod na krok s potvrzením). */
export function iconLink(
  text: string,
  name: IconName,
  href: string,
  variant: ButtonVariant = 'secondary',
): string {
  const cls = ['button', 'icon-only', variantClass(variant)].filter(Boolean).join(' ');
  return `<a class="${cls}" href="${escape(href)}" aria-label="${escape(text)}" data-tip="${escape(text)}">${icon(name, 16)}</a>`;
}

export function linkButton(
  text: string,
  href: string,
  opts: { variant?: ButtonVariant; icon?: IconName } = {},
): string {
  const cls = ['button', variantClass(opts.variant ?? 'primary')].filter(Boolean).join(' ');
  return `<a class="${cls}" href="${escape(href)}">${label(text, opts.icon)}</a>`;
}

/**
 * Nevratná akce za potvrzením bez JavaScriptu: tlačítko otevře panel s vysvětlením a teprve
 * v něm je odesílací plná červená volba. Formulář nese `potvrzeno=1`, server bez něj nic neudělá.
 * `hidden` jsou skrytá pole formuláře (hodnoty se escapují).
 */
export function confirmAction(opts: {
  action: string;
  text: string;
  icon?: IconName;
  question: string;
  confirm: string;
  hidden?: Record<string, string>;
  /** Další důvěryhodná skrytá pole (HTML ze serveru), např. s datovými atributy. */
  hiddenHtml?: string;
  /** Spouštěcí tlačítko: obrysová červená pro vratné odebrání, jinak plná. */
  trigger?: 'danger' | 'reject';
}): string {
  const fields = Object.entries(opts.hidden ?? {})
    .map(([k, v]) => `<input type="hidden" name="${escape(k)}" value="${escape(v)}">`)
    .join('');
  return (
    `<details class="confirm"><summary class="button ${opts.trigger ?? 'danger'}">${label(opts.text, opts.icon ?? 'trash')}</summary>` +
    `<div class="confirm-panel" role="group" aria-label="${escape(`Potvrzení: ${opts.text}`)}"><p>${escape(opts.question)}</p>` +
    `<form method="post" action="${escape(opts.action)}">${fields}${opts.hiddenHtml ?? ''}<input type="hidden" name="potvrzeno" value="1">` +
    `${button(opts.confirm, { variant: 'danger', icon: opts.icon ?? 'trash' })}</form></div></details>`
  );
}

/** Serverová kontrola potvrzení nevratné akce. */
export function confirmed(body: Record<string, unknown>): boolean {
  return body.potvrzeno === '1';
}

/**
 * Nápověda za ikonou „i“: tlačítko s aria-describedby a role=tooltip. Bez JavaScriptu se
 * ukáže najetím nebo fokusem, skript přidá klepnutí a zavření Escape.
 * `html` je důvěryhodné HTML (může obsahovat odkazy).
 */
export function infoTip(id: string, html: string, name = 'Nápověda'): string {
  const tipId = `tip-${id}`;
  return `<span class="tip"><button type="button" class="tip-btn" aria-label="${escape(name)}" aria-describedby="${tipId}" aria-expanded="false" data-tip-toggle>${icon('info', 16)}</button><span class="tip-body" role="tooltip" id="${tipId}">${html}</span></span>`;
}

/** Trvalé upozornění v obsahu stránky (ne přechodná hláška). `html` je důvěryhodné HTML. */
export function callout(kind: 'info' | 'warning' | 'error', html: string, alert = false): string {
  const name = kind === 'info' ? 'info' : kind === 'warning' ? 'warning' : 'error';
  return `<div class="callout callout-${kind}"${alert ? ' role="alert"' : ''}>${icon(name, 18)}<div>${html}</div></div>`;
}

/** Stav automatického uložení formuláře; skript ho přepíná (Ukládám… / Uloženo / Neuloženo). */
export function saveState(): string {
  return '<span class="save-state" data-save-status data-state="idle" hidden></span>';
}

/** Hlavička stránky podle návrhu: nadpis (HTML), podtitul (HTML) a akce vpravo. */
export function pageHeader(title: string, sub: string, actions = ''): string {
  return `<div class="page-header"><div><h1>${title}</h1>${sub ? `<div class="page-sub">${sub}</div>` : ''}</div>${actions ? `<div class="header-controls">${actions}</div>` : ''}</div>`;
}

/** Sekce stránky jako karta s nadpisem (HTML) a volitelným odkazem vpravo. */
export function sectionCard(id: string, title: string, body: string, aside = ''): string {
  return `<section class="card sec-card" aria-labelledby="${escape(id)}"><div class="card-head"><h2 id="${escape(id)}">${title}</h2>${aside}</div>${body}</section>`;
}
