import { parseFlash, toastOf, type FlashPayload, type Toast } from '../../src/flash';

const NAME = '__Host-rf_flash=';

/** Hodnota flash cookie z odpovědi (ověřená stejně jako na serveru), nebo null. */
export function flashOf(res: Response): FlashPayload | null {
  const header = res.headers
    .getSetCookie()
    .find((c) => c.startsWith(NAME) && !/max-age=0/i.test(c));
  if (!header) return null;
  return parseFlash(decodeURIComponent(header.slice(NAME.length).split(';')[0]!));
}

export function toastFrom(res: Response): Toast | null {
  const p = flashOf(res);
  return p ? toastOf(p) : null;
}

/** Cookie hlavička, která pošle flash z odpovědi do dalšího požadavku. */
export function flashCookie(res: Response): string {
  const header = res.headers.getSetCookie().find((c) => c.startsWith(NAME));
  return header ? header.split(';')[0]! : '';
}

/** Chyba formulářové akce: návrat (303) s chybovou hláškou místo holého textu; vrací text hlášky. */
export function formError(res: Response): string | null {
  if (res.status !== 303) return null;
  const t = toastFrom(res);
  return t?.kind === 'error' ? t.text : null;
}
