# Předplatná (RFIN-32)

Evidence služby, ceny a měny, frekvence, plátce, platícího účtu nebo karty, účastníků a podílů, platnosti a další
očekávané platby. Očekávaná platba se vždy počítá z definice a nikdy se neukládá: není to zaplacený pohyb a
nevstupuje do příjmů a výdajů. Úhradou je jen skutečný bankovní pohyb, který vlastník výslovně potvrdí.

Kód: čistá logika `apps/web/src/subscriptions/schedule.ts` (frekvence, cenová historie, podíly, párování, bez
přístupu k datům), čtení `subscriptions/read.ts`, návrhy změn `subscriptions/domain.ts` a `schema.ts`, guardy
zdrojové rodiny `subscriptions/external.ts`, stránka `subscriptions/routes.ts` (`/t/:tenantId/predplatna`), MCP
`subscriptions/tools.ts`. Migrace 0026, politika `mcp_subscriptions_v1` (`subscriptions/policy.ts`).

## Model (migrace 0026)

Všechny tabulky mají klíč `(tenant_id, id)`, takže ID zvolené klientem nekoliduje s jinou rodinou. Částky jsou
celé nejmenší jednotky uvedené měny (bezpečný integer), zobrazení přes BigInt podle desetinných míst měny.

- `subscriptions`: `name`, `frequency` (monthly/quarterly/yearly), `status` (active/paused/ended), `valid_from`
  (první splatnost), `valid_to` (poslední den platnosti, u ukončeného povinný), `pauses` (JSON `[{from, to|null}]`,
  nejvýš 50), `payer_person_id`, platící účet buď vlastní `account_id`, nebo `source_tenant_id` +
  `source_account_id` (účet či karta jiné spravované rodiny), identita protistrany `counterparty_account`,
  `counterparty_name`, `counterparty_key` (normalizovaná stejně jako `recurring_series.counterparty_key`), `vs`, `note`.
- `subscription_prices`: `valid_from`, `amount` (> 0), `currency`. Jen insert/delete, nikdy update: změna ceny je
  nový řádek s pozdějším datem, jeden řádek na den. Cena platí od data do další ceny, takže nová cena nepřepočítá
  dřívější období. Smazání řádku je jen oprava chyby a je vidět v auditu.
- `subscription_participants`: `name` (volný text, i člověk mimo domácnost, bez přihlášení), volitelně `person_id`,
  podíl buď přesný zlomek `share_numerator/share_denominator` (0 < n ≤ d ≤ 1 000 000), nebo pevná částka
  `share_amount` + `currency`; `valid_from`/`valid_to`. Součet poměrných podílů v žádném dni nepřesáhne celek
  (kontrola přesně BigInt zlomky; každý řádek předplatného, ceny, účastníka i úhrady smí sada změnit nejvýš jednou,
  což hlídá návrh i plánovač, při návrhu i znovu při schválení a vrácení nad aktuálními účastníky; otisk kolekce
  účastníků ve stejné D1 dávce odmítne souběžnou změnu). Stejně se změna rozvrhu (konec, přerušení, frekvence,
  začátek) při schválení i vrácení ověří proti aktuálně spárovaným úhradám s otiskem jejich kolekce: úhrada
  spárovaná po návrhu nesmí zůstat mimo očekávané období. Totéž platí pro změnu platící rodiny či účtu: každá
  spárovaná úhrada musí pocházet z nového platícího účtu. Naopak každá vkládaná úhrada (nové párování i obnova
  vrácením sady) musí sedět do aktuálního rozvrhu a platícího účtu předplatného; CAS jeho rozvrhových sloupců je
  ve stejné dávce. Vlastní pohyb spárovaný jako úhrada se ve stejné dávce
  ověří, že není `internal_transfer`/`tenant_transfer` (pohyb jiné rodiny hlídá `externalGuards`). Pevné podíly a zbytek se nesčítají napříč měnami.
- `subscription_payments`: potvrzená úhrada období `period` (datum splatnosti) skutečným pohybem
  `transaction_tenant_id` + `transaction_id` se zmrazeným podkladem `account_id`, `booked_at`, `amount` (< 0),
  `currency`. `UNIQUE (transaction_tenant_id, transaction_id)` platí globálně: jedna platba se započte jen jednou,
  i napříč rodinami. Trigger při každém insertu (i při vrácení sady) ověří, že pohyb existuje se stejným účtem,
  částkou, měnou a datem; pohyb jiné rodiny nemá cizí klíč. Období smí mít víc úhrad (např. doplatek).

Kód neobsahuje žádné názvy služeb, protistran ani částky; všechna data jsou v D1.

## Očekávání

- Splatnost i-tého období je kalendářní posun první splatnosti o i × 1/3/12 měsíců (`shiftMonths` z RFIN-21, drží
  konec měsíce a přestupné roky), vždy od první splatnosti.
- Splatnost se očekává v `[valid_from, valid_to]`, mimo přerušení `[from, to)`. Ukončené předplatné po `valid_to`
  a přerušené od začátku otevřeného přerušení nic neočekávají; další očekávaná platba (`nextDue`) je u nich vždy
  žádná. Výpočet vrací nejvýš 240 období.
- Cena období je cena s nejpozdějším `valid_from` ≤ splatnost; bez ní je období „bez ceny“ (nikoli nula).

## Párování

Kandidát je skutečný odchozí pohyb (záporná částka, ne `internal_transfer`/`tenant_transfer`) z platícího účtu
předplatného (rodina i účet; pohyb z jiného účtu se nikdy nenabídne), se
stejnou spolehlivou identitou protistrany (`counterpartyKey` z RFIN-21: protiúčet, jinak název aspoň se třemi
písmeny) a stejným VS, je-li zadaný (bez vedoucích nul), zaúčtovaný v toleranci splatnosti ±5 (měsíčně), ±7
(čtvrtletně) nebo ±10 (ročně) dní (`DAY_TOLERANCE` z RFIN-21). Bez identity protistrany se automaticky nepáruje.
Pohyb už započtený v kterékoli dosažitelné rodině (vlastní rodina i zdrojová rodina), se nenabízí.

Stavy období: `paid` (má úhradu), `unique` (právě jeden volný kandidát ve stejné měně, který nesedí do jiného
období ani předplatného), `ambiguous` (víc kandidátů, nebo kandidát sedí jinam), `review` (kandidát jen v jiné
měně), `pending` (okno ještě neskončilo), `missing`. Jednoznačnost se posuzuje vždy i vůči ostatním předplatným
rodiny placeným ze stejného účtu, i když se zobrazuje nebo páruje jen jejich výběr, a vůči splatnostem těsně
mimo zvolené období, jejichž okno párování se překrývá s okny splatností v období; vrací se jen období v rozsahu. Hromadný návrh (`proposeMatches`, tlačítko „Navrhnout
párování jednoznačných plateb“, MCP `propose_subscription_matches`) obsahuje jen `unique` a nejvýš 200 operací;
při načtení víc než 5000 pohybů účtu se jednoznačnost nehlásí. Nejednoznačné a měnové shody vlastník páruje
jednotlivě (`link_payment`). Nic se nepřiřadí bez schválení konkrétní sady. Hromadný návrh si v review uloží kontext každého
platícího účtu, ze kterého páruje (`matchContexts`, přečtený před vyhodnocením shod): otisk všech předplatných rodiny
placených z účtu (rozvrh, stav, identita protistrany a VS, platící účet), jejich cen a úhrad, a otisk odchozích pohybů
účtu v okně párování (rozsah ± nejširší tolerance splatnosti). Návrh i schválení ho ověří ve stejné D1 dávce; nové,
změněné či odstraněné soupeřící předplatné, cena, úhrada nebo pohyb v okně schválení odmítne a párování je třeba
navrhnout znovu. Ruční `link_payment` vybírá vlastník výslovně (podklad pohybu hlídá snapshot, typ a rozvrh guardy,
kontrola částky je jen informativní), proto kontext účtu nehlídá.

Ruční `link_payment` ověří: období je očekávaná splatnost, pohyb je odchozí platba z platícího účtu, nejvýš jedno
celé období od splatnosti, není v sadě dvakrát a není už započtený. Souběžné návrhy na stejný pohyb projdou
nejvýš jednou (unikátní index ve stejné D1 dávce jako audit); pohyb započtený v rodině, kterou uživatel nevidí,
odmítne až schválení.

Kontrola částky (`amountCheck`): `ok`, `differs` (jiná částka ve stejné měně – podklad pro změnu ceny, ukazuje
očekávanou, zaplacenou částku a rozdíl s měnou), `fx_unknown` (úhrada v jiné měně: kurz se neodhaduje a nejde o
změnu ceny), `no_price`. Rozpoznaná pravidelná řada (`recurring_series` se stejným účtem, směrem out, klíčem a VS)
se v detailu ukazuje jako další podklad včetně `amount_changed`; kandidáti v řadě mají příznak.

## Zápisy (politika `mcp_subscriptions_v1`)

Každá změna je neměnný návrh (`proposeChanges` s review před/po a snapshoty), který vlastník výslovně potvrdí
v náhledu `/t/:tenantId/zmeny/:id` (seznam Ke schválení) nebo přes MCP `apply_changes`; odmítnutí a vrácení jsou
stejný engine jako u RFIN-25. Formuláře v UI také jen vytvářejí návrh (`source: ui`) a přesměrují na náhled.
Zapisuje jen aktuální vlastník (owner CAS ve stejné dávce), modul `subscriptions`.

Operace (vstup 1–50, hromadné párování z UI až 200): `set_subscription` (úplná definice, ID volí klient),
`set_price`, `remove_price`, `set_participant`, `remove_participant`, `set_status` (active/paused/ended k datu),
`link_payment`, `unlink_payment`, `remove_subscription` (v jedné sadě smaže úhrady, účastníky, ceny a předplatné;
pohyby se nemění; undo vše vrátí).

Pravidla stavů: přerušit jde jen aktivní (nová otevřená pauza), obnovit přerušené (uzavře pauzu) nebo ukončené
(mezera mezi koncem a obnovením se stane pauzou), ukončit aktivní či přerušené (`valid_to`). Předplatné se
spárovanými úhradami nemůže změnit frekvenci, první splatnost ani rodinu plátce a konec, přerušení ani ukončení
nesmí předcházet spárovanému období. Snapshoty v review hlídají definici předplatného, osoby, účty a bankovní
fakta pohybu (účet, datum, částka, měna, protistrana, VS); změna mezi návrhem a schválením schválení odmítne.

## Sdílené předplatné placené z jiné rodiny

Platba kartou nebo z účtu jiné spravované rodiny je výslovná vazba `source_tenant_id`/`source_account_id`. Nastavit
ji, párovat její platby a rozhodovat o takových sadách lze jen ve vlastnickém UI a jen uživatel, který je
aktuálním vlastníkem obou rodin (`TenantScope.forMembership` přes jeho vlastní členství). Účty a pohyby zdrojové
rodiny se čtou jen přes její `TenantScope`; `externalGuards` přidá do stejné D1 dávky owner guard zdrojové rodiny
pro každou operaci na předplatném, jeho ceně, účastníkovi nebo úhradě, která před změnou nebo po ní míří do jiné
rodiny nebo patří předplatnému placenému jinou rodinou (i přerušení, odpárování či smazání), a u nové vazby kontrolu pohybu/účtu přes její scope, při návrhu, schválení i vrácení.
Kdo vlastnictví zdrojové rodiny ztratí, takové předplatné neupraví ani nesmaže; musí to udělat vlastník obou rodin.
MCP připojení je pevně k jedné rodině (RFIN-23), proto MCP takovou vazbu nenavrhne, nespáruje a sadu, která se
týká jiné rodiny (i jen ceny či účastníka takového předplatného), nevypíše (`list_change_sets`), nepřečte (`get_change_set`), nepotvrdí, neodmítne ani nevrátí;
úplný náhled je jen v aplikaci. Kanál rozhodnutí (`ChangeMeta.channel`) se nese i do schválení a vrácení (vrácení má
source `system`), takže MCP nevrátí ani dřívější sadu, jejíž předplatné mezitím začala platit jiná rodina; podmínku
hlídá i guard ve stejné D1 dávce. Rodina předplatného si ukládá jen zmrazenou částku, datum a měnu úhrady; ID pohybu a účtu jiné
rodiny se v MCP ani členům bez přístupu ke zdrojové rodině neukazují.

## Čtení a přístup

- Vlastník a člen čtou vše (stránka, `list_subscriptions`, `get_subscription`). Host předplatná nedostane ani
  s modulem `subscriptions` (menu je skryté, stránka 403, MCP odmítne): řádkový přístup účastníků a vyúčtování
  přidá RFIN-33.
- Kandidátní pohyby a rozpoznané řady jen při čtení pohybů v rodině, ze které se platí. MCP výstup prochází
  globálním maskováním; `counterpartyAccount` je maskovaný podle názvu pole.
- `get_subscription`: rozsah `from`/`to` (výchozí posledních 12 měsíců, nejvýš 3660 dní). `list_subscriptions`:
  stránkování 1–100, souhrn posledních 12 měsíců.

## Rozhraní pro RFIN-33 (vyúčtování)

- Podíl účastníka v období: poměrný `share_numerator/share_denominator` × cena období (`priceAt`), přesně
  (`ratioAmount` vrací celé minor units a příznak beze zbytku; zaokrouhlení a zbytek určí RFIN-33), nebo pevná
  `share_amount` v `currency`. Platnost účasti `valid_from`/`valid_to` proti splatnosti.
- Měsíční rozpočítání: cena období ÷ 1/3/12 podle `frequency`; zbytek po podílech nese plátce
  (`payer_person_id`). Zaplaceno je jen to, co má `subscription_payments`; očekávání je odhad.
- Přístup účastníka: `subscription_participants.person_id` → `persons.user_id` umožní řádkový filtr hosta na
  předplatná, jichž je účastníkem (viz AGENTS.md); bez zdrojových bankovních údajů.

## Nasazení a rollback

Migrace 0026 jen přidá prázdné tabulky, index a trigger; žádná existující data se nemění a nic se nebackfilluje.
Není nový secret ani binding. Rollback Workeru může schéma ponechat: starý Worker nové tabulky ignoruje a sady
politiky `mcp_subscriptions_v1` neobslouží, dokud se nový Worker znovu nenasadí. Down migrace se nespouští.
