import { icon } from './icons';
import { escape } from './layout';
import { periodLabel, type PeriodMode, type PeriodPreset } from './period';
import { button } from './ui';

/** Souhrn aktivních filtrů do jednoho řádku; prázdné části se vynechají. Vrací prostý text. */
export function filterSummary(parts: (string | null | undefined | false)[], empty = 'Bez filtru') {
  const shown = parts.filter((p): p is string => !!p);
  return shown.length ? shown.join(' · ') : empty;
}

/**
 * Sbalitelný panel filtrů (RFIN-67): `<details>` s nadpisem „Filtr“ a souhrnem, uvnitř GET formulář
 * s mřížkou polí. Funguje bez JavaScriptu. `fields` je důvěryhodné HTML, `summary` prostý text.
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
    `<form class="filters filter-grid" method="get" action="${escape(opts.action)}">${opts.fields.join('')}` +
    `<div class="filter-actions">${button('Použít', { icon: 'filter' })}${opts.active ? `<a href="${escape(opts.action)}">Zrušit filtry</a>` : ''}</div></form></details>`
  );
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
    `<div class="period-field"><span class="field-label">Období</span>` +
    `<details class="period" data-period data-mode="${opts.mode}" data-empty="${escape(empty)}">` +
    `<summary class="period-btn">${icon('calendar', 18)}<span data-period-label>${escape(label)}</span></summary>` +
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
