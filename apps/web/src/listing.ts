import { escape } from './layout';
import { button } from './ui';

export const PAGE_SIZE = 50;

/** Číslo strany z parametru `strana` (od 1). */
export function pageNumber(raw: string | undefined): number {
  const n = Number(raw);
  return Number.isInteger(n) && n >= 1 ? n : 1;
}

/** Podmínky WHERE s číslovanými parametry; ?1 je vždy tenant_id. */
export class Where {
  readonly clauses: string[] = [];
  readonly params: unknown[] = [];

  /** Vrátí zástupný symbol parametru, aby ho mohla použít i jiná větev téhož dotazu. */
  add(clause: (param: string) => string, value: unknown): string {
    const param = this.param(value);
    this.clauses.push(clause(param));
    return param;
  }

  /** Parametr bez podmínky, pro použití jinde v dotazu. */
  param(value: unknown): string {
    this.params.push(value);
    return `?${this.params.length + 1}`;
  }

  raw(clause: string): void {
    this.clauses.push(clause);
  }

  sql(): string {
    return this.clauses.map((c) => ` AND (${c})`).join('');
  }
}

/** Délka hledaného textu jako `maxlength` ve formuláři (UTF-16 jednotky). */
export const SEARCH_MAX_LENGTH = 100;

/** Řídicí znaky a osamocené UTF-16 náhradní znaky. */
function hasInvalidChars(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      i++;
    } else if (code >= 0xdc00 && code <= 0xdfff) return true;
  }
  return false;
}

/** Hledaný text z adresy; delší nebo neplatný se nezkracuje, vrátí chybu k zobrazení. */
export function searchText(
  raw: string | undefined,
  label: string,
): { value: string; error: string | null } {
  const value = (raw ?? '').trim();
  if (value.length > SEARCH_MAX_LENGTH)
    return {
      value,
      error: `Pole „${label}“ může mít nejvýš ${SEARCH_MAX_LENGTH} znaků (zadáno ${value.length}).`,
    };
  if (hasInvalidChars(value)) return { value, error: `Pole „${label}“ obsahuje nepovolené znaky.` };
  return { value, error: null };
}

/**
 * Doslovný podřetězec v kterémkoli sloupci. `instr` nemá limit délky vzoru jako LIKE v D1 (50 bajtů)
 * a `lower` sjednocuje velikost jen u ASCII písmen stejně jako LIKE.
 */
export function containsSql(columns: string[], param: string): string {
  return columns
    .map((col) => `instr(lower(coalesce(${col}, '')), lower(${param})) > 0`)
    .join(' OR ');
}

export function selectField(
  name: string,
  label: string,
  options: [string, string][],
  current: string,
): string {
  return `<label>${escape(label)} <select name="${name}"><option value="">vše</option>${options
    .map(
      ([v, l]) =>
        `<option value="${escape(v)}"${v === current ? ' selected' : ''}>${escape(l)}</option>`,
    )
    .join('')}</select></label>`;
}

export function textField(name: string, label: string, current: string): string {
  return `<label>${escape(label)} <input type="search" name="${name}" value="${escape(current)}" maxlength="100"></label>`;
}

export function filterForm(action: string, fields: string[], active: boolean): string {
  return `<form class="inline filters" method="get" action="${escape(action)}">${fields.join('')}
    ${button('Filtrovat', { variant: 'secondary', icon: 'filter' })}${active ? `<a href="${escape(action)}">Zrušit filtry</a>` : ''}</form>`;
}

/** Odkazy na předchozí a další stranu, filtry v adrese zůstanou. */
export function pager(
  action: string,
  query: Record<string, string | string[]>,
  page: number,
  total: number,
  hash = '',
): string {
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const href = (p: number) => {
    const q = new URLSearchParams(
      Object.entries(query).flatMap(([k, v]) =>
        (Array.isArray(v) ? v : [v]).filter((x) => x !== '').map((x) => [k, x]),
      ),
    );
    if (p > 1) q.set('strana', String(p));
    const s = q.toString();
    return escape(`${s ? `${action}?${s}` : action}${hash}`);
  };
  const from = total === 0 ? 0 : (page - 1) * PAGE_SIZE + 1;
  const to = Math.min(total, page * PAGE_SIZE);
  return `<nav class="pager"><span class="muted">${from}–${to} z ${total}</span>${
    page > 1 ? `<a href="${href(page - 1)}">← Předchozí</a>` : ''
  }${pages > 1 ? `<span>Strana ${page} z ${pages}</span>` : ''}${
    page < pages ? `<a href="${href(page + 1)}">Další →</a>` : ''
  }</nav>`;
}
