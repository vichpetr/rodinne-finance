# Čisté jmění, úvěry a pohledávky (RFIN-37)

Stránka `/t/:tenantId/jmeni` (menu Přehledy › Čisté jmění), detail úvěru `/jmeni/uvery/:id` a majetku
`/jmeni/aktiva/:id`. Čte každý s modulem `networth` (vlastník, člen, host s modulem „čisté jmění“); zapisuje jen
aktuální vlastník schválenými sadami. Rozšiřuje skutečný model RFIN-30: bankovní zůstatky a investice se dál berou
z výpisů a `valuations`, nevzniká druhé portfolio.

Kód: čistý výpočet `apps/web/src/networth/compute.ts` (testy `test/networth-compute.test.ts`), čtení
`networth/read.ts`, návrhy `networth/domain.ts` + `networth/schema.ts`, politika `networth/policy.ts`, stránky
`networth/routes.ts`, MCP `networth/tools.ts`, D1 testy `test/networth.test.ts`. Migrace 0034, expand only bez
backfillu. Žádný nový secret, binding ani cron.

## Evidence

- `networth_assets`: další majetek (nemovitost, vozidlo, ostatní) s měnou, vlastníkem (`owner_person_id`, prázdné =
  společné), volitelnou vazbou na pronajímanou nemovitost z Rozpočtu, datem pořízení a prodeje, archivací. Nemaže se.
- `networth_asset_values`: ručně potvrzené ocenění k datu v měně aktiva, se zdrojem, datem zdroje, ověřením a
  volitelným dokladem (RFIN-35). Jedno na aktivum a den.
- `loans`: úvěr (`liability`) nebo pohledávka (`receivable`): protistrana, měna, osoba, volitelně úvěrový účet,
  u pohledávky investiční produkt, který ji už eviduje, založení, splatnost, konec fixace, původní jistina,
  doložená pravidelná splátka (částka + den + zdroj, vše nebo nic), výslovný podíl na pronajímané nemovitosti
  (nemovitost + zlomek + doklad, vše nebo nic), uzavření. Nemaže se.
- `loan_balances`: doložená jistina k datu (výpis úvěru, potvrzení věřitele), jedna na úvěr a den.
- `loan_rates`: roční sazba v % jako přesný desetinný text (nejvýš 6 desetinných míst, 0–100) s platností od–do;
  platnosti se nepřekrývají (kontrola návrhu i trigger při schválení a vrácení). Nová sazba z formuláře ukončí dosavadní otevřenou den před začátkem.
- `loan_payments`: splátka (`regular`) nebo mimořádná úhrada (`extra`). S bankovním pohybem se ukládá kopie účtu,
  dne a absolutní částky; trigger hlídá shodu s pohybem, měnu úvěru a směr (úvěr = odchozí, pohledávka = příchozí).
  Bez pohybu jen s výslovným zdrojem. Rozpis na jistinu/úrok/poplatky je celý (součet = splátka, doklad rozpisu),
  nebo žádný. **Celá splátka není snížení jistiny**: jistina se mění jen novou doloženou jistinou.

Chybějící údaje zůstávají `NULL` (neznámé); nic se neodhaduje. Měnu (a u úvěru směr) nejde změnit, dokud existuje
ocenění, jistina nebo splátka (trigger i kontrola návrhu).

**Jeden pohyb jednou:** `UNIQUE (tenant_id, transaction_id)` a triggery v obou směrech brání použít týž pohyb jako
splátku a zároveň úhradu předplatného, platbu účastníka nebo investiční tok (`investment_flows` včetně druhé
strany převodu). Návrh to ověří předem a vrátí českou chybu.

## Čisté jmění k datu

`netWorthAt(data, datum)` bere jen údaje doložené k tomu dni nebo dříve; každá položka má datum, stáří ve dnech,
ověření a zdroj. Chybí-li údaj, položka je `missing` (hodnota null), výsledek `complete: false` a součty jsou známý
mezisoučet; pozdější hodnota se zpětně nepoužije.

| Třída          | Zdroj                                                                                                                                                      | Pravidla proti dvojímu započtení                                                                                                                                                                                                  |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Bankovní účet  | konečný zůstatek posledního výpisu se zůstatkem (jako Obálky), kreditní karta záporně                                                                      | sledované účty druhu běžný, spořicí, karta, jiný, hotovost; úvěrový účet (druh `loan` nebo navázaný na úvěr) a investiční účet se ze zůstatku výpisu nepočítají                                                                   |
| Investice      | vybraný snímek produktu (`selected`, nebo jediná shodná hodnota); jinak `conflict`, také při otevřeném rozporu podle investic (nový nezkontrolovaný zdroj) | účetní ocenění účtu jen u účtu bez navázaných produktů; produkt evidovaný jako pohledávka v úvěrech se od jejího založení (do uzavření) nepřičítá; uzavřený produkt / snímek `closed` se nepočítá; `missing`/`invalid` je neznámé |
| Majetek        | poslední ocenění aktiva                                                                                                                                    | před pořízením / po prodeji se nepočítá                                                                                                                                                                                           |
| Pohledávka     | poslední doložená jistina                                                                                                                                  |                                                                                                                                                                                                                                   |
| Úvěr (závazek) | poslední doložená jistina                                                                                                                                  | splátky po datu jistiny se jen uvedou (počet, doložená jistina v nich), jistinu nesnižují                                                                                                                                         |

Obálky (RFIN-34) se nepřičítají – jsou jen vyčleněním zůstatků účtů. Nezapočtené položky stránka i MCP vypíšou
s důvodem. Starý údaj: banka a investice nad 45 dní, majetek a jistina nad 400 dní (jen upozornění).

**Měny:** součty po měnách (aktiva, závazky, čisté jmění, úplnost). Kč jen kurzem ČNB z `fx_rates` k datu (poslední
den nejvýš 10 dní před datem, stejně jako přepočet pohybů); přepočet respektuje nejmenší jednotky měny. Chybí-li
kurz, měna se do Kč nepřepočte a Kč je známý mezisoučet se seznamem měn bez kurzu.

**Primární měna domácnosti (RFIN-71):** stejný souhrn se počítá i v `tenants.primary_currency` (výchozí CZK)
sdíleným `convertMinor` (`apps/web/src/networth/compute.ts`, re-export v `apps/web/src/currency.ts`): jiná měna než
CZK křížově přes Kč za jednotku obou měn kurzem ČNB k datu výpočtu, chybí-li kurz kterékoli nohy, měna se vyjmenuje
v `missingRates` a součet je známý mezisoučet. Zaokrouhluje se jednou na konci na nejmenší jednotky primární měny
(`Math.round`, polovina nahoru; do Kč přesně jako dosud). Stránka ukazuje „V &lt;měna&gt; kurzem ČNB k datu“ a sloupec
historie v primární měně. MCP `get_net_worth` vrací navíc `primaryCurrency` a `primary` (stejná pole jako `czk`),
`get_net_worth_history` u bodu `primaryCurrency`, `primaryNetMinor`, `primaryComplete`; pole `czk*` zůstávají.
U CZK domácnosti je `primary` shodné s `czk`.

**Vývoj:** konce posledních 12 ukončených měsíců a dnešek (MCP 1–36). Každý bod se počítá samostatně jen z údajů
doložených k tomu dni.

## Splátkový kalendář

Dopočtený kalendář (`loanSchedule`) je vždy označený jako neověřený s předpoklady a nic nezapisuje:

- začíná poslední doloženou jistinou (do dneška), bez ní ani bez evidované splátky se nepočítá,
- úrok splátky = zbývající jistina × roční sazba platná ke dni splatnosti ÷ 12, zaokrouhleno na nejmenší jednotku
  (polovina nahoru, BigInt), bez denního úročení; jistina = splátka − úrok; poslední splátka = zbytek + úrok,
- den splatnosti po konci měsíce se zkrátí na poslední den,
- změny sazby podle `loan_rates`; chybí-li sazba pro další splatnost, výpočet se zastaví (`no_rate`),
- mimořádná úhrada se započte jen s doloženým rozpisem jistiny, před úrokem nejbližší další splátky; bez rozpisu se
  jen spočítá do `ignoredExtrasWithoutSplit`,
- splátka nepokrývající úrok zastaví výpočet (`negative_amortization`); ke splatnosti zbylá jistina je `balloon` (splátky po splatnosti se nepočítají, doložené mimořádné úhrady do dne splatnosti ano),
- stav řádku: `paid` (v měsíci splatnosti je evidovaná pravidelná splátka), `unmatched` (minulá splatnost bez
  evidované splátky – nemusí znamenat nezaplaceno), `planned` (budoucí).

Neověřený kalendář nikdy nepřepisuje doloženou jistinu ani čisté jmění a nevytváří pohyby ani očekávané platby.

## Refinanční podklad

Detail úvěru (a MCP `get_loan`) shrnuje zbývající doloženou jistinu s datem, stářím a ověřením, aktuální sazbu
s platností, konec fixace (a dny do něj), splatnost, splátky za 12 měsíců (počet, součet a součty doložených rozpisů)
a podíl na pronajímané nemovitosti. Jen doložené údaje, žádné právní, daňové závěry ani doporučení.

**Uzavřený úvěr (RFIN-64):** detail ukazuje zaplacené (u pohledávky přijaté) úroky celkem: součet úroků doložených
rozpisů, mají-li rozpis všechny evidované platby; jinak odhad „součet splátek − původní jistina“ (včetně poplatků),
výslovně označený. Bez plateb, bez původní jistiny nebo když platby jistinu nepokryjí je úrok „neznámé“, nikdy nula
(`closedLoanInterest`). Jen stránka, MCP `get_loan` se nemění.

**Rozpočet (RFIN-64):** sekce Splátky úvěrů v Rozpočtu čte evidovanou splátku a `loan_payments` (viz docs/budget.md);
nic nezapisuje a kalendář nepoužívá.

**Nemovitost (RFIN-27):** podíl úvěru je výslovný zlomek s dokladem v `loans`. Z doložené jistiny se podíl spočítá
`splitShare` (polovina od nuly, zbytek dopočten). Detail nemovitosti v Rozpočtu ukazuje čtenáři s modulem jmění
navázané úvěry a majetek; výsledek nemovitosti z mapování plateb se tím nemění (mapování `loan_*` zůstává).

## Oprávnění

- Modul `networth` je v uzavřeném seznamu `MODULES` (štítek „čisté jmění“ u přístupu hosta). Host jen s ním vidí
  majetek, úvěry a souhrny, ale bankovní část jen jako souhrn „Bankovní účty (souhrn)“ po měnách bez názvů a ID a
  investice jako „Investice (souhrn)“; detail vyžaduje i `transactions:read`, resp. `investments:read`. ID účtu
  a pohybů u úvěru a název nemovitosti jen s `transactions:read`, produkt s `investments:read`, doklady s
  `documents:read`. Bez modulu stránka vrací 403 a položka v menu chybí; host jen s tímto modulem jde z přehledu
  domácnosti rovnou sem.
- Zápisy jen aktuální vlastník: každý formulář i MCP `propose_networth_changes` vytvoří neměnný návrh politiky
  `mcp_networth_v1` (před/po, snapshoty odkazů a CAS), který vlastník výslovně potvrdí v náhledu `/zmeny/:id`
  nebo přes `apply_changes`; audit a vrácení ve stejné D1 dávce (`revert_changes` / „Potvrdit vrácení“). Žádné SQL
  ani obecný zápis. Odebrání ocenění, jistiny či splátky si uloží měnu (u úvěru i směr) rodiče; vrácení sady po
  jejich změně se odmítne, přejmenování ho neblokuje.

## MCP

`get_net_worth {date?}`, `get_net_worth_history {months?}`, `list_loans`, `get_loan {loanId}`,
`list_networth_assets` (modul networth, čtení) a `propose_networth_changes` (mcp:write, vlastník). Výstup prochází
společným maskováním. Detail v docs/mcp.md.

## Nasazení a rollback

Migrace 0034 jen přidá prázdné tabulky, index a triggery (včetně nových `BEFORE INSERT` triggerů na
`subscription_payments`, `subscription_participant_payments` a `investment_flows`, které odmítnou pohyb už
použitý jako splátka – dokud splátky nejsou, nic nemění). Rollback Workeru může schéma ponechat: starší Worker
tabulky ignoruje a sady `mcp_networth_v1` neobslouží (neznámá politika, zůstanou čekat). Down migrace se nespouští.
Test simulace staré migrace 0019 proto nejdřív odebere triggery 0034, které odkazují na investiční tabulky.

## Odloženo

- Automatický import jistiny/sazeb z výpisů úvěrů a párování splátek (zatím ruční výběr pohybu ve formuláři).
- Graf vývoje (stránka má tabulku) a rozpad čistého jmění podle osob/vlastnických podílů.
- Denní úročení, poplatky v kalendáři a anuitní přepočet splátky po změně sazby (kalendář drží evidovanou splátku).
- Úprava ocenění/jistiny/sazby z formuláře (formulář přidává a odebírá; úpravu umí MCP návrh se stejným ID).
