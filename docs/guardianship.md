# Opatrovnictví: podklad k ročnímu vyúčtování (RFIN-39)

Stránka `/t/:tenantId/opatrovnictvi` (menu Opatrovnictví), roční podklad `/opatrovnictvi/:rok?k=YYYY-MM-DD`,
export `/opatrovnictvi/:rok/export.csv` a MCP nástroje `get_guardianship_report` a `propose_guardianship_changes`.
Čte i zapisuje **jen aktuální vlastník** domácnosti; člen ani host modul nevidí (ani v menu), MCP nástroje vlastníka
ověřují při každém volání. Opatrovanec má vlastní domácnost, opatrovník je jejím vlastníkem; žádný přístup k jiné
domácnosti ani k jejím bankovním údajům nevzniká.

Kód: čistý výpočet `apps/web/src/guardianship/compute.ts` (testy `test/guardianship-compute.test.ts`), čtení
`guardianship/read.ts`, návrhy `guardianship/domain.ts` + `guardianship/schema.ts`, politika `guardianship/policy.ts`
(`mcp_guardianship_v1`), stránky a CSV `guardianship/routes.ts`, MCP `guardianship/tools.ts`, D1/MCP/HTTP testy
`test/guardianship.test.ts`. Migrace 0036, jen nové tabulky a triggery, bez backfillu. Žádný nový secret, binding
ani cron.

**Výstup je jen podklad – návrh k přepsání.** Není ověřeným soudním formulářem ani podaným vyúčtováním; aplikace nic
nikam neodesílá. Upozornění je na stránce, v tisku, v CSV i ve výstupu MCP.

## Evidence (vše jen v D1)

- `guardianship_settings`: zapnutí modulu, označení opatrovance a spisová značka (volný text vlastníka), poznámka.
  Bez zapnutí se nic nepočítá ani nenavrhuje (kromě sady, která modul zapíná).
- `guardianship_lines`: výstupní řádky výkazu (`income`/`expense`), pořadí, archivace. Žádné názvy v kódu.
- `guardianship_line_mappings`: kategorie → řádek; kategorie nejvýš jednou, druh řádku musí sedět (trigger).
  Druh řádku s mapováním nebo náklady nejde změnit.
- `guardianship_costs`: náklad hrazený opatrovníkem – datum vzniku, účel, druh (`cost`/`travel`), částka > 0 a měna,
  plátce (text, volitelně osoba), povinný zdroj (`source_ref`), volitelně doklad RFIN-35 a výdajový řádek.
  Cestovné je doložená částka schválená vlastníkem, nikdy sazba z tabulky. Odhad ani přiznaný nárok není platba.
- `guardianship_settlements`: skutečný bankovní pohyb domácnosti jako dorovnání (kopie účtu, dne, částky se
  znaménkem a měny; trigger ji porovná s pohybem, vlastní převod odmítne). `UNIQUE (tenant_id, transaction_id)`
  a triggery v obou směrech proti úhradám smluv, splátkám, předplatným, platbám účastníků a investičním tokům.
- `guardianship_allocations`: rozpis dorovnání na náklady. Měna = nákladu = dorovnání; součet na dorovnání ≤ |částka|;
  čisté proplacení nákladu (odchozí +, vratka −) v mezích 0 … částka nákladu po každém vložení, změně i smazání
  přiřazení a po změně částky nákladu. Vše triggery, takže drží i při souběžně schválených sadách a při undo; trigger
  kontroluje každý řádek, proto návrh ověřuje i stav po každé operaci sady (pořadí operací záleží).
- Pohyb s dorovnáním nejde změnit na vlastní převod ani mu změnit účet, den, částku či měnu (trigger
  `transaction_guardianship_settlement` na `transactions`); autosave vrátí českou chybu 409, párování vlastních
  převodů takový pohyb vynechá. Nejdřív je třeba dorovnání odpojit. Úhrady smluv, splátky a úhrady předplatných
  stejnou ochranu na straně pohybu zatím nemají (follow-up).
- `guardianship_narratives`: slovní části za rok (titulek + text), jen ručně; z pohybů se nic neodvozuje.

Zápisy jsou neměnné návrhy (`proposeGuardianship`, nejvýš 50 operací, jeden záznam nejvýš jednou v sadě) se snapshoty
odkazů (řádky, náklady, dorovnání, kategorie, osoby, doklady, pohyby); potvrzuje je vlastník v náhledu sady
(`/zmeny/:id`) nebo přes `apply_changes`. Undo znovu ověřuje snapshoty (měna nákladu, částka a měna dorovnání) ve
stejné D1 dávce. Dorovnání a přiřazení se jen vkládají a mažou; odpojení dorovnání smaže i jeho přiřazení. Hromadné
párování není, proto ani otisk vstupů.

## Výpočet podkladu

- Rok a datum „k“ (`asOf`, výchozí dnešek nebo konec roku); datum mimo rok je chyba. Před koncem roku je podklad
  neúplný (`period_open`).
- Zůstatky po účtech z výpisů v aktivním období účtu v roce (od začátku roku či otevření účtu do `asOf` či zrušení,
  rozšířeném o dny s pohyby; stejné období jako pokrytí): počáteční = konečný zůstatek výpisu končícího den před
  začátkem nebo počáteční zůstatek výpisu začínajícího prvním dnem; konečný obdobně ke konci období. Ověřený jen importovaný výpis s oběma zůstatky a nulovou
  odchylkou; jinak `unverified`, žádný výpis `missing`, rozdílné hodnoty `conflict`. Kalendářní dny včetně
  přestupných let a konců měsíců.
- Bez sledovaného účtu otevřeného v období je podklad neúplný (`no_accounts`).
- Pokrytí: sjednocení období naimportovaných výpisů účtu (`status = 'imported'`, stejně jako pokrytí v RFIN-28;
  `gaps` z `review/coverage.ts`) musí pokrýt rok do `asOf` v otevřeném období účtu. Úsek bez výpisu je blokující
  mezera `statement_coverage` s daty, úsek doložený jen výpisem ke kontrole (`needs_review`, pohyby nenaimportované)
  blokující `statement_pending` („výpis čeká na kontrolu“). Takový výpis slouží jen k diagnostice zůstatků
  (neověřený). Neúspěšné a duplicitní výpisy se nepočítají vůbec. Stačí čtvrtletní i roční výpisy.
- Návaznost: konečný − počáteční − součet pohybů účtu v jeho měně za rok a za každý naimportovaný výpis uvnitř
  období; rozdílné zůstatky na kterékoli hranici výpisů jsou rozpor. Měsíční přehled je jen informace; měsíc bez
  zůstatků se nevyžaduje. Neznámý zůstatek je neznámý, nikdy nula.
- Příjmy a výdaje z `LEDGER_SQL` (hotovost a výběry jako v Přehledech) podle mapování kategorií; nenamapované jdou do
  „Nezařazené příjmy/výdaje“ (blokující mezera), pohyb bez typu také. Vlastní převody (`internal_transfer`) jsou
  vyloučené a vypsané zvlášť, investice, mimořádné a převody mezi rodinami také zvlášť. Pohyby dorovnání do příjmů
  a výdajů nevstupují.
- Náklady opatrovníka patří do roku vzniku. Proplaceno = přiřazení z dorovnání do `asOf`, později zaplacené je
  „proplaceno později“; částečné proplacení, vratka i platba v dalším roce rok nákladu nemění a nezapočítají se dvakrát.
  Dorovnání nákladů jiných let se vypíše zvlášť. Nepřiřazený zbytek dorovnání je mezera. Příspěvek ani předplatné
  není automatické proplacení.
- Úhrady předplatných z karty jiné domácnosti (RFIN-32) se jen vypíší (zmrazené údaje vazby), bez čtení cizí domácnosti.
- Částky po měnách v nejmenších jednotkách; Kč jen z `transactions.amount_czk` (kurz ČNB ke dni pohybu, uvedený
  zdroj). Chybí-li kurz u kteréhokoli vykázaného pohybu (i vlastní převody, investice, mimořádné a převody mezi
  rodinami), je Kč neznámé a podklad neúplný (`fx_missing`, blokující); náklady opatrovníka v cizí měně
  se nepřepočítávají, takže součet v Kč je neznámý a podklad také neúplný (`fx_costs`, blokující).
- `complete` = žádná blokující mezera. Každý řádek odkazuje na zdrojové pohyby (`/pohyby?id=…`) nebo náklady.

## Co znamená úplný

`complete` = žádná blokující mezera. Každý vstup do součtů má kontrolu, která úplnost podmiňuje:

| Vstup                                                           | Co ho dokládá (blokující mezery)                                                                                                                                                                                                                                                                                                                                                                                                         |
| --------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Bankovní pohyby sledovaného účtu (i hotovost navázaná na výběr) | pokrytí roku naimportovanými výpisy v otevřeném období účtu, rozšířeném o dny s pohyby (`statement_coverage`, `statement_pending`); doložený počáteční a konečný zůstatek aktivního období účtu (`balance_missing`/`unverified`/`conflict`); návaznost za toto období (`continuity_mismatch`) a za každý výpis (`statement_mismatch`); shodné zůstatky na hranicích výpisů (`balance_conflict`); pohyby v měně účtu (`account_currency`) |
| Pohyby nesledovaného účtu                                       | do součtů nevstupují; jen informace `unchecked_excluded` s odkazy                                                                                                                                                                                                                                                                                                                                                                        |
| Hotovost bez vazby na výběr                                     | ruční evidence, ve výdajích je; jen informace `cash_manual` (výpisem ji ověřit nelze)                                                                                                                                                                                                                                                                                                                                                    |
| Zařazení pohybů                                                 | typ (`untyped`) a potvrzené mapování kategorie na řádek (`unmapped`)                                                                                                                                                                                                                                                                                                                                                                     |
| Kurz na Kč                                                      | `fx_missing` u každého pohybu kontrolovaného účtu (příjmy, výdaje, převody, investice, mimořádné, mezi rodinami, dorovnání i bez typu); `fx_costs` u nákladů opatrovníka v cizí měně                                                                                                                                                                                                                                                     |
| Náklady opatrovníka                                             | povinný zdroj (DB), výdajový řádek (`unmapped`), měna (`fx_costs`); proplacení jen přiřazením dorovnání                                                                                                                                                                                                                                                                                                                                  |
| Dorovnání                                                       | skutečný pohyb (triggery), z účtu kontrolovaného v tomto podkladu, u dřívějšího dorovnání aspoň ze sledovaného účtu (`settlement_unchecked`); celé přiřazené (`settlement_unallocated`)                                                                                                                                                                                                                                                  |
| Účty                                                            | aspoň jeden kontrolovaný účet (`no_accounts`)                                                                                                                                                                                                                                                                                                                                                                                            |
| Období                                                          | rok uzavřený k `asOf` (`period_open`)                                                                                                                                                                                                                                                                                                                                                                                                    |

Úhrady předplatných z cizí karty a proplacení nákladů jiných let se jen vypisují a do součtů nevstupují.

## Výstup

Formulář dorovnání nabízí všechny volné pohyby roku (ne hotovost, ne už započtené) s filtrem podle měsíce, textu
(protistrana, účet, kategorie, ID) a částky (celá nebo přesná), po 100 na stranu s odkazy na další strany a výslovným
„Zobrazeno X–Y z Z“; žádný pohyb se tiše nevynechá.

Stránka je tisknutelná (tisk skryje menu a formuláře; sbalené zdroje se tisknou jen rozbalené). CSV má BOM,
středníky, desetinnou čárku s počtem desetinných míst podle měny (JPY 0, KWD 3, sloupec Kč 2), `no-store`, přílohu a ochranu proti vzorcům (záporná čísla zůstávají čísly). CSV obsahuje vše, co stránka:
hlavičku, stav, blokující mezery i informace se zdroji, zůstatky a návaznost po účtech i měsících, řádky a součty
příjmů a výdajů, měsíce, vlastní převody a ostatní pohyby mimo příjmy a výdaje (investice, mimořádné, mezi rodinami)
se zdrojovými pohyby, náklady opatrovníka se součty, dorovnání s přiřazeními, proplacení nákladů jiných let, platby
jiné rodiny a slovní části. MCP výstup prochází společným maskováním.

## Nasazení a rollback

Migrace 0036 je jen rozšíření. Starý Worker nové tabulky ignoruje, ale triggery 0036 zůstávají a brání tomu, aby starý
kód zabral pohyb už použitý jako dorovnání (to je žádoucí). Rollback Workeru proto stačí; tabulky se nemažou.

## Otevřené a odložené

- Přístup člena domácnosti (jen čtení) – nyní jen vlastník.
- Opačný pohled přes domácnosti (platby z účtu opatrovance evidované jinou domácností) se nečte; navazuje na
  nedodané párování převodů mezi rodinami (RFIN-20).
- Přepočet nákladů opatrovníka v cizí měně, hromadné párování dorovnání, šablona konkrétního soudního formuláře.
