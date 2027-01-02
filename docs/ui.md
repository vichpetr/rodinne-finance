# Rozložení a společné prvky UI (RFIN-83, RFIN-21, RFIN-29, RFIN-55, RFIN-56, RFIN-57, RFIN-58, RFIN-59, RFIN-60, RFIN-37, RFIN-38, RFIN-67)

Stránky pod `/t/:tenantId/` vykresluje `tenantPage` (`apps/web/src/layout.ts`): horní lišta s přepínačem
domácnosti, levé menu, drobečková navigace „Domácnost / Skupina / Stránka“ a obsah. Přihlášení, výběr
domácnosti, souhlas MCP, klíč k zálohám a chybové stránky používají jednodušší `page` bez menu.

- **Značka** (`apps/web/src/brand.ts`): aplikace se jmenuje Křeček, podtitul Rodinné finance je součást loga v horní
  liště (na úzké obrazovce jen kresba). Titulek stránky končí „– Křeček“. Ikony `/favicon.svg`, `/favicon.ico`
  a `/apple-touch-icon.png` jsou bez přihlášení. Barvy jsou tokeny ve `styles.ts` (světle hnědá, tmavě žlutá, `--bar`
  pruhy výdajů); zelená a červená zůstávají jen pro příjem/výdaj a stavy. Technické názvy se nemění: adresa, Worker,
  MCP server `rodinne-finance`, názvy a formáty záloh i složka na Disku.
- **Menu** (`NAV` v `layout.ts`, RFIN-83) má skupiny Přehled (Přehled, Úkoly), Peníze (Pohyby,
  Účty a výpisy, Doklady), Plán (Rozpočet, Obálky, Smlouvy a pojistky), Majetek (Investice, Čisté jmění) a Výstupy
  (Reporty = `/prehledy`, Měsíční souhrn, Podklad k DPH, Opatrovnictví); dole pod čarou je Nastavení. Viditelnost
  položky i záložky kopíruje kontrolu přístupu její routy (role, moduly hosta), takže menu nikdy nevede na 403.
  Předplatná host s modulem vidí jen ta, kde je účastníkem (RFIN-33). Aktivní položka je nejdelší shoda prefixu cesty
  (`also` přidává další prefixy, např. detail sady `/zmeny/:id` patří pod Ke schválení) mezi viditelnými položkami
  a jejich viditelnými záložkami.
- **Záložky** (`tabs` položky menu): samostatné routy zobrazené jako jedna stránka. Layout nad obsah vykreslí lištu
  záložek, jen když čtenář smí aspoň dvě; položka bez vlastní stránky vede na první záložku, kterou smí. Úkoly = `/ke-kontrole`, `/ke-schvaleni`
  (i `/zmeny/:id`, RFIN-84); Účty a výpisy
  = `/ucty`, `/vypisy`, `/emaily`; Rozpočet = `/rozpocet`, `/pravidelne-platby`, `/predplatna`; Investice = `/investice/prehled`, `/investice`, `/investice/toky` (RFIN-87); Nastavení =
  `/kategorie`, `/pravidla`, `/tagy`, `/pohyby/sablony-rozdeleni`, `/domacnost`, `/pripojeni`, `/zaloha`. Adresy se
  nezměnily. Kdo smí jen předplatná (host bez pohybů), má v menu samostatnou položku Předplatná. Drobečky ukazují
  „Domácnost / Skupina / Položka / Záložka“.
- **Odznaky** počítá jeden dotaz přes `TenantScope.prepare`, jen při `transactions:read`: pohyby bez kategorie,
  výpisy ve stavu `failed`; vlastníkovi navíc čekající sady změn (`proposed` s politikou z `CHANGE_POLICIES`)
  - čekající návrhy pravidel a e-maily od nepovoleného odesílatele za posledních 30 dní. Účty a výpisy ukazují součet
    chybných výpisů a blokovaných e-mailů, záložky Výpisy a E-maily každý zvlášť. Odznak Úkoly (v menu, na záložce
    Ke schválení i na tlačítku Úkoly v horní liště, které s čekajícími sadami vede na Ke schválení, jinak na Ke kontrole) tak počítá jen položky, o kterých může rozhodnout přihlášený uživatel.
- **Sbalení na ikony**: cookie `rf_menu=collapsed` nastavuje skript `/assets/nav.js`; server ji čte, takže se
  stránka vykreslí správně i bez JS. Bez cookie je menu rozbalené. Na úzké obrazovce (≤ 900 px) je menu
  výsuvný panel ovládaný checkboxem (funguje bez JS). Skupiny jsou `<details>`.
- **Výchozí domácnost** je `users.default_tenant_id` (migrace 0023). `/` přesměruje při jediné domácnosti nebo
  při uložené výchozí, ve které je uživatel stále členem; jinak ukáže výběr (`/?vyber=1` ho vynutí). Ukládá ji
  `POST /vychozi-domacnost` (CSRF přes kontrolu Origin, jen domácnost, kde je uživatel členem). Je to nastavení
  uživatele, ne data rodiny, proto se neaudituje (stejně jako jméno a poslední přihlášení).
- Barva avataru domácnosti je odvozená z jejího id (8 tříd `av-N`), protože CSP nepovoluje inline styly.
- Světlý i tmavý režim přes `prefers-color-scheme` a CSS proměnné v `styles.ts`. Vzhled podle návrhu 12/2026
  (neutrální plocha, tenké rámečky, písmo 13 px, tmavé hlavní tlačítko) je blok „RFIN-83“ na konci stylů.
- **Data** se zobrazují jako `DD. MM. YYYY` (`formatDate` v `layout.ts`), samotný měsíc jako `MM/YYYY`, okamžik jako
  `HH:MM DD. MM. YYYY` v pražském čase (`formatDateTime`). Uložená data, API, MCP, hodnoty formulářových polí a
  datové sloupce CSV zůstávají v ISO. Nový text s datem musí jít přes tyto funkce.

## Pohyby: rychlé pohledy, dny a detail (RFIN-85, rozložení RFIN-91)

- Hlavička: přepínač období Měsíc / Čtvrtletí / Rok / Vše a šipky na předchozí a další období (`txPeriod`, jen předvyplní
  `od`/`do` v adrese; výchozí zůstává celá doba, jiné meze jsou „vlastní“ období). Vlastník má tlačítko Hotovostní
  pohyb, všichni čtenáři Export CSV.
- Rychlé pohledy (Vše, Bez kategorie s počtem ve zvoleném období, Jen výdaje, Jen příjmy, Hotovost) jsou jen odkazy
  s předvyplněnými parametry; zachovají období, nic se neukládá. Pohled je aktivní, když filtr mimo období přesně odpovídá.
- Hlavní filtry jsou v jedné řadě (hledání, účet, kategorie, osoba; výběr se odešle sám, bez JS tlačítkem Použít), ostatní
  (vlastní období, podkategorie, směr, typ, rozdělení, kontrola výpisu, tagy) v panelu Další filtry se souhrnem všech
  aktivních filtrů. Vedle je řádek součtů výběru (počet, příjmy, výdaje, bilance) z dotazu podle pravidel ledgeru.
- Tabulka: Pohyb (protistrana, zpráva/VS/druh, stav výpisu), Kategorie (pohyb bez kategorie je zvýrazněný), Tagy, Osoba,
  Účet, Částka; seskupená po dnech: hlavička dne ukazuje den v týdnu, počet a prostý součet pohybů dne na této stránce
  v Kč (cizí měna bez kurzu se nesčítá a je přiznaná; den na okraji stránky „může pokračovat“). Není to souhrn ledgeru.
  Stránkování je v patičce tabulky.
- Klik na protistranu otevře boční detail (`?detail=id`, bez JS): jen pohyb z aktuální stránky, zařazení, bankovní údaje,
  rozdělení, aktivní doklady (jen s `documents:read`) a odkazy na rozdělení, úpravu hotovosti, výpis a (jen vlastník)
  Pravidlo z pohybu: formulář nového pravidla předvyplněný protistranou, protiúčtem, účtem, směrem a kategorií; nic se
  neuloží bez odeslání formuláře. Úpravy kategorie a tagů zůstávají v řádku tabulky.
- Export CSV (`/pohyby/export.csv`) má stejné filtry jako seznam, středník a desetinnou čárku, nejvýš 20 000 pohybů
  (víc odmítne s žádostí o užší filtr); text začínající znakem vzorce dostane apostrof. Odkaz Návrhy pravidel z oprav
  je jen v Úkolech, Šablony rozdělení v patičce stránky.

## Účty: pokrytí výpisů (RFIN-86, rozložení RFIN-92)

- Seznam účtů je seskupený podle druhu (Běžné, Spořicí, Kreditní karty, Investiční, Úvěry, Hotovost, Ostatní) v kartách
  s počtem a součtem doložených zůstatků po měnách; účet bez výpisu se zůstatkem je „bez zůstatku“ a nesčítá se jako nula.
  Zůstatek je konečný zůstatek posledního výpisu (`EVIDENCE_SQL` jako u Obálek), stav ověřeno/neověřeno/bez zůstatku
  stejně; zrušený a nesledovaný účet mají vlastní štítek. Nic netvrdí o chybějícím výpisu (to dělá jen Ke kontrole).
- Hledání (název, číslo, IBAN, smlouva, vlastník) a přepínač Aktivní / Uzavřené (`?stav=uzavrene`) jen filtrují seznam.

- Seznam účtů má sloupec „Výpisy za 12 měsíců“: dvanáct políček za posledních 12 kalendářních měsíců (včetně
  aktuálního, podle data v Praze). Zelené = měsíc celý pokrývají zpracované výpisy (sjednocení jejich období, ne součet
  dnů, `gaps` z `review/coverage.ts`), žluté = jen částečně, šedé = bez výpisu. Popisek „MM/YYYY: …“ je v tooltipu
  i pro čtečky.
- Je to jen přehled: šedé políčko neznamená chybějící výpis. Chybějící výpis dál tvrdí jen Ke kontrole pro účet
  s výslovným očekáváním (`statement_expectations`). Načte se nejvýš 5000 výpisů, víc se přizná jako „neúplné“.

## Investice – přehled: rozložení (RFIN-93)

- Jen rozložení stránky, výpočty zůstávají (`investmentReturns`, `summarizeCosts`): hlavička s rozsahem portfolia a obdobím,
  kompaktní panel filtrů, karty hodnoty, vkladů, přírůstku, výplat a nákladů, pak vedle sebe karta Vývoj v čase (grafy)
  a Rozložení (podle typu aktiva jako pruhy, ostatní pohledy sbalené), pod nimi otevřená tabulka Porovnání produktů,
  detail produktu, scénář renty a archiv. Neznámé hodnoty dál nesou svůj důvod, nikdy nulu.

## Hledání (RFIN-88)

- Horní lišta má pole hledání (`<form role="search">` na `/t/:tenantId/hledat?q=`), funguje i bez skriptu;
  Ctrl+K / Cmd+K ho odkudkoli zaměří (`ui.js`), Escape ho opustí.
- Výsledky jen čte a jen z toho, co čtenář smí: stránky menu (`navPages` podle stejných pravidel jako menu),
  s modulem pohybů pohyby a hotovost (protistrana, účet protistrany, zpráva, VS, poznámka; stejné `containsSql` jako
  filtr Pohybů, nejvýš 10, další přes `/pohyby?hledat=`), účty (název, číslo, IBAN) a kategorie, s modulem investic
  produkty (název, platforma). Pohyb vede na Pohyby s filtrem `id` a otevřeným bočním detailem.

## Horní lišta a hlavička (RFIN-89)

- Horní lišta: značka, přepínač domácnosti (jen avatar a název), hledání uprostřed (RFIN-88), tlačítko Úkoly a menu
  uživatele (e-mail, Připojené aplikace, Správa domácností pro správce, Odhlásit). Počet u Úkolů je součet pohybů bez
  kategorie, sad ke schválení a výpisů k vyřešení; rozpis je v `aria-label` a tooltipu.
- Hlavní stránka položky menu nebo záložky nemá drobečky ani odkaz zpět, jen nadpis; drobečky se ukazují u podstránek
  a detailů.

## Hlášky (toasty, RFIN-56)

- Typy `success` (zelená), `info` (modrá), `warning` (oranžová), `error` (červená). Vpravo dole nad sebou;
  úspěch a info zmizí po 5 s, varování po 8 s, chyba až po zavření. Najetí nebo fokus odpočet pozastaví,
  Escape zavře hlášku s fokusem. Bez JavaScriptu (prohlížeč nesplní `@media (scripting: enabled)`) je oblast hlášek pruh nahoře
  pod lištou a nic nemizí.
- Server předává hlášku jen krátkou flash cookie `__Host-rf_flash` (HttpOnly, Secure, SameSite=Lax, 120 s):
  akce zavolá `setFlash`/`formResult` (`apps/web/src/flash.ts`) a přesměruje (PRG), `tenantPage` hlášku přečte
  a cookie smaže. Text vybírá jen klíč z pevného katalogu `MESSAGES`; v cookie jsou nanejvýš ověřené počty,
  id sady změn, chybový text služby nastavený serverem a nejvýš 5 názvů souborů, vše se escapuje.
  Adresa hlášku nevybírá vůbec (dřívější `?ulozeno`, `?hotovo`, `?chyba=…` apod. zmizely), takže odkazem nejde
  podvrhnout ani text, ani zprávu z katalogu. Cookie nese id domácnosti a jinde se nezobrazí.
- Stránka, která potřebuje víc než text (např. Kategorie, náhled sady, Ke schválení a Pravidla s odkazem „Vrátit“ na
  existující undo), si hlášku převezme `claimFlash` a předá ji do `tenantPage(c, title, body, { toasts })`.
- Dávkové nahrávání výpisů posílá dávky s `Accept: application/json` a `X-Upload-Batch`; server počty dávek
  sčítá do jedné flash hlášky a skript pak stránku jen znovu načte.
- `.callout` (info/varování/chyba) je trvalé upozornění v obsahu (prázdný přehled, chybějící klíč, vypnutá
  služba, bezpečnostní varování), ne přechodná hláška. `.error-text` zůstává jen pro chybový stav v buňce
  nebo řádku tabulky.

## Tlačítka a ikony

- Sada ikon je v `apps/web/src/icons.ts`, pomocníci v `apps/web/src/ui.ts` (`button`, `iconButton`, `iconLink`,
  `linkButton`, `confirmAction`, `infoTip`, `callout`, `saveState`).
- Zelená (výchozí `button`) vytvořit/potvrdit/uložit, šedá `secondary` vedlejší akce, plná červená `danger`
  jen pro nevratné smazání a vždy až v potvrzení, obrysová červená `reject` pro vratné odmítnutí nebo odebrání.
  Tlačítko jen s ikonou má `aria-label` a stejný tooltip (`data-tip`, CSS při najetí i fokusu).
- Potvrzení nevratné akce je `confirmAction`: `<details>` s vysvětlením a teprve v něm plné červené odeslání,
  funguje bez JavaScriptu (skript jen zavírá Escape/klepnutím mimo). Formulář posílá `potvrzeno=1` a server
  bez něj nic neudělá (smazání hesla k PDF, nová e-mailová adresa, odpojení Google Disku, zrušení přístupu
  připojené aplikace). Smazání kategorie má vlastní potvrzovací krok.

## Panel filtrů a výběr období (RFIN-67)

- Pohyby, Přehledy a Rozpočet (i detail nemovitosti) mají filtry ve sbalitelném panelu `filterPanel`
  (`apps/web/src/filter-panel.ts`): `<details>` s nadpisem „Filtr“, ikonou a jednořádkovým souhrnem aktivních filtrů
  (např. „01. 01. 2024 – 31. 12. 2024 · Kategorie: Bydlení (včetně podkategorií) · Hledat: „xyz““, bez filtrů „Bez filtru“).
  Panel je ve výchozím stavu sbalený, souhrn je vidět vždy. Rozbalený ukáže mřížku polí s popisky nad nimi
  (4 sloupce, pod 1100 px 2, na mobilu 1), tlačítko „Použít“ a při aktivním filtru „Zrušit filtry“. Funguje bez JS.
- Pole „Období“ (`periodField`) je tlačítko s názvem období (předvolba, „d. m. rrrr – d. m. rrrr“, u měsíců
  „leden 2024 – březen 2024“, prázdné „Celá doba“). Otevře panel s poli Od/Do, předvolbami a „Hotovo“. Předvolby a Hotovo
  zapíná `/assets/ui.js` (bez JS jsou skryté a pole Od/Do se vyplní ručně); předvolba jen vyplní Od/Do, Hotovo panel
  zavře a filtr se odešle až tlačítkem „Použít“. Escape a klepnutí mimo panel ho zavřou.
- Předvolby počítá server z dnešního data v Europe/Prague (`periodPresets` v `apps/web/src/period.ts`, čisté funkce):
  Tento/Minulý měsíc, Tento/Minulý kvartál a Letos jsou celé kalendářní úseky; „Posledních 12 měsíců“ je ve dnech
  od stejného dne o rok dříve + 1 den do dneška, v měsících aktuální a 11 předchozích. „Celá doba“ (prázdné meze) jen
  u Pohybů. Přehledy (měsíční průměry) končí Tento kvartál a Letos aktuálním měsícem, Rozpočet celým kvartálem/rokem.
- Názvy parametrů v adrese (`od`, `do`, `ucet`…), význam filtrů i stránkování se nezměnily. Výpisy a E-maily filtr
  podle období nemají a zůstávají u `filterForm`, stejně jako Ke kontrole a Pravidelné platby.

## Kategorie podle směru (RFIN-52, RFIN-66)

Výběr kategorie v řádku Pohybů a ve formuláři hotovosti ukazuje jen kategorie, které sedí ke znaménku částky
(`categoryFitsAmount`), plus současnou nesedící s označením „(nesedí ke směru)“. Stránka `/kategorie/smer/podle-druhu`
je náhled a potvrzení hromadného nastavení směru podle druhu kategorie, detail v docs/categories.md.

## Nápověda za ikonou „i“

`infoTip` je `<button>` s `aria-describedby` na `role="tooltip"`. Bez JavaScriptu se ukáže najetím nebo fokusem,
skript (`/assets/ui.js`) přidá klepnutí (mobil), `aria-expanded` a Escape. Do nápovědy patří dlouhé vysvětlující
odstavce (Doklady, Ke schválení, Investice, Záloha, Pohyby, Osoby, CSV formáty…); bezpečnostně důležitá
upozornění (soukromý klíč se ukáže jen jednou, místní aplikace u souhlasu MCP, hesla se už nezobrazí) zůstávají
viditelně v textu.

## Automatické ukládání

- Společný indikátor `.save-state` (Čeká na uložení… / Ukládám… / Uloženo / Neuloženo · zkusit znovu) a chybové
  hlášky používá i autosave kategorie pohybu (kontrakt beze změny, viz docs/transaction-autosave.md).
- Formuláře úprav existujících záznamů s `data-autosave-form` (osoby, role a moduly přístupů, název domácnosti,
  účet) skript odesílá po změně přes `fetch` s `Accept: application/json` na stejný existující POST endpoint, který
  zapisuje přes audit/sadu změn; bez JavaScriptu zůstává tlačítko Uložit a běžný POST s přesměrováním.
  Same-origin hlídá `csrf()` a pro JSON požadavky pod `/t/` navíc middleware v `app.ts` ještě před routou.
  Odpověď je `{ok, kind, message}` nebo `{ok:false, error}` se stavem 400. Volitelné `fields` (jméno → text) skript
  zapíše do skrytých polí formuláře (např. nový snímek `stav` u hotovosti, docs/cash.md).
- U účtu se číslo, kód banky, IBAN a měna (mění párování výpisů a převodů) automaticky neukládají
  (`data-autosave-manual`): po jejich změně se autosave formuláře zastaví a uloží se tlačítkem.
- Nové záznamy se dál zakládají zeleným tlačítkem.

## Ke schválení (RFIN-57)

`/t/:tenantId/ke-schvaleni` (`apps/web/src/approval-routes.ts`) spojuje dřívější seznamy Schvalované změny
(`/zmeny`) a Návrhy pravidel (`/pravidla/navrhy`). Stránka jen čte; každé rozhodnutí míří na stávající POST endpoint
a jeho logiku (`/zmeny/:id/potvrdit|odmitnout|vratit`, `/pravidla/navrhy/:id/potvrdit|odmitnout`).

- Záložky `?zalozka=historie` (jinak „Čeká na vás“), filtr `?typ=claude` (sady změn) / `?typ=pravidla` (návrhy pravidel
  z oprav), stránkování `?strana=`. Oba zdroje se čtou jedním dotazem `UNION ALL` přes `TenantScope.prepare` a řadí
  podle `created_at`.
- Výběr sad je stejný jako dřív na `/zmeny` (`source` mcp/ui, politika z `CHANGE_POLICIES`), návrhů stejný jako na
  `/pravidla/navrhy`. Čekající = `proposed` / `pending`, historie = ostatní stavy.
- Oprávnění kopíruje původní stránky: stránku otevře jen `transactions:read` (host bez něj dostane 403 a v menu ji
  nevidí). Sady změn vidí a rozhoduje jen vlastník; člen a host s modulem transakcí vidí jen návrhy pravidel bez
  akcí. Katalogové sady mají v seznamu jen Náhled, potvrdit, odmítnout i vrátit je lze jen v úplném katalogovém
  náhledu.
- Formuláře nesou skryté `zpet` (`ceka`/`historie`) a `typ`; server z nich sestaví návrat jen z pevných hodnot, takže
  formulářem nejde podstrčit jinou adresu. Bez `zpet` se po rozhodnutí sady vrací na její detail jako dřív. Po
  potvrzení sady nabídne hláška „Vrátit“ (stávající undo).
- `GET /zmeny` přesměruje (303) na `?typ=claude` (s `?stav=applied|rejected|reverted` na historii), `GET
/pravidla/navrhy` na `?typ=pravidla`. Detail sady `/zmeny/:id`, jeho audit a POST endpointy zůstávají; odkaz zpět
  z detailu vede na Ke schválení.
- Hromadné rozhodnutí (RFIN-72): na záložce Čeká má vlastník u každé sady, kterou jde potvrdit přímo ze seznamu,
  zaškrtávátko (`form="sady-vybrane"`, „Vybrat vše na stránce“) a tlačítka Schválit/Odmítnout vybrané s potvrzením
  v modalu. `POST /ke-schvaleni/sady` (`akce=schvalit|odmitnout`, `potvrzeno=1`, nejvýš 50 různých `id`) ověří
  vlastníka znovu a rozhodne sady postupně, každou samostatně přes `decideApproved` (vlastní D1 dávka s guardy,
  auditem a undo, žádná společná dávka). Neúspěch jedné ostatní nezastaví; katalogové sady, už rozhodnuté a nenalezené
  se přeskočí s důvodem. Přetížená D1 zbytek přeruší a hláška řekne, kolik se nestihlo (zůstaly ke schválení).
  Výsledek je flash `changes_bulk_*` (počty a nejvýš 6 neprovedených sad jménem s důvodem z katalogu `BULK_REASONS`).
  Návrhy pravidel z oprav se hromadně nerozhodují: mají vlastní endpointy, potvrdit jde jen návrh s doloženou
  opravou a pro hromadné odmítnutí slouží „Odmítnout návrhy z neopakovaných plateb“.
- Opakované potvrzení, odmítnutí či vrácení sady, která už je v cílovém stavu (dvojklik, druhá záložka), nevrací 409,
  ale přesměruje na detail sady s informační hláškou „Sada už je provedená/odmítnutá/vrácená“. Obecně `ui.js` po
  odeslání POST formuláře (mimo autosave a `method="dialog"`) zablokuje jeho tlačítka; uvolní je návrat zpět
  (bfcache) nebo 10 s bez opuštění stránky.

## Pravidla (RFIN-58)

`/t/:tenantId/pravidla` (`apps/web/src/rule-routes.ts`, doménová část `apps/web/src/rule-admin.ts`) ukazuje aktivní
pravidla (`enabled = 1`) v pořadí klasifikace (`priority`, `created_at`, `id`).

- Sloupce: **Když** (čitelný popis podmínek včetně stávajícího vzoru), **Zařadit do** (kategorie s cestou, typ,
  pravidelnost; archivovaná kategorie je označená, klasifikace takové pravidlo přeskočí), **Původ** (Naučené =
  `learned = 1` nebo na pravidlo odkazuje návrh z oprav, stejně jako v `loadRules`; jinak Ruční) a **Použito ×**
  (počet pohybů s `classified_by = 'rule'` a `rule_id` pravidla, tedy těch, které pravidlo zařadilo a nikdo je od té
  doby ručně nepřeřadil; kumulativní `rules.hits` se nepoužívá, protože ho nesnižuje undo ani oprava).
- Hledání `?hledat=` filtruje na serveru (název, popis podmínek a cíle bez diakritiky), stránkování `?strana=`.
- Pruh „N návrhů pravidel z oprav čeká ve Ke schválení“ (odkaz `/ke-schvaleni?typ=pravidla`) se ukáže, když čeká
  aspoň jeden návrh; vidí ho každý, kdo stránku smí otevřít (návrhy pravidel na Ke schválení čte i člen a host).
- Oprávnění: číst smí `transactions:read` (vlastník, člen, host s modulem transakcí; host bez něj 403 a položku
  v menu nevidí, stejně jako u Ke schválení). Formuláře a zápisy jen aktuální vlastník.
- **Zápis** je nový caller stejné aplikační logiky jako schvalované MCP zápisy (`proposeApproved`, politika
  `mcp_classification_v1`, `source: 'ui'`): vznikne immutable review a vlastník ji tímtéž odesláním hned potvrdí
  (`applyProposed`, při chybě se návrh odmítne – stejně jako rychlé úpravy katalogu). Platí tedy stejná validace:
  žádný nový ani změněný vzor (regex; stávající jde ponechat nebo odebrat zaškrtávátkem), osoba v akcích odmítnuta
  (pole s osobou ve formuláři vrátí chybu; starší pravidlu se osoba při uložení odebere), kategorie musí sedět ke
  směru, který podmínky připouštějí (RFIN-52, znovu i v D1 dávce), jen aktivní kategorie a neuzavřený účet rodiny.
  Úprava posílá dílčí patch jen změněných polí formuláře, ostatní podmínky se zachovají. Naučené pravidlo jde jen
  smazat (stejně jako přes MCP).
- **Smazání** (`confirmAction`, server bez `potvrzeno=1` nic neudělá) je sada stejné politiky: pravidlo bez odkazů
  se smaže, pravidlo, na které odkazují pohyby (`transactions.rule_id`) nebo návrh z oprav, se jen vypne
  (`enabled = 0`), protože cizí klíče by smazání nedovolily a historie zařazení zůstává. Vypnuté pravidlo ze seznamu
  zmizí.
- Po uložení i smazání nabídne hláška „Vrátit“ (`POST /zmeny/:id/vratit` se `zpet=pravidla`, návrat jen na pevnou
  cestu stránky Pravidla). Sady jsou i v historii Ke schválení jako „Návrh z aplikace“.
- **Použít pravidla znovu** (`POST /pravidla/pouzit`, jen vlastník, `reapplyRules` v `rules.ts`): pustí aktuální
  pravidla na pohyby bez kategorie, které nezařadil člověk, i na pohyby s `classified_by = 'rule'`, takže nové pravidlo
  s vyšší předností opraví dřívější zařazení jiným pravidlem. Ruční (`user`), MCP a importní zařazení ani spárované
  převody (`pair_id`) nemění; kategorie proti znaménku pohyb přeskočí celý. Zapisuje jen skutečné změny jako sady
  `system` „Pravidla použitá znovu“ (po 500 operacích). „Vrátit“ v hlášce (`POST /pravidla/pouzito/:id/vratit`) vrátí
  všechny sady téhož běhu (stejný autor, do dvou minut od první); jinak se nic jiného než tyto sady vrátit nedá.

## Přehled domácnosti, Výpisy a E-maily (RFIN-59)

`/t/:tenantId/` (`apps/web/src/overview.ts`) je jen ke čtení a nic nezapisuje.

- **Rozložení podle návrhu (RFIN-90)**: hlavička s měsícem (odkaz na Reporty) a hotovostním pohybem, karty Čisté
  jmění (jen s modulem `networth`, `netWorthOn` k dnešku v primární měně; neúplné = známý mezisoučet a počet položek
  bez ocenění), Příjmy, Výdaje a Bilance aktuálního měsíce, pod nimi řádky „k vyřešení“, Výdaje měsíce podle hlavních
  kategorií (proti minulému měsíci), Investice (jen s modulem, `productPerformance` po měnách, bez grafu), posledních
  8 pohybů (bankovní i hotovost, odkaz na detail v Pohybech) a Nejbližší termíny (smlouvy s modulem `contracts` přes
  `deadlinesOverview`, končící záruky s modulem dokladů, 45 dní).
- **Řádky k vyřešení** berou počty z `loadBadges` (stejný dotaz jako odznaky menu a Úkoly v horní liště, `pending` =
  `pendingChanges` + `pendingRules`): pohyby bez kategorie (`/pohyby?kategorie=bez`), ke schválení a e-maily od
  nepovoleného odesílatele (posledních 30 dní) vidí jen vlastník. Výpisy s chybou (`failed`, odkaz `/vypisy?stav=failed`)
  a výpisy čekající na účet (`needs_review` s chybou „Účet … není v této rodině evidovaný“, odkaz
  `/vypisy?stav=needs_review`) vidí každý s `transactions:read`. E-maily vedou na `/emaily?stav=sender_not_allowed`
  a ukazují se jen s `transactions:write` (stejně jako položka menu). Bez položek blok napíše, že nic nečeká.
- **Aktuální měsíc** (pražský čas): příjmy, výdaje a bilance celé domácnosti z `overviewMonth` v `reports.ts`, tedy
  stejný dotaz jako Reporty (Kč na haléře, „známý mezisoučet“ při chybějícím přepočtu nebo typu); šipka s procenty je
  změna proti minulému měsíci. Výdaje podle kategorií jdou přes strom kategorií (`categoryTreeStatement`, kořenové
  kategorie). Když částky nejde bezpečně vyčíslit, ukáže se upozornění místo čísel. Dole poslední nahraný výpis
  (odkaz `/vypisy?id=`).
- Host bez `transactions:read` se dál přesměruje na Doklady nebo Investice; host bez obou modulů dostane místo 403
  stránku s upozorněním, že jeho přístup nezahrnuje žádný přehled (bez jakýchkoli bankovních dat).
- **Výpisy** (`/vypisy`) jsou jen nahrané výpisy: nahrávání, filtry, stránkování, Zpracovat znovu, Schválit účet a
  nahrát, odkaz na E-maily. Smazat výpis (modal `<dialog>`, jednotlivě i hromadně zaškrtnutím řádků, `POST /vypisy/smazat` s `id`, nejvýš 50; `statements/delete.ts`) jde jen
  u nezpracovaného výpisu: ne `imported`, bez `change_set_id` a bez navázaných pohybů či snímků hodnoty (guard ve
  stejné D1 dávce). Smaže řádek i originál v R2, zapíše sadu `ui` s auditem `delete` (bez undo, výpis jde nahrát
  znovu) a výsledek přílohy v `inbound_emails.result` se stejným otiskem označí `deleted`, aby e-mail nezůstal ke kontrole.
- **E-maily** (`/emaily`, `apps/web/src/statements/email-routes.ts`, jen `transactions:write`): adresa domácnosti
  a kratší adresa s tlačítkem Kopírovat (`data-copy`, tlačítko odkryje až `/assets/ui.js`, bez JS jde adresu
  označit), nová adresa za potvrzením, přijaté e-maily s filtry a Povolit a nahrát, povolení odesílatelé a hesla
  k zamčeným PDF. POST endpointy jsou stejné, jen pod `/emaily/…`.
- Staré adresy `/vypisy/email…` přesměrují: GET 303 na stejnou cestu pod `/emaily` včetně dotazu, ostatní metody 307
  (formulář ze staré otevřené stránky se pošle znovu na novou adresu se stejným tělem, oprávnění ověří cílová routa).

## Textové hledání v seznamech (RFIN-47)

- Pole `hledat` u Pohybů (protistrana, protiúčet, zpráva, VS), `hledat` u Výpisů (název souboru) a `od`/`hledat`
  u E-mailů hledají doslovný podřetězec přes `containsSql` (`instr(lower(…), lower(?))` v `listing.ts`), ne přes
  LIKE: D1 omezuje vzor LIKE/GLOB na 50 bajtů, takže delší text dřív skončil chybou 500. `%`, `_` a `\` jsou běžné
  znaky; velikost písmen se sjednocuje jen u ASCII (jako dřív u LIKE), diakritika se nenormalizuje.
- Server přijme po oříznutí mezer nejvýš 100 znaků (`SEARCH_MAX_LENGTH`, stejně jako `maxlength` formuláře, počítáno
  v UTF-16 jako prohlížeč). Delší text nebo řídicí znaky se nezkracují ani neignorují: stránka vrátí 400 s hláškou
  u filtrů, prázdným seznamem a zadanou hodnotou ve formuláři. Ostatní filtry a stránkování (odkazy drží text
  v adrese) fungují s hledáním beze změny.

## Přehledy podle stromu kategorií (RFIN-61)

Tabulky kategorií v Přehledech jsou rozbalovací strom (`<details>`, mřížka `.rtree`/`.rt-row` místo `<table>`): kořen
se součtem celé větve, uvnitř „Přímo v kategorii …“ a podkategorie. Filtr Pohybů má zaškrtávátko „včetně
podkategorií“ (`podkategorie=1`), které s vybranou kategorií zahrne celou její větev do výpisu, počtu i součtů.
Detail v docs/reports.md.

## Pravidelné platby (RFIN-21)

`/t/:tenantId/pravidelne-platby` (`apps/web/src/recurrence/routes.ts`, menu Transakce) čte `recurring_series` pro
každého s `transactions:read`; host bez tohoto modulu dostane 403 a položku v menu nevidí. Tabulka ukazuje protistranu,
účet a směr, interval, obvyklou částku, poslední platbu, změnu částky (stará → nová od data, řádek „Nová částka“,
když se poslední platba liší od doložené částky), počet plateb a stav (probíhá / skončila, předpokládaný další
termín jen informativně, počet pohybů s jinak nastavenou pravidelností). Filtr: probíhající, skončené, se změnou
částky, sporné; nejvýš 500 řádků. Ikona „i“ u nadpisu vysvětluje, jak se pravidelnost určuje a co detekce
nepřepíše (podrobně docs/recurrence.md).

Jen vlastník vidí sekci „Výjimky z pravidla jednorázových plateb“ (zaškrtnutí kategorií, auditovaná sada `ui`
s CAS, posledních pět změn s tlačítkem Vrátit) a tlačítko „Přepočítat teď“ (nejvýš 1000 změn, hláška s počty).
Přehled domácnosti v bloku „Vyžaduje pozornost“ ukazuje probíhající řady s novou částkou a řady ve sporu s odkazem
na filtrovanou stránku.

## Správa domácností a správce aplikace (RFIN-60)

`/sprava/domacnosti` (`apps/web/src/admin.ts`) je mimo rodinu, používá jednoduchý `page` s vlastní oblastí hlášek
(flash s rozsahem `ADMIN_FLASH_SCOPE`, na stránkách rodiny se neukáže).

- **Přístup** má jen globální správce aplikace: `users.is_app_admin = 1` (migrace 0024), nastavuje se jen přímo v D1,
  nikdy z aplikace. Příznak se čte s relací při každém požadavku (`getSessionUser`, zakázaný uživatel relaci nemá);
  nesprávce dostane na všech cestách `/sprava/*` (GET i POST) 404, aby nepoznal, že stránka existuje. POST hlídá
  `csrf()` (Origin) jako ostatní formuláře.
- **Seznam**: název, vlastníci (e-maily), počet členů a nezavřených účtů, Upravit, Archivovat (`confirmAction`,
  `potvrzeno=1`) nebo u archivované Obnovit. Správce tu nevidí data rodiny (pohyby, účty, osoby); do rodiny se dostane
  jen tehdy, je-li sám jejím členem. Počty účtů se čtou přes `TenantScope.prepare` dotčené rodiny jednou dávkou.
- **Nová domácnost**: název a vlastník z uživatelů s povoleným přihlášením (`users`, `disabled = 0`). V jedné D1
  dávce vznikne `tenants`, vlastnické `memberships` a dva řádky `audit_log`. Správce se členem nestává.
- **Detail**: přejmenování, nastavení vlastníka a seznam uživatelů s přístupem (jen e-mail a role). Nastavení
  vlastníka vybraného uživatele přidá jako vlastníka (nebo povýší jeho členství, moduly hosta zmizí) a všechny
  dosavadní vlastníky změní na členy, vše v jedné dávce s auditem. Dosavadní vlastník tím ztratí zápisy přes MCP
  a jeho připojení Google Disku přestane zálohovat (stejně jako při změně role vlastníkem). Členy a přístupy dál
  spravuje vlastník na stránce Domácnost / Členové a přístupy.
- **Audit**: každá změna je řádek `audit_log` dotčené rodiny (`source = 'ui'`, `user_id` správce, entita `tenants`
  nebo `memberships`, před/po) – stejně jako přejmenování a přístupy na stránce Domácnost, bez sady změn.
- **Primární měna domácnosti** (RFIN-71) se nastavuje na stránce Domácnost (`POST /t/:id/domacnost/mena`) jen
  vlastníkem: výběr z CZK a měn, jejichž kurz ČNB ukládá cron (`primaryCurrencies()`, bez HRK). Zápis má v jedné
  dávce guard na aktuálního vlastníka a původní hodnotu; audit `tenants` (před/po) vznikne jen se skutečnou změnou,
  bez sady změn a undo (jako přejmenování). Ostatní role měnu jen vidí.
- **Archivace** nastaví `tenants.archived_at`, nic nemaže. Archivovaná domácnost se nenabízí v přepínači ani výběru
  (`/?vyber=1`), uložená výchozí domácnost na ni se ignoruje (sloupec zůstává, po obnovení platí znovu) a
  `/t/:id/…` vrací všem 404 (`listMemberships` ji vynechá, takže i `requireTenant`, souhlas MCP a výchozí domácnost).
  Stávající MCP připojení se při každém požadavku odmítnou (`loadConnection`), nezrušují se. Týdenní záloha na Disk,
  noční údržba a přepočet kurzů ji přeskočí a e-maily na její adresu pro výpisy se odmítnou jako neznámá adresa.
  Noční export celé D1 do R2 ji dál obsahuje. Obnovení vrací `archived_at` na NULL (auditováno).
- Odkaz „Správa domácností“ je v přepínači domácnosti a na stránce výběru / bez domácnosti jen pro správce.

## Tagy (RFIN-53)

Bankovní řádek v Pohybech ukazuje tagy jako nenápadné štítky (`chip chip-tag`, archivovaný čárkovaně) pod kategorií.
Vlastník je odebere × a přidá malým výběrem „+ tag“ jen z aktivních tagů; uložení je automatické se společným
indikátorem a hláškami jako u kategorie. Bez tagů v katalogu se editor nezobrazí. Filtr Pohybů má skupinu
zaškrtávátek „Tagy (pohyb má všechny vybrané)“ (AND); hotovost tagy nemá a s filtrem tagů se nezobrazuje. Katalog
tagů je na stránce `/t/:tenantId/tagy` (odkaz z Kategorií a z patičky Pohybů, bez položky menu): založení,
přejmenování, archivace/obnovení s hláškou Vrátit a seznamem posledních změn včetně vazeb. Detail v docs/tags.md.

## Rozdělení pohybu (RFIN-62)

Rozdělený bankovní pohyb je v Pohybech jednou, místo výběru kategorie má štítek „Rozděleno“ s rozbalitelným
seznamem částí (`<details>`), kategorii pohybu s poznámkou, že se v součtech nepoužívá, a odkaz „Upravit
rozdělení“; neplatný rozpad je označen chybou. Vlastník u otypovaného pohybu vidí odkaz „Rozdělit“. Editor
`/t/:tenantId/pohyby/:id/rozdeleni` je prostý formulář bez JavaScriptu (řádky kategorie/částka/poznámka, Přidat
řádky, Odebrat, Použít šablonu, Uložit, Zrušit rozdělení); částky se píší kladně, směr dodá pohyb, a nabízejí se
jen kategorie stejného druhu a směru. Šablony jsou na `/t/:tenantId/pohyby/sablony-rozdeleni` (odkaz z editoru).
Filtr Pohybů „Rozdělení“ (rozdělené / nesedící) hotovost vylučuje. Detail v docs/splits.md.

## Hotovost (RFIN-22, RFIN-65)

Hotovost nemá vlastní stránku ani položku menu; `/t/:tenantId/hotovost` přesměruje na Pohyby. Vlastník přidá
hotovostní pohyb tlačítkem „Přidat hotovostní pohyb“ v Pohybech (`/pohyby/hotovost/novy`, `apps/web/src/cash/routes.ts`):
prostý formulář s výdaj/příjem, částkou, měnou, datem, kategorií podle směru, popisem a osobou, zelené Uložit.
Hotovostní řádky jsou v seznamu Pohybů se štítkem Hotovost; oprava (`data-autosave-form`) a smazání (`confirmAction`)
jsou na stránce záznamu, po každé změně hláška s Vrátit. Výběr z bankomatu i vklad hotovosti jsou běžné bankovní
pohyby bez vyúčtování. Detail v docs/cash.md.

## Rozpočet (RFIN-27)

`/t/:tenantId/rozpocet` (`apps/web/src/budget/routes.ts`, menu Přehledy › Rozpočet, odkaz z Přehledů se stejným
obdobím, účtem a osobou) čte každý s `transactions:read`; definice předplatných jen vlastník a člen. Detail nemovitosti
`/rozpocet/nemovitosti/:id`. Nastavení (nemovitost, mapování) jen vlastník: obyčejné formuláře se snímkem `stav`,
odebrání za `confirmAction`, po každé změně hláška s Vrátit a seznam posledních změn. Metoda a limity v docs/budget.md.

## Obálky (RFIN-34)

`/t/:tenantId/obalky` (`apps/web/src/envelopes/routes.ts`, menu Přehledy › Obálky) a detail `/obalky/:id` čte každý
s `transactions:read`; host bez tohoto modulu dostane 403 a položku v menu nevidí. Seznam aktivních obálek (cíl,
vyčleněno, zbývá, potřebný příspěvek, krytí), krytí po účtech, podklad rezervy a archivované obálky. Zakládání,
úpravy, přidělení zůstatku účtu a potvrzení vypočtené rezervy jen vlastník: obyčejné formuláře se snímkem `stav`
(u přidělení navíc součet přidělení na účtu), přidělení nad doložený zůstatek jen se zaškrtnutím, po každé změně
hláška s Vrátit a seznam posledních změn. Kontrakt v docs/envelopes.md.

## Čisté jmění (RFIN-37)

`/t/:tenantId/jmeni` (`apps/web/src/networth/routes.ts`, menu Přehledy › Čisté jmění) a detaily `/jmeni/uvery/:id`
a `/jmeni/aktiva/:id` čte každý s modulem `networth`; bez něj 403 a položka v menu chybí, host jen s tímto modulem jde
z přehledu domácnosti rovnou sem. Stav k datu (`?k=RRRR-MM-DD`): součty po měnách, Kč s použitými kurzy, úplnost,
aktiva a závazky s datem, stářím a zdrojem, nezapočtené položky s důvodem a vývoj ke koncům měsíců. Host bez
pohybů/investic vidí banku a investice jen jako souhrn. Detail úvěru: refinanční podklad, doložené jistiny, sazby,
splátky a neověřený dopočtený kalendář. Formuláře (jen vlastník) vytvoří návrh a přesměrují na jeho náhled ke
schválení. Kontrakt v docs/net-worth.md.

## Smlouvy a pojistky (RFIN-38)

`/t/:tenantId/smlouvy` (`apps/web/src/contracts/routes.ts`, menu Přehledy › Smlouvy a pojistky) a detail
`/smlouvy/:id` čte každý s modulem `contracts`; bez něj 403 a položka v menu chybí, host jen s tímto modulem jde
z přehledu domácnosti rovnou sem. Přehled: seznam smluv s úplností podkladů, nadcházející termíny (`?dni=`, 1–730,
výchozí 90) s podkladem a s modulem pohybů úhrady ke kontrole za 12 měsíců. Detail: údaje se zdrojem, termíny na
12 měsíců, potvrzené termíny, částky a s modulem pohybů úhrady po splatnostech (`?od=&do=`) s kandidáty. Formuláře
(jen vlastník) vytvoří návrh a přesměrují na jeho náhled ke schválení. Kontrakt v docs/contracts.md.

## Ke kontrole (RFIN-28)

`/t/:tenantId/ke-kontrole` (`apps/web/src/review/routes.ts`, menu Transakce › Ke kontrole, odkaz „Celý seznam ke
kontrole“ v bloku Vyžaduje pozornost) čte každý s `transactions:read`; host bez tohoto modulu dostane 403 a položku
v menu nevidí. Dlaždice s počty a stránkovaný seznam vybrané skupiny (filtry období, účtu a osoby), každá položka
odkazuje na detail nebo na stávající akci; stránka nic nezapisuje. Skupina příjmu e-mailem jen pro vlastníka (stejně
jako E-maily). Ke schválení zůstává místem rozhodnutí o návrzích; Ke kontrole na něj jen odkazuje. Nastavení
očekávaných výpisů `/ke-kontrole/ocekavane-vypisy` mění jen vlastník: obyčejné formuláře se snímkem `stav`,
zrušení za `confirmAction`, po každé změně hláška s Vrátit a seznam posledních změn. Metoda a meze v
docs/review-list.md.

## Měsíční souhrn (RFIN-29)

`/t/:tenantId/souhrn` (`apps/web/src/summary/routes.ts`, menu Přehledy › Měsíční souhrn) otevře každý
s `transactions:read`; host bez tohoto modulu dostane 403 a položku v menu nevidí. Náhled souhrnu za zvolený měsíc
(výchozí poslední ukončený) podle přístupu přihlášeného, vlastní odběr (Zrušit odběr / Znovu odebírat). Jen vlastník
vidí stav konfigurace odesílání, nastavení (obyčejný formulář se snímkem `stav`), příjemce z aktuálních členů,
historii odeslání s ručním „Poslat znovu“ (povinné vysvětlení) a posledních 10 změn s Vrátit. Po každé změně
nastavení hláška s Vrátit. Kontrakt v docs/monthly-summary.md.

## Ke kontrole a Rozpočet podle návrhu (RFIN-94)

- Ke kontrole: hlavička stránky, místo mřížky dlaždic přepínač skupin jen se skupinami, ve kterých něco je (počet
  barevně podle závažnosti); prázdné skupiny jsou sbalené pod „Bez nálezů (N)“ a dají se dál otevřít. Vybraná skupina
  je karta se seznamem. Počty a podmínky skupin se nemění.
- Rozpočet: hlavička s tlačítkem Přehledy, řada souhrnných karet (pravidelné platby zaplaceno a očekáváno z evidence,
  nahodilé, mimořádné, neurčená pravidelnost; částky po měnách, nic se nepřepočítává) a sekce jako karty. Souhrn
  frekvence je řada polí místo seznamu. Výpočty beze změny.
- Doklady, Smlouvy a pojistky, Obálky a Čisté jmění mají hlavičku stránky (`pageHeader` v `ui.ts`: nadpis, podtitul,
  akce vpravo, například Nahrát doklad, Nová smlouva, Založit obálku nebo volba data) a sekce jako karty
  (`sectionCard`).
- Doklady (RFIN-95) slouží třem úkolům v tomto pořadí: nahrát, spárovat, najít. Pod hlavičkou (Podklad k DPH, Nahrát
  doklad) je řada odkazů s počty (Ke spárování, Spárované, Ke kontrole a Čeká na platbu z párování e-mailu, Platby bez
  dokladu, Záruky), pak přetahovací pole, sekce Ke spárování a tabulka Spárované doklady s pohybem (datum, částka,
  protistrana; jen se čtením pohybů). Ke spárování ukazuje vlastní nahrání vlastníka, ke kterým ještě není schválený
  doklad s aktivní vazbou (stejný otisk), a propadlá nedokončená nahrání vynechá; počet i seznam mají stejnou podmínku.
  Očekávaný doklad a nastavení čtení přes AI jsou sbalené na konci. Host vidí jen tabulku a odkazy na záruky
  (a chybějící doklady, má-li pohyby).
- Nastavení má místo vodorovných záložek svislé menu po skupinách Domácnost / Data / Integrace vedle obsahu
  (`NavTab.group`, pořadí `SETTINGS_GROUPS`); výchozí stránka položky Nastavení zůstává první viditelná záložka.
- Reporty (Přehledy), Měsíční souhrn, Podklad k DPH a Opatrovnictví mají hlavičku stránky s akcemi (Rozpočet, volba
  měsíce, stažení CSV a ZIP, roky podkladu). Úplnost podkladů Přehledů je sbalená pod grafy, sekce oddělené čarou;
  náhled souhrnu je před nastavením odběru.
