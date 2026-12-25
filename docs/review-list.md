# Ke kontrole a stav importu (RFIN-28)

Stránka `/t/:tenantId/ke-kontrole` (menu Transakce › Ke kontrole, odkaz z bloku „Vyžaduje pozornost“ na přehledu
domácnosti) spojuje na jednom místě, co v datech rodiny chybí nebo nesedí. Stránka **jen čte**: nic nepotvrzuje,
nepáruje, nepřepočítává ani neodmítá. Každá položka má důvod, období, aktuální stav a odkaz na detail nebo stávající
akci (Pohyby, Výpisy, E-maily, Ke schválení); druhá implementace existující akce tu není.

Kód: čistý výpočet pokrytí `apps/web/src/review/coverage.ts` (testy `test/review-coverage.test.ts`), skupiny a dotazy
`review/read.ts`, zápisy nastavení `review/expectations.ts`, stránky `review/routes.ts`, D1 testy `test/review.test.ts`.
Migrace 0030. Žádný nový secret, binding ani cron; MCP seznam nevystavuje.

## Skupiny

Dlaždice ukazují počet v každé skupině, klepnutí otevře stránkovaný seznam (`?skupina=`, `?strana=`, 50 řádků;
strana za koncem se ukáže jako poslední). Počet dlaždice a seznam používají stejnou podmínku a stejný filtr.

| Skupina                                            | Zdroj                                                                                                         | Poznámka                                                                                                                                                                                                                                                                                                                                                                                   |
| -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Pohyby bez typu / bez kategorie                    | `transactions.type IS NULL`, `category_id IS NULL`                                                            | Dvě samostatné skupiny; řádek řekne, zda chybí i druhá hodnota.                                                                                                                                                                                                                                                                                                                            |
| Nespárované vlastní převody                        | `type = 'internal_transfer'`, `pair_id IS NULL`, nenulová částka, protiúčet = jiný vlastní **sledovaný** účet | Převod na nesledovaný vlastní účet se páruje, jen když má účet nahrané pohyby; bez protějšku se nehlásí. Stav: zda nahrané výpisy cílového účtu pokrývají ±3 dny (`PAIR_MAX_DAYS`). Převod mezi měnami se páruje podle přepočtu kurzem ČNB (`amount_czk`, tolerance `PAIR_FX_TOLERANCE` 5 %), jen při vzájemně nejbližší shodě. Párování dál běží jen po importu, při změně účtu a v noci. |
| Oznámení nespárovaná s výpisem / čekající na výpis | `RECONCILIATION_SQL` (RFIN-46) = `missing` / `waiting`                                                        | Sdílený stav s Pohyby a Přehledy. Předběžná platba není důkaz zaúčtování.                                                                                                                                                                                                                                                                                                                  |
| Chybějící výpisy                                   | `statement_expectations` + nahrané výpisy                                                                     | Viz níže; bez nastavení nic.                                                                                                                                                                                                                                                                                                                                                               |
| Výpisy s nesedícím zůstatkem                       | `needs_review`, oba zůstatky z výpisu, `balance_difference <> 0`                                              | Jen nezávislá chyba podle samotného výpisu.                                                                                                                                                                                                                                                                                                                                                |
| Výpisy čekající na účet                            | `needs_review`, účet z výpisu není evidovaný                                                                  | Chybějící podklad; akce Schválit účet a nahrát je ve Výpisech.                                                                                                                                                                                                                                                                                                                             |
| Ostatní výpisy ke kontrole                         | ostatní `needs_review` (např. hodnota portfolia)                                                              |                                                                                                                                                                                                                                                                                                                                                                                            |
| Nepřečtené výpisy                                  | `failed` a nedokončené stavy                                                                                  | Chyba čtení odděleně od chybějícího hesla k PDF.                                                                                                                                                                                                                                                                                                                                           |
| Neověřitelné výpisy                                | `imported` bez počátečního nebo konečného zůstatku (CSV, XLSX)                                                | Ani nesedící, ani potvrzené; jen informace.                                                                                                                                                                                                                                                                                                                                                |
| Pohyby bez přepočtu do Kč                          | cizí měna, `amount_czk IS NULL`                                                                               | Neúplné FX odděleně od výpisů.                                                                                                                                                                                                                                                                                                                                                             |
| Rozdělené platby, které nesedí (RFIN-62)           | `splitInvalidSql` (součet částí ≠ částka pohybu, znaménko, starší vazba hotovosti)                            | Nic se nepřepočítává; pohyb se počítá celý ve své kategorii. Odkaz na editor rozdělení a filtr Pohybů `rozdeleni=nesedi`.                                                                                                                                                                                                                                                                  |
| Návrhy pravidel z oprav                            | `rule_suggestions.status = 'pending'` (RFIN-19)                                                               | Rozhoduje se jen ve Ke schválení.                                                                                                                                                                                                                                                                                                                                                          |
| Chyby a karanténa příjmu e-mailem                  | `inbound_emails`                                                                                              | Jen vlastník (stejně jako stránka E-maily).                                                                                                                                                                                                                                                                                                                                                |
| Doklady k párování (RFIN-36)                       | `document_intakes`                                                                                            | Jen vlastník s transactions read; důvod z docs/documents.md, odkaz na detail párování.                                                                                                                                                                                                                                                                                                     |

U výpisu ke kontrole, jehož období už celé pokrývá jiný nahraný výpis téhož účtu, řádek to řekne, ale položku
neskryje (může jít o jiný výpis se stejným obdobím).

Výpis s nesedícím zůstatkem může vlastník na stránce Výpisy nahrát i přes rozdíl („Nahrát i přes rozdíl“). Přijímá
přesně rozdíl, který viděl (při jiném rozdílu po novém přečtení se nic nenahraje), výpis je pak `imported` s
nenulovou `balance_difference` a poznámkou v `error`, ze seznamu Ke kontrole zmizí a jeho zůstatek zůstává
neověřený (obálky, čisté jmění, opatrovnictví i kontrola úplnosti ho za ověřený neberou).

**Příjem e-mailem** se posuzuje podle aktuálního propojeného výsledku RFIN-48 (stejně jako stav „ke kontrole“ na
stránce E-maily): příloha s otiskem `sha256` podle aktuálního řádku `statements`, takže chyba vyřešená pozdějším
nahráním téhož souboru se nehlásí; starší výsledek bez otisku je jen historie a nehlásí se. Nepovolený odesílatel
(karanténa) za posledních 30 dní jako odznak E-mailů. Tělo e-mailu, úryvek ani klíč R2 se nezobrazují nikomu.

## Filtry

`od`/`do` (měsíce `YYYY-MM`, volitelné, celé kalendářní měsíce), účet a osoba (aktuální vlastník účtu, `bez` = účet
bez vlastníka). Pohyby se filtrují datem zaúčtování, výpisy překryvem období (bez období datem přijetí), chybějící
výpisy překryvem kalendářního období, e-maily datem přijetí. Na návrhy pravidel se filtr nevztahuje, na e-maily jen
období; stránka to u skupiny řekne. Výpis bez určeného účtu (nepřečtený, čekající na účet) při filtru účtu či osoby
vypadne. Neplatné období vrací HTTP 400.

## Chybějící pravidelný výpis

Tvrdí se jen pro účet s výslovným nastavením v `statement_expectations` (jedno na účet):

- `frequency` monthly / quarterly / yearly – **kalendářní** měsíc, čtvrtletí, rok,
- `tracking_from` – začátek sledování (2000–2100); období před ním se nekontrolují, období, do kterého připadá,
  jen od tohoto dne,
- `grace_days` – 0–90 dní po konci období, než se chybějící výpis nahlásí.

Období je splatné, když `konec + lhůta < dnes` (Europe/Prague); neukončené období ani období ve lhůtě se nehlásí.
U zrušeného účtu (`closed_at`) se kontroluje nejvýš do data zrušení. Požadovaná část období musí být celá pokrytá
**sjednocením** intervalů nahraných výpisů (`status = 'imported'`, období vyplněné); překrývající se výpisy se slučují,
dny se nesčítají, takže dvojitý výpis první půlky měsíce nezakryje chybějící druhou půlku. Řádek uvede chybějící
úseky a nezpracovaný výpis (ke kontrole, chyba), který období překrývá. Neověřitelný CSV výpis období pokrývá
(je nahraný), ověřitelnost se hlásí zvlášť.

**Aktivace:** výchozí stav je „nenastaveno“; bez nastavení se u účtu nic nehlásí (žádné falešné alarmy, žádný
předpoklad měsíčních výpisů pro bankovní, investiční či nesledované účty). Reálná nastavení zadá vlastník privátně na
stránce `/ke-kontrole/ocekavane-vypisy`; do repozitáře ani migrací nepatří.

## Zápisy

- Jen aktuální vlastník (`transactions:write`, `currentOwnerGuard` ve stejné D1 dávce), CSRF hlídá globální `csrf()`.
- Každá změna je sada `applyChanges` (`source: 'ui'`, popisy `REVIEW_DESCRIPTIONS`) s auditem; vrácení
  `POST /ke-kontrole/sady/:id/vratit` přijme jen sadu s jedním z těchto popisů. Hláška po uložení nabídne Vrátit,
  stránka nastavení ukazuje posledních 10 změn.
- **Opakované odeslání**: formulář nového nastavení nese náhodné `pozadavek`, uložení vloží `review_form_requests`
  ve stejné dávce; druhé odeslání (i souběžné nebo po vrácení sady) nic nevytvoří. `UNIQUE (tenant_id, account_id)`
  brání druhému nastavení téhož účtu.
- **Zastaralý formulář**: úprava a zrušení nesou snímek `stav` (účet, četnost, začátek, lhůta); server ho porovná
  a stejný snímek je CAS guardem v dávce. Účet musí patřit rodině a nebýt zrušený (guard `closed_at IS NULL`).
- Zrušení sledování je za `confirmAction` (`potvrzeno=1`).

## Oprávnění

Stránku otevře `transactions:read` (vlastník, člen, host s modulem transakcí); host bez něj dostane 403 a položku menu
nevidí. Skupinu příjmu e-mailem vidí jen vlastník. Nastavení čte každý se `transactions:read`, mění jen vlastník.

## Meze

- Nespárovaný převod se hledá jen u pohybů označených jako vlastní převod s protiúčtem; ručně přeřazený pohyb párování
  nepřepisuje a seznam ho nehlásí.
- Kontrola zůstatku je jen uvnitř jednoho výpisu; návaznost konečného a dalšího počátečního zůstatku mezi výpisy se
  nekontroluje.
- Navázaný pohyb (`statement_id`) neznamená, že jsou nahrané všechny výpisy účtu.
- Hotovost se do skupin bez kategorie nepočítá.
- Převody a chybějící výpisy se vyhodnocují v aplikaci: nejvýš 5000 kandidátních převodů a 20 000 výpisů rodiny,
  1300 období na účet; víc = upozornění na neúplný seznam a `+` u počtu.

## Nasazení a rollback

Migrace 0030 jen přidá dvě prázdné tabulky; nic se nebackfilluje. Starší Worker je ignoruje a sady s entitou
`statement_expectations` nevrátí (neznámá entita). Tabulky jsou v nočním exportu D1 i v záloze rodiny na Disk.
