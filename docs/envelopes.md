# Obálky: rezerva a plánované velké akce (RFIN-34)

Stránka `/t/:tenantId/obalky` (menu Přehledy › Obálky, detail `/obalky/:id`). Čte každý s `transactions:read`
(obálky jsou rozpočtová data modulu Transakce), nastavuje jen aktuální vlastník. Host s modulem pohybů vidí obálky
i krytí stejně jako účty; host bez něj nic (403, položka v menu chybí).

Kód: čistý výpočet `apps/web/src/envelopes/compute.ts` (testy `test/envelopes-compute.test.ts`), dotazy
`envelopes/read.ts`, zápisy `envelopes/domain.ts`, texty `envelopes/text.ts`, stránka `envelopes/routes.ts`,
MCP `envelopes/tools.ts`, D1 testy `test/envelopes.test.ts`. Migrace 0032, expand only bez backfillu. Žádný nový
secret, binding ani cron.

## Co obálka je a není

Obálka je **virtuální vyčlenění** části peněz, které už leží na skutečném účtu stejné rodiny. Nevytváří bankovní
převod, pohyb ani očekávanou platbu, nemění příjmy, výdaje ani Přehledy a do čistého jmění se znovu nezapočítává
(peníze jsou dál jen zůstatkem účtu; žádný read model obálky nesčítá s účty). Druhy:

- **Rezerva** – násobek 3, 4 nebo 5 měsíců skutečných výdajů (volí vlastník); cílová částka a datum jsou volitelné.
- **Velká akce** – povinná cílová částka a cílové datum.

Evidence: název, druh, měna (třípísmenný kód), cílová částka v haléřích (nejmenší jednotce, `target_amount`),
cílové datum, původ cíle (`manual` = zadaný ručně, `computed` = vlastníkem potvrzený výpočet s textem podkladu),
poznámka, archivace. Dosavadní vyčleněná částka = součet přidělení obálky (`envelope_allocations`).

## Přidělení a krytí

Přidělení je částka v měně účtu, která se musí rovnat měně obálky (žádný přepočet; hlídá trigger pro každého
zapisovatele i undo). Krýt obálku může jen otevřený účet druhu spořicí, běžný nebo jiný (ne úvěr, kreditní karta,
investice ani hotovost) stejné rodiny. Jeden účet může krýt více obálek; jedna obálka může mít přidělení z více
účtů (nejvýš jedno na účet). 0 přidělení uvolní. Podmínky krytí (druh, otevřený účet, stejná měna) platí jen pro nové nebo navýšené
přidělení; snížit a uvolnit jde i přidělení z účtu, který byl mezitím uzavřen nebo změnil druh. Měnu účtu
s přidělením nejde změnit úpravou účtu ani vrácením sady (trigger `accounts_currency_envelopes`, úprava účtu
vrátí českou chybu); nejdřív je třeba přidělení uvolnit.

**Doložený zůstatek** účtu je konečný zůstatek posledního výpisu (podle konce období) se zůstatkem ve stavu
importovaný nebo ke kontrole:

- **ověřený** = importovaný výpis s počátečním i konečným zůstatkem a nulovou bilanční odchylkou,
- **neověřený** = výpis bez počátečního zůstatku (CSV/XLSX) nebo s nesedící odchylkou,
- **chybí** = žádný výpis se zůstatkem; krytí nejde ověřit, nic se neodhaduje z pohybů.

Zůstatek starší než 45 dní je **starý**. Pohyby zaúčtované po datu zůstatku se spočítají a uvedou („zůstatek je
nezahrnuje“), ale zůstatek se z nich nedopočítává.

Krytí účtu: součet přidělení všech obálek proti doloženému zůstatku – kryto, **nedostatečné krytí** (o kolik
přesahuje) nebo nejde ověřit. Obálka přebírá nejhorší stav svých účtů. Klesne-li zůstatek (nový výpis), stránka,
detail, souhrn i MCP ukážou nedostatečné krytí; cíle ani přidělení se nikdy potichu nesnižují.

Navýšení přidělení, po kterém by součet na účtu přesáhl doložený zůstatek (nebo účet zůstatek nemá), vyžaduje
výslovné zaškrtnutí „Přidělit i nad doložený zůstatek“. Snížení potvrzení nepotřebuje.

## Zbývající částka a potřebný příspěvek

Zbývá = cíl − vyčleněno, nikdy záporné. Měsíční **termíny** jsou 1. den každého měsíce, který je po dnešku
(Europe/Prague; dnešek se nepočítá ani když je 1.) a nejpozději v cílový den. Příspěvek = zbývá ÷ počet termínů,
zaokrouhleno **nahoru na celé haléře** (všechny příspěvky cíl dosáhnou, přeplatek je menší než počet termínů).

| Situace                                    | Výsledek                                                          |
| ------------------------------------------ | ----------------------------------------------------------------- |
| bez cílové částky                          | `no_target`: zbývá ani příspěvek se nepočítají                    |
| vyčleněno ≥ cíl (i cíl 0)                  | `reached`: zbývá 0, příspěvek není potřeba, případný přebytek     |
| bez cílového data                          | `no_date`: jen zbývající částka                                   |
| cíl dnes nebo před 1. dnem příštího měsíce | `due`: žádný termín, zbytek „vyčlenit jednorázově“                |
| cíl v minulosti                            | `due` s `overdue`: cíl minul, zbytek jednorázově nebo upravit cíl |
| jinak                                      | `saving`: počet termínů, první a poslední termín, příspěvek       |

Nikdy se nedělí nulou ani nevrací záporný příspěvek. Počet termínů se počítá přímo z měsíců (bez limitu Přehledů);
cílové datum musí být mezi 1. 1. 1900 a dneškem + 100 let. Měny se v součtech seznamu nesčítají (součty po měnách).

## Rezerva z výdajů

Podklad: **12 posledních ukončených kalendářních měsíců** před aktuálním měsícem. Skutečné výdaje mají stejnou
definici jako Přehledy (RFIN-26, `LEDGER_SQL`): pohyby typu výdaj včetně hotovosti (útrata propojená s výběrem se
nepočítá dvakrát), po vratkách, bez převodů, investic a mimořádných pohybů, v Kč z uloženého přepočtu.

Stav úplnosti: měsíc bez jakéhokoli pohybu, pohyb bez typu v okně, výdaj bez přepočtu do Kč nebo nekladný součet
výdajů = **neúplné**. Z neúplných dat se rezerva nevyčísluje ani nenabízí (zobrazí se jen známý mezisoučet výdajů
s upozorněním, že nejde o doporučení). Chybějící výpisy podle `statement_expectations` tu výpočet neblokují;
ukazuje je Ke kontrole.

Výpočet (jen rezerva v CZK) = součet výdajů × násobek ÷ 12, nahoru na haléře. Cílem se stane až po výslovném
potvrzení vlastníkem („Potvrdit vypočtenou částku jako cíl“): formulář nese ukázanou hodnotu, server ji spočítá
znovu a uloží jen shodnou, s textem podkladu (období, násobek, datum). Pozdější výpočty potvrzený cíl nemění; detail
jen upozorní, že se aktuální výpočet liší. Cílovou částku lze kdykoli zadat ručně (pak `manual`).

## Zápisy, souběh, audit

Vše jde přes `applyChanges` (source `ui`) s `currentOwnerGuard` ve stejné D1 dávce; popisy sad
`Obálky: …` a vrácení přes `/obalky/sady/:id/vratit` (jen sady s těmito popisy) nebo historii posledních změn.

- Nová obálka: idempotence `envelope_form_requests` ve stejné dávce (opakované odeslání nic nevytvoří).
- Úprava a potvrzení výpočtu: snímek `stav` všech sloupců obálky, hlídaný `changeSnapshotGuard`.
- Přidělení: snímek obálky, účtu (měna, neuzavřený), řádku přidělení a `allocationSumGuard` – součet všech přidělení
  na účtu a existence řádku této obálky musí odpovídat stavu, podle kterého se krytí posoudilo. Dvě souběžné
  změny na stejném účtu tak projdou nejvýš jednou; druhá dostane „mezitím změnily“.
- Archivace jen bez přidělení, archivovaná obálka nové přidělení nepřijme (triggery). Obálka se nemaže.
- Vrácení založení selže, má-li obálka přidělení (cizí klíč); vrácení přidělení může vytvořit nedostatečné krytí,
  které se pak ukáže.

## MCP a měsíční souhrn

`list_envelopes` (modul transactions, jen čtení, společné maskování, účty jen jako ID). Zápis obálek přes MCP
(`propose_changes`) zatím není; vyžadoval by novou politiku ve schvalovacím registru.

Měsíční souhrn (RFIN-29) má sekci Obálky se stavem ke dni sestavení: u každé aktivní obálky vyčleněno, plán a
upozornění na nedostatečné, neověřitelné, neověřené nebo staré krytí (pak je sekce „neúplné“). Bez obálek „Žádná obálka není
založená“. Celkovou úplnost souhrnu sekce neovlivňuje.
