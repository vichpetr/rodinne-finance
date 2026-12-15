# Rozpočet a pronajímaná nemovitost (RFIN-27)

Stránka `/t/:tenantId/rozpocet` (menu Přehledy › Rozpočet, odkaz z Přehledů) navazuje na Přehledy (RFIN-26) a jejich
grafy nemění. Ukazuje pravidelné platby zvlášť po měsíční, čtvrtletní a roční frekvenci, nahodilé, mimořádné a
neurčené výdaje a výsledek pronajímaných nemovitostí. Čte každý s `transactions:read`, nastavuje jen aktuální vlastník.

Kód: čistý výpočet `apps/web/src/budget/compute.ts` (bez přístupu k datům, testy `test/budget-compute.test.ts`),
dotazy `budget/read.ts`, zápisy `budget/domain.ts`, stránka `budget/routes.ts`, D1 testy `test/budget.test.ts`.
Migrace 0029. Žádný nový secret, binding ani cron; MCP rozpočet zatím nevystavuje.

## Období a filtry

`od`/`do` jsou celé kalendářní měsíce (1–240, vzestupně), výchozí je celý aktuální rok (Europe/Prague). Účet a osoba
mají stejný význam jako v Přehledech (`LEDGER_SQL`, osoba bankovního pohybu = vlastník účtu, hotovost = osoba záznamu).
U evidovaných plateb filtr účtu vybírá platící účet předplatného a filtr osoby plátce. Neplatné období vrací HTTP 400,
nebezpečné částky nebo přetečení součtu HTTP 422 bez částek.

## Pravidelné platby: očekávání a skutečnost

**Očekávání** vychází jen z potvrzené evidence pravidelných plateb, tedy z předplatných (RFIN-32, `subscriptions` a
`subscription_prices`); rozpočet žádnou paralelní evidenci částek ani sazeb nevede. Pro každou splatnost v období se
použije cena platná k jejímu datu (`allExpectations`), s respektem k ukončení, přerušení a změnám ceny:

- roční platba je jednou ročně celou částkou, čtvrtletní čtyřikrát; nic se nepřepočítává na měsíce ani nenásobí
  dvanácti (žádná dvojí normalizace),
- „Roční očekávaný náklad“ = součet splatností za 12 měsíců od začátku zvoleného období,
- „Z toho splatné do dneška“ odliší neúplný rok: zaplaceno porovnávejte s ním, ne s celým obdobím,
- splatnost bez ceny je neznámá a je uvedena počtem („bez ceny: n“), nikdy jako nula,
- očekávání v cizí měně se nepřepočítává; měny se nesčítají.

Předpoklad ani plán nejsou zaplacený pohyb a do zaplacených částek nevstupují. Host definice předplatných nevidí
(stejně jako v RFIN-33 nevidí cizí řádky); vidí jen skutečné pohyby a upozornění.

**Skutečně zaplaceno** jsou pohyby z `LEDGER_SQL` s typem výdaj (banka i hotovost; útrata propojená s výběrem se
nezapočte dvakrát, viz docs/cash.md). Vratka v kategorii výdaje je kladná a částku sníží („po vratkách“). Část
rozpočtu pohybu:

1. typ Mimořádné → vlastní část Mimořádné pohyby (výdaje a příjmy/vratky zvlášť), mimo běžné výdaje,
2. pohyb spárovaný jako úhrada předplatného rodiny (`subscription_payments`) → frekvence předplatného (vlastník ji
   potvrdil párováním); liší-li se od `transactions.recurrence`, stránka to ukáže jako upozornění,
3. jinak `transactions.recurrence`: monthly/quarterly/yearly → příslušná frekvence, irregular/one_off → Nahodilé a
   jednorázové, prázdná → Neurčená pravidelnost (neznámá, ne nula ani nahodilá; patří sem i hotovost).

Původ pravidelnosti je u každého řádku vidět: spárovaná úhrada, potvrzená (výslovná nebo starší hodnota) a odhad
detekce (`recurrence_source = 'detected'`), který je navíc v souhrnu uveden zvlášť. Detekce RFIN-21 výslovnou hodnotu
nikdy nepřepíše (to hlídá `plan()` v `changes.ts`); rozpočet ji jen čte.

Částky jsou celé haléře po měnách (BigInt), Kč jen z uloženého `amount_czk` nebo CZK; chybějící přepočet se počítá a
součet v Kč je označen jako známý mezisoučet (stejně jako v Přehledech).

## Splátky úvěrů (RFIN-64)

Samostatná sekce „Splátky úvěrů“ ukazuje, kolik peněz bude potřeba na splátky v **aktuálním a příštím kalendářním
měsíci** (Europe/Prague), nezávisle na zvoleném období a filtrech účtu a osoby. Součty rozpočtu ani výpočet
pravidelných plateb nemění. Čistý výpočet `budget/loans.ts` (testy `test/budget-loans.test.ts`), dotaz
`loanBudgetData` v `budget/read.ts`, HTTP testy `test/budget-loans-http.test.ts`. Bez migrace: čte jen `loans`,
`loan_payments` a `fx_rates` z RFIN-37.

- **Které úvěry:** jen úvěry (`direction = 'liability'`) rodiny, které v daném měsíci nejsou uzavřené
  (`closed_on` prázdné nebo po konci měsíce), nejsou po splatnosti (`maturity_on` prázdné nebo nejdřív první den
  měsíce) a jsou založené (`opened_on` prázdné nebo nejpozději poslední den měsíce). **Pohledávky se nezahrnují**
  (rozhodnutí kvůli jednoduchosti: sekce odpovídá jen na otázku, kolik se bude platit).
- **Očekávaná splátka:** evidovaná pravidelná splátka úvěru (`installment_amount` + den); den po konci měsíce se
  zkrátí na poslední den (únor 28/29, 30denní měsíce) stejně jako v kalendáři (`dueDate`). Bez ní odhad z poslední
  pravidelné splátky v `loan_payments` do dneška (podle data, při shodě podle ID; částka v měně úvěru), označený
  „odhad z poslední platby“, se splatností „neurčeno“. Bez obojího je splátka „neznámá“: počítá se zvlášť (počet),
  nikdy jako nula.
- **Stav v měsíci:** „zaplaceno“ (s částkou), je-li v `loan_payments` pravidelná splátka s datem v tom měsíci;
  jinak „čeká“, v aktuálním měsíci „po splatnosti“, když den splatnosti už minul (jen u evidované splátky, odhad
  splatnost nezná). Mimořádné úhrady pravidelnou splátku nenahrazují, uvádějí se jen pro informaci.
- **Součty po měnách:** očekáváno celkem, zaplaceno, zbývá zaplatit (očekávané splátky nezaplacených úvěrů) a počty
  neznámých a odhadnutých splátek; BigInt v nejmenších jednotkách, měny se nesčítají. Kč jen kurzem ČNB z `fx_rates`
  k **dnešku** pro oba měsíce (`rateAt`/`toCzk` z Čistého jmění: poslední kurz nejvýš 10 dní starý, nejmenší
  jednotky měny); kurz budoucího dne neexistuje. Chybí-li kurz, Kč je známý mezisoučet se seznamem měn bez kurzu.
- **Oprávnění:** stránka dál vyžaduje `transactions:read`; sekce se zobrazí jen čtenáři s modulem `networth`
  (vlastník, člen, host s modulem „čisté jmění“). Host bez něj sekci vůbec nevidí, ani součty, ani názvy úvěrů
  a protistrany. Odkaz vede na detail úvěru v Čistém jmění.

## Pronajímaná nemovitost

Nastavitelná evidence v D1 (migrace 0029), v kódu nejsou žádné názvy, kategorie ani částky:

- `rental_properties`: název, poznámka, `archived` (nemovitost se nemaže; archivovaná nepřijme nové mapování).
- `rental_property_mappings`: role (`rent` nájemné, `association` SVJ a správa, `energy`, `repairs`, `other_cost`,
  `loan_interest`, `loan_principal`, `loan_payment` = splátka bez rozdělení), kategorie, volitelně jen jeden účet,
  platnost `valid_from`–`valid_to` a výslovný podíl `share_numerator/share_denominator` (0 < n ≤ d ≤ 1 000 000)
  s povinným dokladem `share_evidence` (smlouva, rozpis úvěru, vyúčtování). Kontroly jsou i v D1 (CHECK, cizí klíče
  do téže rodiny).

Pohyb se zahrne, když jeho kategorie, datum a účet odpovídají **právě jednomu** mapování nemovitosti s podílem. Jinak
se vypíše mezi vyloučenými s důvodem: převod mezi vlastními účty nebo rodinami (`internal_transfer`,
`tenant_transfer` nikdy nejsou nájemní příjem ani náklad), mimo platnost, jiný účet, víc mapování téže nemovitosti,
podíl nenastaven, nebo součet podílů všech nemovitostí na pohybu nad celek. Poměr se nikdy neodhaduje z popisu
pohybu. **Aktivace:** bez ověřeného podílu je role „nenastaveno“, stránka vyzve vlastníka k nastavení, ale nic
neblokuje.

Podíl: `splitShare` zaokrouhlí `amount × n / d` na nejbližší haléř (polovina od nuly, BigInt) a zbytek domácnosti
dopočte odečtením, takže podíl + zbytek je vždy původní částka; Kč se dělí stejně ze `amount_czk`.

Výsledek po měnách (a v Kč se známým mezisoučtem):

- **Provozní výsledek** = nájemné + SVJ + energie + opravy + ostatní náklady (se znaménky: příjmy kladně, náklady
  záporně, vratka nákladu ho sníží).
- **Peněžní tok po splátce úvěru** = provozní výsledek + úrok + jistina + nerozdělené splátky.
- Je-li splátka rozdělená (mapování na úrok a jistinu, např. když banka účtuje zvlášť), zobrazí se obě složky; u
  nerozdělené splátky stránka přizná, že úrok nelze vyčíslit. Chybí-li mapování úvěru, řekne to.
- Nejde o účetní ani daňový zisk: jen doložené platby ve zvoleném období, bez odpisů, časového rozlišení a záloh.

Detail nemovitosti `/rozpocet/nemovitosti/:id` vypíše zahrnuté pohyby (podíl, část nemovitosti, zbytek domácnosti,
odkaz na pohyb) i vyloučené pohyby v mapovaných kategoriích s důvodem, po 500 řádcích; vyhodnotí se nejvýš 5000
zdrojových pohybů (víc = upozornění na neúplnost, zužte období).

## Zápisy

- Jen aktuální vlastník (`transactions:write`, `currentOwnerGuard` ve stejné D1 dávce), CSRF hlídá globální `csrf()`.
- Každá změna je sada `applyChanges` (`source: 'ui'`, popisy `BUDGET_DESCRIPTIONS`) s auditem; vrácení
  `POST /rozpocet/sady/:id/vratit` přijme jen sadu s popisem rozpočtu (`revertChangeSet`, konflikt = chyba). Po
  uložení nabídne hláška „Vrátit“, stránka ukazuje posledních 10 změn.
- **Opakované odeslání**: formulář nové nemovitosti a nového mapování nese náhodné `pozadavek`; uložení vloží
  `budget_form_requests` (`PRIMARY KEY (tenant_id, request_id)`) ve stejné dávce, takže druhé odeslání (i souběžné nebo
  po vrácení sady) nic nevytvoří. Řádky se nemažou a jsou součástí zálohy rodiny.
- **Zastaralý formulář**: úprava nemovitosti, úprava i odebrání mapování nesou povinný snímek `stav` (všechna pole,
  jak je stránka zobrazila). Server ho porovná s aktuálním řádkem a stejný snímek je CAS guardem v D1 dávce zápisu;
  druhá karta nic nepřepíše a dostane českou chybu. Nová či změněná kategorie musí být aktivní (guard `archived = 0`),
  nemovitost nového mapování nearchivovaná (guard), účet a kategorie z téže rodiny (cizí klíč).

## Meze

- Nevyčísluje očekávání plateb, které nejsou evidované jako předplatné; skutečné pohyby se ale ukážou podle své
  pravidelnosti. Odhad detekce se do frekvence počítá, ale je vždy označen.
- Katalog kategorií (sloučení, archivace) mapování nemovitostí nepřepisuje: mapování na archivovanou kategorii stránka
  označí a vlastník ho musí upravit, jinak se nové pohyby nástupnické kategorie nezapočtou.
- Pohyb placený jinou rodinou (sdílené předplatné) je v očekávání a potvrzených úhradách předplatného, ne mezi
  skutečnými pohyby této rodiny.
- Vratka, která není ve stejné kategorii (nebo je typu příjem), výdaj nesníží.
- Splátky úvěrů jsou jen tento a příští měsíc; pohledávky (příjmy ze splátek) sekce neukazuje.

## Nasazení a rollback

Migrace 0029 jen přidá tři prázdné tabulky a index; nic se nebackfilluje. Rollback Workeru může schéma ponechat:
starší Worker tabulky ignoruje a sady s jejich entitami nevrátí (neznámá entita). Down migrace se nespouští.
