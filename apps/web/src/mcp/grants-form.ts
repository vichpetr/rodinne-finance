import { MODULE_NAMES } from '../household';
import { escape } from '../layout';
import type { Membership, Module } from '../tenancy';
import {
  isLevel,
  LEVEL_LABELS,
  LEVELS,
  maxLevel,
  roleModules,
  type Grant,
  type Level,
} from './connections';

const ROLE_NAMES = { owner: 'vlastník', member: 'člen', guest: 'host' } as const;

/**
 * Tabulka přístupu připojení k domácnostem: úroveň a moduly u každé domácnosti.
 * `grants` = současný stav; domácnost bez záznamu je „Bez přístupu“ (nebo `fallback`).
 */
export function grantsTable(
  memberships: Membership[],
  scopes: string[],
  grants: Map<string, Grant>,
  fallback: Level | null = null,
): string {
  const rows = memberships.map((m) => {
    const grant = grants.get(m.tenantId) ?? (fallback ? { level: fallback, modules: null } : null);
    const max = maxLevel(m, scopes);
    const levels = (['none', ...LEVELS] as const).filter(
      (l) => l === 'none' || LEVELS.indexOf(l) <= LEVELS.indexOf(max) || grant?.level === l,
    );
    const id = escape(m.tenantId);
    const select =
      `<select name="level:${id}" aria-label="Úroveň pro ${escape(m.tenantName)}">` +
      levels
        .map(
          (l) =>
            `<option value="${l}"${(grant?.level ?? 'none') === l ? ' selected' : ''}>${LEVEL_LABELS[l]}</option>`,
        )
        .join('') +
      '</select>';
    const modules = roleModules(m)
      .map(
        (mod) =>
          `<label class="check"><input type="checkbox" name="modules:${id}" value="${mod}"${!grant?.modules || grant.modules.includes(mod) ? ' checked' : ''}> ${escape(MODULE_NAMES[mod])}</label>`,
      )
      .join('');
    return (
      `<tr><td><input type="hidden" name="h" value="${id}"><strong>${escape(m.tenantName)}</strong><br><span class="muted">${ROLE_NAMES[m.role]}</span></td>` +
      `<td>${select}</td><td><div class="modules">${modules}</div></td></tr>`
    );
  });
  return (
    '<div class="table-wrap"><table><thead><tr><th>Domácnost</th><th>Úroveň</th><th>Moduly</th></tr></thead>' +
    `<tbody>${rows.join('')}</tbody></table></div>` +
    '<p class="muted">Čtení: Claude čte data vybraných modulů. Návrhy ke schválení: připravuje sady změn, potvrzujete je v aplikaci na stránce Ke schválení. Návrhy i schvalování: sady smí potvrdit, odmítnout a vrátit i přes MCP, až když to výslovně řeknete. Úroveň nikdy nepřekročí vaši roli v domácnosti.</p>'
  );
}

/** Přečte úrovně a moduly z formuláře; null = bez přístupu. Text = chyba pro uživatele. */
export function parseGrants(
  form: Record<string, unknown>,
  memberships: Membership[],
  scopes: string[],
): Map<string, Grant | null> | string {
  const result = new Map<string, Grant | null>();
  const listed = [form.h].flat().filter((v): v is string => typeof v === 'string');
  for (const m of memberships) {
    if (!listed.includes(m.tenantId)) continue;
    const raw = form[`level:${m.tenantId}`];
    if (raw === 'none' || raw === undefined) {
      result.set(m.tenantId, null);
      continue;
    }
    if (!isLevel(raw) || LEVELS.indexOf(raw) > LEVELS.indexOf(maxLevel(m, scopes))) {
      return `Úroveň pro domácnost ${m.tenantName} vaše role nebo připojení nedovolí.`;
    }
    const allowed = roleModules(m);
    const picked = [form[`modules:${m.tenantId}`]]
      .flat()
      .filter((v): v is Module => allowed.includes(v as Module));
    if (!picked.length) return `U domácnosti ${m.tenantName} vyberte aspoň jeden modul.`;
    result.set(m.tenantId, {
      level: raw,
      modules: picked.length === allowed.length ? null : allowed.filter((a) => picked.includes(a)),
    });
  }
  return result;
}
