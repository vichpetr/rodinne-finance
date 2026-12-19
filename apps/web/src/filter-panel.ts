import { icon } from './icons';
import { escape } from './layout';
import { periodLabel, type PeriodMode, type PeriodPreset } from './period';

/** Souhrn aktivních filtrů do jednoho řádku; prázdné části se vynechají. Vrací prostý text. */
export function filterSummary(parts: (string | null | undefined | false)[], empty = 'Bez filtru') {
  const shown = parts.filter((p): p is string => !!p);
  return shown.length ? shown.join(' · ') : empty;
}

/**
 * Tlačítko filtru. Se skriptem se filtr odesílá sám po změně pole a tlačítko zůstane jen pro čtečky
 * a Enter v hledání; bez skriptu je vidět.
 */
export function filterSubmit(text = 'Použít'): string {
  return `<button type="submit" class="secondary fb-submit">${icon('filter', 14)}${escape(text)}</button>`;
}

/**
 * Lišta filtrů jako na Pohybech: kompaktní pole v jedné řadě (na menších displejích se zalomí),
 * GET formulář, který se odešle při změně (`data-autosubmit`). `fields` je důvěryhodné HTML.
 */
export function filterBar(opts: {
  action: string;
  fields: string[];
  active?: boolean;
  label?: string;
  clearHref?: string;
  className?: string;
}): string {
  return (
    `<form class="filter-bar${opts.className ? ` ${opts.className}` : ''}" method="get" action="${escape(opts.action)}" data-autosubmit role="search" aria-label="${escape(opts.label ?? 'Filtr')}">` +
    `${opts.fields.join('')}${filterSubmit()}` +
    `${opts.active ? `<a class="fb-clear" href="${escape(opts.clearHref ?? opts.action)}">Zrušit filtry</a>` : ''}</form>`
  );
}

/**
 * Sbalitelný panel dalších filtrů (RFIN-67): `<details>` s nadpisem a souhrnem, uvnitř lišta filtrů.
 * Funguje bez JavaScriptu. `fields` je důvěryhodné HTML, `summary` prostý text.
 */
export function filterPanel(opts: {
  action: string;
  summary: string;
  fields: string[];
  active: boolean;
  open?: boolean;
  title?: string;
}): string {
  return (
    `<details class="filter-panel"${opts.open ? ' open' : ''}>` +
    `<summary>${icon('sliders', 20)}<span class="fp-head"><span class="fp-title">${escape(opts.title ?? 'Filtr')}</span><span class="fp-summary" data-filter-summary>${escape(opts.summary)}</span></span><span class="fp-chevron">${icon('chevron', 18)}</span></summary>` +
    filterBar({
      action: opts.action,
      fields: opts.fields,
      active: opts.active,
      label: opts.title ?? 'Filtr',
    }) +
    `</details>`
  );
}

/** Kompaktní výběr: název pole je v první volbě („Účet: všechny“) a v `aria-label`. */
export function compactSelect(
  name: string,
  label: string,
  options: [string, string][],
  current: string | undefined,
  all = 'vše',
): string {
  return `<select name="${escape(name)}" aria-label="${escape(label)}" title="${escape(label)}"><option value="">${escape(`${label}: ${all}`)}</option>${options
    .map(
      ([v, text]) =>
        `<option value="${escape(v)}"${v === (current ?? '') ? ' selected' : ''}>${escape(text)}</option>`,
    )
    .join('')}</select>`;
}

/** Kompaktní pole s popiskem vlevo (datum, měsíc, číslo). `input` je důvěryhodné HTML. */
export function inlineField(label: string, input: string): string {
  return `<label class="fb-field"><span>${escape(label)}</span>${input}</label>`;
}

/** Zaškrtávací pole v liště filtrů. */
export function checkField(name: string, label: string, checked: boolean, value = '1'): string {
  return `<label class="fb-check"><input type="checkbox" name="${escape(name)}" value="${escape(value)}"${checked ? ' checked' : ''}> ${escape(label)}</label>`;
}

/**
 * Pole „Období“: tlačítko s názvem období otevře panel s poli Od/Do, předvolbami a „Hotovo“.
 * Pole Od/Do se odesílají i se zavřeným panelem; předvolby a Hotovo zapíná až skript (bez JS skryté).
 */
export function periodField(opts: {
  mode: PeriodMode;
  from: string;
  to: string;
  presets: PeriodPreset[];
  names?: { from: string; to: string };
  /** Název prázdného období (bez mezí). */
  empty?: string;
  /** Další atributy obou polí, např. `min`/`max`. */
  inputAttrs?: string;
}): string {
  const names = opts.names ?? { from: 'od', to: 'do' };
  const empty = opts.empty ?? 'Celá doba';
  const type = opts.mode === 'month' ? 'month' : 'date';
  const input = (name: string, value: string, role: string) =>
    `<input type="${type}" name="${escape(name)}" value="${escape(value)}" data-period-${role}${opts.inputAttrs ? ` ${opts.inputAttrs}` : ''}>`;
  const label = periodLabel(opts.from, opts.to, opts.presets, empty);
  return (
    `<div class="period-field"><span class="field-label sr-only">Období</span>` +
    `<details class="period" data-period data-mode="${opts.mode}" data-empty="${escape(empty)}">` +
    `<summary class="period-btn" title="Období">${icon('calendar', 14)}<span data-period-label>${escape(label)}</span></summary>` +
    `<div class="period-pop" role="group" aria-label="Výběr období">` +
    `<div class="period-dates"><label>Od ${input(names.from, opts.from, 'from')}</label><label>Do ${input(names.to, opts.to, 'to')}</label></div>` +
    `<div class="period-presets" data-period-presets hidden>${opts.presets
      .map(
        (p) =>
          `<button type="button" class="secondary" data-period-preset data-from="${escape(p.from)}" data-to="${escape(p.to)}" data-label="${escape(p.label)}" aria-pressed="${p.label === label ? 'true' : 'false'}">${escape(p.label)}</button>`,
      )
      .join('')}</div>` +
    `<div><button type="button" data-period-done hidden>Hotovo</button></div></div></details></div>`
  );
}
