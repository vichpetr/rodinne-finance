import type { Context } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { icon } from './icons';
import { escape } from './layout';
import type { AppEnv } from './types';

export type ToastKind = 'success' | 'info' | 'warning' | 'error';

/** `action` je důvěryhodné HTML ze serveru (formulář nebo odkaz), nikdy ne text z požadavku. */
export interface Toast {
  kind: ToastKind;
  text: string;
  action?: string;
}

/**
 * Obsah krátké flash cookie. Hlášku vybírá jen klíč z pevného katalogu `MESSAGES`;
 * počty, názvy souborů a chybový text služby nastavuje server, nikdy adresa ani formulář.
 */
export interface FlashPayload {
  t: string;
  k: FlashKey;
  n?: Record<string, number>;
  s?: string;
  id?: string;
  names?: string[];
  /** Neprovedené sady hromadného rozhodnutí: zkrácený popis sady a důvod z katalogu `BULK_REASONS`. */
  r?: [string, BulkReason][];
}

const COOKIE = 'rf_flash';
const MAX_AGE = 120;

const plural = (n: number, one: string, few: string, many: string) =>
  n === 1 ? one : n >= 2 && n <= 4 ? few : many;

function uploadSummary(p: FlashPayload): Omit<Toast, 'action'> {
  const n = (k: string) => p.n?.[k] ?? 0;
  const parts = [`Zpracováno souborů: ${n('souboru')}.`];
  if (n('nahrano'))
    parts.push(
      `Nahráno ${n('nahrano')} (${n('nove')} nových pohybů, ${n('preskoceno')} už evidovaných).`,
    );
  if (n('duplicit')) parts.push(`Už nahrané dřív: ${n('duplicit')}.`);
  if (n('kontrola')) parts.push(`Ke kontrole: ${n('kontrola')}.`);
  if (n('chyba')) parts.push(`Nepřečtené: ${n('chyba')} (viz seznam).`);
  if (p.names?.length)
    parts.push(`Odmítnuté (nepodporovaný formát nebo velikost): ${p.names.join(', ')}.`);
  const problem = n('kontrola') || n('chyba') || p.names?.length;
  return { kind: problem ? 'warning' : 'success', text: parts.join(' ') };
}

export const BULK_REASONS = {
  applied: 'sada už je provedená',
  rejected: 'sada už je odmítnutá',
  reverted: 'sada už je vrácená',
  catalog: 'změnu katalogu jde rozhodnout jen v jejím úplném náhledu',
  missing: 'sada nebyla nalezena',
  context: 'změnil se kontext nebo stav, otevřete náhled sady (případně vytvořte sadu znovu)',
  flowSource:
    'investiční tok se stejným zdrojem a dnem už existuje; sadu odmítněte a vytvořte znovu s rozlišeným sourceRef',
  access: 'k modulu sady nemáte oprávnění zápisu',
  error: 'neočekávaná chyba, zkuste to znovu',
} as const;
export type BulkReason = keyof typeof BULK_REASONS;
/** Kolik neprovedených sad se vypíše jménem (limit velikosti flash cookie). */
export const BULK_LISTED = 6;
export const BULK_NAME_LENGTH = 48;

function bulkDecision(p: FlashPayload, done: string): Omit<Toast, 'action'> {
  const n = (k: string) => p.n?.[k] ?? 0;
  const parts = [`${done}: ${n('provedeno')}.`];
  if (n('chyb')) {
    const listed = (p.r ?? []).map(([name, reason]) => `„${name}“ – ${BULK_REASONS[reason]}`);
    const more = n('chyb') - listed.length;
    parts.push(
      `Neprovedeno ${n('chyb')}: ${listed.join('; ')}${more > 0 ? `; a další (${more})` : ''}.`,
    );
  }
  if (n('nestihlo'))
    parts.push(
      `Nestihlo se zpracovat ${n('nestihlo')}, databáze je teď přetížená. Zůstaly ke schválení, zkuste je za chvíli znovu.`,
    );
  if (n('odlozeno'))
    parts.push(
      `Zbylé sady (${n('odlozeno')}) zůstaly ke schválení, aby hromadné rozhodnutí nepřetížilo databázi. Potvrďte je znovu.`,
    );
  return {
    kind: n('chyb') || n('nestihlo') ? 'error' : n('odlozeno') ? 'warning' : 'success',
    text: parts.join(' '),
  };
}

const fixed = (kind: ToastKind, text: string) => (): Omit<Toast, 'action'> => ({ kind, text });

const MESSAGES = {
  saved: fixed('success', 'Uloženo.'),
  request_error: (p: FlashPayload) => ({
    kind: 'error' as const,
    text: p.s ?? 'Akci se nepodařilo provést.',
  }),
  confirm_required: fixed('error', 'Akci je potřeba výslovně potvrdit. Nic se nezměnilo.'),
  household_name_invalid: fixed('error', 'Název je povinný (nejvýš 100 znaků).'),
  primary_currency_invalid: fixed('error', 'Tuto měnu nelze nastavit, chybí pro ni kurz ČNB.'),
  primary_currency_conflict: fixed(
    'error',
    'Měnu mezitím změnil někdo jiný nebo už nejste vlastník. Nic se nezměnilo.',
  ),
  primary_currency_saved: fixed(
    'success',
    'Primární měna je uložená. Souhrny investic a čistého jmění se přepočítají kurzem ČNB.',
  ),
  person_name_invalid: fixed('error', 'Jméno je povinné (nejvýš 100 znaků).'),
  person_login_foreign: fixed(
    'error',
    'Přihlášení musí patřit uživateli s přístupem do domácnosti.',
  ),
  role_unknown: fixed('error', 'Neznámá role.'),
  email_not_allowed: fixed('error', 'Tahle adresa nemá povolené přihlášení do aplikace.'),
  already_member: fixed('error', 'Tento uživatel už přístup má.'),
  last_owner: fixed('error', 'Domácnost musí mít aspoň jednoho vlastníka.'),
  person_added: fixed('success', 'Osoba je přidaná.'),
  access_added: fixed('success', 'Přístup je přidaný.'),
  access_removed: fixed('info', 'Přístup je odebraný.'),
  account_created: fixed('success', 'Účet je přidaný.'),
  accounts_merged: fixed('success', 'Účty jsou sloučené.'),
  account_delete_name: fixed('error', 'Název účtu nesouhlasí, nic se nesmazalo.'),
  account_delete_blocked: (p: FlashPayload) => ({
    kind: 'error' as const,
    text: `Účet nejde smazat, odkazují na něj: ${p.s ?? 'jiná data'}. Nic se nesmazalo.`,
  }),
  account_deleted: (p: FlashPayload) => ({
    kind: 'success' as const,
    text: `Účet je smazaný i s výpisy (${p.n?.vypisu ?? 0}) a pohyby (${p.n?.pohybu ?? 0}).`,
  }),
  category_saved: fixed('success', 'Kategorie uložena.'),
  recurrence_exempt_conflict: fixed(
    'error',
    'Kategorie se mezitím změnily. Obnovte stránku a zkuste to znovu.',
  ),
  recurrence_recomputed: (p: FlashPayload) => {
    const n = (k: string) => p.n?.[k] ?? 0;
    return {
      kind: n('zbyva') ? 'info' : 'success',
      text:
        `Přepočteno. Změněná pravidelnost u ${n('zmeneno')} pohybů, rozpoznaných řad ${n('rady')}.` +
        (n('zbyva') ? ` Zbývá ${n('zbyva')} pohybů, dokončí je další přepočet.` : ''),
    } as const;
  },
  suggestion_confirmed: fixed('success', 'Pravidlo je potvrzené. Rozhodnutí uloženo.'),
  suggestion_rejected: fixed('info', 'Návrh je odmítnutý. Rozhodnutí uloženo.'),
  suggestions_one_off_rejected: (p: FlashPayload) => {
    const n = p.n?.['odmitnuto'] ?? 0;
    return {
      kind: 'info',
      text: n
        ? `Odmítnuto ${n} návrhů z plateb, které se neopakují. Vrátit to jde v historii změn.`
        : 'Všechny čekající návrhy se týkají opakovaných plateb, nic se neodmítlo.',
    } as const;
  },
  drive_connected: fixed(
    'success',
    'Google Disk je připojený. První záloha proběhne v noci, nebo hned tlačítkem Zálohovat teď.',
  ),
  drive_backup_done: fixed('success', 'Záloha je nahraná na Disk.'),
  drive_backup_failed: (p: FlashPayload) => ({
    kind: 'error' as const,
    text: `Záloha se nepodařila: ${p.s ?? 'neznámá chyba'}`,
  }),
  drive_disconnected: fixed('info', 'Google Disk je odpojený. Soubory na Disku zůstaly.'),
  upload_summary: uploadSummary,
  documents_uploaded: (p: FlashPayload) => {
    const n = (k: string) => p.n?.[k] ?? 0;
    const parts = [
      `Nahráno dokladů: ${n('nahrano')}.${n('nahrano') ? ' Čekají níže na návrh vazby.' : ''}`,
    ];
    if (n('odmitnuto'))
      parts.push(
        `Nenahráno ${n('odmitnuto')} (neplatný nebo nepodporovaný soubor, nebo větší než 10 MiB): ${(p.names ?? []).join(', ')}${n('odmitnuto') > (p.names?.length ?? 0) ? ' a další' : ''}.`,
      );
    return {
      kind: n('odmitnuto') ? ('warning' as const) : ('success' as const),
      text: parts.join(' '),
    };
  },
  statement_deleted: fixed('success', 'Výpis je smazaný.'),
  statements_deleted: (p: FlashPayload) => {
    const n = (k: string) => p.n?.[k] ?? 0;
    const parts = [`Smazáno výpisů: ${n('smazano')}.`];
    if (n('zpracovane'))
      parts.push(`Už zpracované nebo se zapsanými údaji, ponechané: ${n('zpracovane')}.`);
    if (n('nenalezene')) parts.push(`Už neexistovaly: ${n('nenalezene')}.`);
    return {
      kind: n('zpracovane') ? ('warning' as const) : ('success' as const),
      text: parts.join(' '),
    };
  },
  statement_processed: fixed(
    'error',
    'Výpis už je zpracovaný nebo jsou z něj zapsané údaje, proto ho smazat nejde.',
  ),
  statement_not_found: fixed('error', 'Výpis už neexistuje.'),
  password_saved: (p: FlashPayload) => ({
    kind: 'success' as const,
    text: `Heslo uloženo. Zamčených výpisů: ${p.n?.zamcenych ?? 0}, z toho otevřeno: ${p.n?.otevreno ?? 0}.`,
  }),
  password_removed: fixed('info', 'Heslo je odebrané.'),
  sender_added: fixed('success', 'Odesílatel je povolený.'),
  sender_removed: fixed('info', 'Odesílatel je odebraný.'),
  address_created: fixed('success', 'Adresa pro výpisy je připravená.'),
  address_regenerated: fixed('success', 'Nová adresa je připravená. Stará přestala fungovat.'),
  email_processed: fixed('success', 'E-mail je zpracovaný.'),
  emails_reprocessed: (p: FlashPayload) => ({
    kind: 'success' as const,
    text: `Znovu přečteno e-mailů bez výpisu: ${p.n?.celkem ?? 0}, z toho rozpoznáno: ${p.n?.zpracovano ?? 0}.`,
  }),
  emails_reprocess_interrupted: (p: FlashPayload) => ({
    kind: 'warning' as const,
    text: `Čtení e-mailů se přerušilo (databáze je teď nejspíš přetížená). Zpracováno: ${p.n?.zpracovano ?? 0}. Zkuste to za chvíli znovu, naváže se na zbytek.`,
  }),
  connection_revoked: fixed('info', 'Přístup aplikace k domácnosti je odebraný.'),
  change_applied: fixed('success', 'Sada změn je potvrzená a provedená.'),
  change_rejected: fixed('info', 'Sada změn je odmítnutá.'),
  change_reverted: fixed('success', 'Sada změn je vrácená.'),
  change_already_applied: fixed('info', 'Sada už je provedená, znovu se neprovádí.'),
  change_already_rejected: fixed('info', 'Sada už je odmítnutá.'),
  change_already_reverted: fixed('info', 'Sada už je vrácená.'),
  changes_bulk_applied: (p: FlashPayload) => bulkDecision(p, 'Potvrzeno a provedeno sad'),
  changes_bulk_rejected: (p: FlashPayload) => bulkDecision(p, 'Odmítnuto sad'),
  changes_bulk_empty: fixed('error', 'Nevybrali jste žádnou sadu změn. Nic se nezměnilo.'),
  changes_bulk_too_many: (p: FlashPayload) => ({
    kind: 'error' as const,
    text: `Najednou jde rozhodnout nejvýš ${p.n?.limit ?? 0} sad, vybráno ${p.n?.vybrano ?? 0}. Nic se nezměnilo.`,
  }),
  catalog_done: fixed('success', 'Hotovo.'),
  rule_created: fixed('success', 'Pravidlo je uložené.'),
  rule_updated: fixed('success', 'Změny pravidla jsou uložené.'),
  rule_unchanged: fixed('info', 'Beze změny, nic se neuložilo.'),
  rule_deleted: fixed('success', 'Pravidlo je smazané.'),
  rule_disabled: fixed(
    'success',
    'Pravidlo už zařadilo pohyby, proto je jen vypnuté: zmizelo ze seznamu a pohyby si zařazení ponechají.',
  ),
  rules_reapplied: (p: FlashPayload) => {
    const changed = p.n?.zmeneno ?? 0;
    const sets = p.n?.sad ?? 0;
    return changed
      ? {
          kind: 'success' as const,
          text: `Pravidla jsou použitá znovu: změněno ${changed.toLocaleString('cs-CZ')} z ${(p.n?.prohlednuto ?? 0).toLocaleString('cs-CZ')} prohlédnutých pohybů${sets > 1 ? ` v ${sets} sadách změn` : ''}.`,
        }
      : { kind: 'info' as const, text: 'Pravidla nic nezměnila.' };
  },
  rule_failed: (p: FlashPayload) => ({
    kind: 'error' as const,
    text: p.s ?? 'Pravidlo se nepodařilo změnit.',
  }),
  tag_created: fixed('success', 'Tag je založený.'),
  tag_renamed: fixed('success', 'Tag je přejmenovaný. Pohyby si ho ponechají.'),
  tag_archived: fixed(
    'info',
    'Tag je archivovaný: nenabízí se k novému přiřazení, u pohybů zůstává.',
  ),
  tag_restored: fixed('success', 'Tag je obnovený.'),
  tag_unchanged: fixed('info', 'Beze změny, nic se neuložilo.'),
  tag_reverted: fixed('success', 'Změna tagů je vrácená.'),
  tag_failed: (p: FlashPayload) => ({
    kind: 'error' as const,
    text: p.s ?? 'Tag se nepodařilo změnit.',
  }),
  split_saved: fixed('success', 'Rozdělení pohybu je uložené. Přehledy počítají jeho části.'),
  split_cleared: fixed('info', 'Rozdělení je zrušené, pohyb se počítá celý ve své kategorii.'),
  split_unchanged: fixed('info', 'Beze změny, nic se neuložilo.'),
  split_reverted: fixed('success', 'Změna rozdělení je vrácená.'),
  split_failed: (p: FlashPayload) => ({
    kind: 'error' as const,
    text: p.s ?? 'Rozdělení se nepodařilo uložit.',
  }),
  split_template_saved: fixed('success', 'Šablona rozdělení je uložená.'),
  split_template_archived: fixed('info', 'Šablona je archivovaná a už se nenabízí.'),
  split_template_restored: fixed('success', 'Šablona je obnovená.'),
  cash_saved: fixed('success', 'Hotovost je zapsaná.'),
  cash_updated: fixed('success', 'Oprava je uložená.'),
  cash_unchanged: fixed('info', 'Beze změny, nic se neuložilo.'),
  cash_linked: fixed('success', 'Útrata je propojená s výběrem z bankomatu.'),
  cash_unlinked: fixed('info', 'Propojení s výběrem je zrušené.'),
  cash_deleted: fixed('info', 'Záznam hotovosti je smazaný.'),
  cash_reverted: fixed('success', 'Změna hotovosti je vrácená.'),
  cash_duplicate: fixed(
    'info',
    'Tento formulář už byl odeslán a záznam je uložený. Druhý záznam nevznikl.',
  ),
  cash_failed: (p: FlashPayload) => ({
    kind: 'error' as const,
    text: p.s ?? 'Hotovost se nepodařilo uložit.',
  }),
  budget_saved: fixed('success', 'Nastavení rozpočtu je uložené.'),
  budget_unchanged: fixed('info', 'Beze změny, nic se neuložilo.'),
  budget_deleted: fixed('info', 'Mapování je odebrané.'),
  budget_reverted: fixed('success', 'Změna nastavení rozpočtu je vrácená.'),
  budget_duplicate: fixed(
    'info',
    'Tento formulář už byl odeslán a záznam je uložený. Druhý záznam nevznikl.',
  ),
  budget_failed: (p: FlashPayload) => ({
    kind: 'error' as const,
    text: p.s ?? 'Nastavení rozpočtu se nepodařilo uložit.',
  }),
  envelope_saved: fixed('success', 'Obálka je uložená. Žádný bankovní převod nevznikl.'),
  envelope_unchanged: fixed('info', 'Beze změny, nic se neuložilo.'),
  envelope_reverted: fixed('success', 'Změna obálky je vrácená.'),
  envelope_duplicate: fixed(
    'info',
    'Tento formulář už byl odeslán a obálka je uložená. Druhá obálka nevznikla.',
  ),
  envelope_failed: (p: FlashPayload) => ({
    kind: 'error' as const,
    text: p.s ?? 'Obálku se nepodařilo uložit.',
  }),
  review_saved: fixed('success', 'Očekávané výpisy účtu jsou nastavené.'),
  review_unchanged: fixed('info', 'Beze změny, nic se neuložilo.'),
  review_deleted: fixed(
    'info',
    'Očekávané výpisy účtu jsou zrušené; chybějící výpisy se u něj nehlásí.',
  ),
  review_reverted: fixed('success', 'Změna nastavení očekávaných výpisů je vrácená.'),
  review_duplicate: fixed(
    'info',
    'Tento formulář už byl odeslán a nastavení je uložené. Druhé nastavení nevzniklo.',
  ),
  review_failed: (p: FlashPayload) => ({
    kind: 'error' as const,
    text: p.s ?? 'Nastavení očekávaných výpisů se nepodařilo uložit.',
  }),
  summary_saved: fixed('success', 'Nastavení měsíčního souhrnu je uložené.'),
  summary_unchanged: fixed('info', 'Beze změny, nic se neuložilo.'),
  summary_recipient_added: fixed('success', 'Příjemce je přidaný.'),
  summary_recipient_removed: fixed('info', 'Příjemce je odebraný.'),
  summary_reverted: fixed('success', 'Změna nastavení souhrnu je vrácená.'),
  summary_opted_out: fixed(
    'info',
    'Odběr měsíčního souhrnu je zrušený. Další souhrny vám nepřijdou.',
  ),
  summary_opted_in: fixed('success', 'Odběr měsíčního souhrnu je znovu zapnutý.'),
  summary_sent: fixed('success', 'Souhrn je předaný k odeslání.'),
  summary_send_failed: fixed(
    'error',
    'Odeslání se nepodařilo, služba ho odmítla. Záznam zůstal v historii.',
  ),
  summary_duplicate: fixed(
    'info',
    'Tento formulář už byl odeslán. Další e-mail nevznikl; stav je v historii.',
  ),
  summary_failed: (p: FlashPayload) => ({
    kind: 'error' as const,
    text: p.s ?? 'Nastavení souhrnu se nepodařilo uložit.',
  }),
  household_created: fixed('success', 'Domácnost je založená.'),
  household_archived: fixed('info', 'Domácnost je archivovaná. Nikomu se nenabízí, data zůstala.'),
  household_restored: fixed('success', 'Domácnost je obnovená.'),
  owner_changed: fixed('success', 'Vlastník je změněný. Dosavadní vlastník zůstal jako člen.'),
  owner_invalid: fixed('error', 'Vlastník musí být uživatel s povoleným přihlášením do aplikace.'),
  reprocessed: (p: FlashPayload) => ({
    kind: 'info' as const,
    text: `Zpracováno znovu: ${p.n?.souboru ?? 0} ${plural(p.n?.souboru ?? 0, 'výpis', 'výpisy', 'výpisů')}.`,
  }),
} satisfies Record<string, (p: FlashPayload) => Omit<Toast, 'action'>>;

export type FlashKey = keyof typeof MESSAGES;

const isKey = (k: unknown): k is FlashKey => typeof k === 'string' && Object.hasOwn(MESSAGES, k);

/** Ověří tvar cookie; cokoli mimo katalog nebo s nečekanými hodnotami zahodí. */
export function parseFlash(raw: string | undefined): FlashPayload | null {
  if (!raw || raw.length > 2048) return null;
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  if (typeof o.t !== 'string' || !isKey(o.k)) return null;
  const out: FlashPayload = { t: o.t, k: o.k };
  if (o.n !== undefined) {
    if (!o.n || typeof o.n !== 'object' || Array.isArray(o.n)) return null;
    const n: Record<string, number> = {};
    for (const [key, value] of Object.entries(o.n)) {
      if (!/^[a-z]{1,20}$/.test(key) || !Number.isSafeInteger(value) || (value as number) < 0)
        return null;
      n[key] = value as number;
    }
    out.n = n;
  }
  if (o.s !== undefined) {
    if (typeof o.s !== 'string' || o.s.length > 300) return null;
    out.s = o.s;
  }
  if (o.id !== undefined) {
    if (typeof o.id !== 'string' || !/^[A-Za-z0-9_-]{1,100}$/.test(o.id)) return null;
    out.id = o.id;
  }
  if (o.names !== undefined) {
    if (
      !Array.isArray(o.names) ||
      o.names.length > 5 ||
      !o.names.every((x) => typeof x === 'string' && x.length <= 60)
    )
      return null;
    out.names = o.names as string[];
  }
  if (o.r !== undefined) {
    if (
      !Array.isArray(o.r) ||
      o.r.length > BULK_LISTED ||
      !o.r.every(
        (x) =>
          Array.isArray(x) &&
          x.length === 2 &&
          typeof x[0] === 'string' &&
          x[0].length <= BULK_NAME_LENGTH + 1 &&
          typeof x[1] === 'string' &&
          Object.hasOwn(BULK_REASONS, x[1]),
      )
    )
      return null;
    out.r = o.r as [string, BulkReason][];
  }
  return out;
}

const cookieOptions = {
  path: '/',
  httpOnly: true,
  secure: true,
  sameSite: 'Lax',
  prefix: 'host',
} as const;

export function setFlash(
  c: Context<AppEnv>,
  key: FlashKey,
  extra: Omit<FlashPayload, 't' | 'k'> = {},
  tenantId: string = c.get('tenant').tenantId,
): void {
  const payload: FlashPayload = { t: tenantId, k: key, ...extra };
  if (payload.s) payload.s = payload.s.slice(0, 300);
  setCookie(c, COOKIE, JSON.stringify(payload), { ...cookieOptions, maxAge: MAX_AGE });
}

/** Rozsah hlášek stránek Správa domácností mimo rodinu; id rodiny dvojtečku nemá. */
export const ADMIN_FLASH_SCOPE = ':sprava';

/** Hláška z předchozí dávky téhož nahrávání (bez spotřebování), aby šlo sečíst počty. */
export function peekFlash(
  c: Context<AppEnv>,
  scope: string = c.get('tenant').tenantId,
): FlashPayload | null {
  const p = parseFlash(getCookie(c, COOKIE, 'host'));
  return p && p.t === scope ? p : null;
}

type Memo = { payload: FlashPayload | null; claimed: boolean };
const memo = new WeakMap<Request, Memo>();

/**
 * Přečte a smaže hlášku pro aktuální rodinu (jednou za požadavek). Hláška jiné rodiny
 * zůstává do vypršení, aby se neukázala na cizí stránce.
 */
export function readFlash(c: Context<AppEnv>, scope?: string): Memo {
  let m = memo.get(c.req.raw);
  if (!m) {
    const payload = peekFlash(c, scope);
    if (payload) deleteCookie(c, COOKIE, cookieOptions);
    m = { payload, claimed: false };
    memo.set(c.req.raw, m);
  }
  return m;
}

/** Stránka si hlášku vykreslí sama (např. s odkazem Vrátit); layout ji pak nepřidá. */
export function claimFlash(c: Context<AppEnv>): FlashPayload | null {
  const m = readFlash(c);
  m.claimed = true;
  return m.payload;
}

export function toastOf(p: FlashPayload): Toast {
  return MESSAGES[p.k](p);
}

export function messageOf(key: FlashKey, extra: Omit<FlashPayload, 't' | 'k'> = {}): Toast {
  return MESSAGES[key]({ t: '', k: key, ...extra });
}

/** Požadavek z automatického ukládání nebo dávkového nahrávání, který chce JSON místo přesměrování. */
export function wantsJson(c: Context<AppEnv>): boolean {
  return (c.req.header('accept') ?? '').includes('application/json');
}

/**
 * Výsledek formulářové akce: běžné odeslání dostane hlášku a přesměrování (PRG),
 * fetch s `Accept: application/json` stejnou hlášku jako JSON. Same-origin kontrolu
 * dělá `csrf()` a pro JSON požadavky pod /t/ navíc middleware v app.ts ještě před zápisem.
 */
export function formResult(
  c: Context<AppEnv>,
  key: FlashKey,
  location: string,
  extra: Omit<FlashPayload, 't' | 'k'> = {},
): Response {
  if (wantsJson(c)) {
    const t = messageOf(key, extra);
    return t.kind === 'error'
      ? c.json({ ok: false, error: t.text }, 400)
      : c.json({ ok: true, kind: t.kind, message: t.text });
  }
  setFlash(c, key, extra);
  return c.redirect(location, 303);
}

const TOAST_ICON = { success: 'check', info: 'info', warning: 'warning', error: 'error' } as const;
const TIMEOUT: Record<ToastKind, number | null> = {
  success: 5000,
  info: 5000,
  warning: 8000,
  error: null,
};

export function renderToast(t: Toast): string {
  const role = t.kind === 'error' ? 'alert' : 'status';
  const timeout = TIMEOUT[t.kind];
  return (
    `<div class="toast toast-${t.kind}" role="${role}"${timeout ? ` data-timeout="${timeout}"` : ''}>` +
    `${icon(TOAST_ICON[t.kind], 18)}<span class="toast-text">${escape(t.text)}</span>` +
    `${t.action ? `<span class="toast-action">${t.action}</span>` : ''}` +
    '<button type="button" class="toast-close" data-toast-close hidden aria-label="Zavřít oznámení">×</button></div>'
  );
}
