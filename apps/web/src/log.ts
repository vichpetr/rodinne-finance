/**
 * Popis chyby pro log bez dat rodiny. Text zprávy knihoven a runtime často obsahuje vstup
 * (JSON.parse, new URL, hodnoty parametrů D1), proto se z něj bere jen jméno chyby a místo v kódu.
 * Zprávy D1 zůstávají kvůli diagnostice, ale bez hodnot v uvozovkách.
 */
export function errorSummary(error: unknown): string {
  if (!(error instanceof Error)) return typeof error;
  const frames = (error.stack ?? '')
    .split('\n')
    .filter((line) => /^\s+at /.test(line))
    .slice(0, 3)
    .map((line) => line.trim());
  const d1 = /^D1_[A-Z_]+:/.test(error.message)
    ? `: ${error.message.replace(/'[^']*'|"[^"]*"/g, '…').slice(0, 300)}`
    : '';
  return [`${error.name}${d1}`, ...frames].join(' | ');
}

/**
 * D1 odmítla dotaz kvůli vytížení (fronta, limit CPU v desetisekundovém okně, reset po překročení).
 * Není to chyba dat ani kódu požadavku; za chvíli projde.
 */
export function isDatabaseBusy(error: unknown): boolean {
  return (
    error instanceof Error &&
    /D1_[A-Z_]*:.*(overloaded|exceeded its CPU time limit|was reset|too many requests queued)/i.test(
      error.message,
    )
  );
}

/** Doporučená pauza před dalším pokusem, když je D1 přetížená (sekundy). */
export const BUSY_RETRY_AFTER = 10;
