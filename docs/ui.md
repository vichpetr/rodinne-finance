# Rozložení a společné prvky UI (RFIN-55, RFIN-56, RFIN-57)

Stránky pod `/t/:tenantId/` vykresluje `tenantPage` (`apps/web/src/layout.ts`): horní lišta s přepínačem
domácnosti, levé menu, drobečková navigace „Domácnost / Skupina / Stránka“ a obsah. Přihlášení, výběr
domácnosti, souhlas MCP, klíč k zálohám a chybové stránky používají jednodušší `page` bez menu.

- **Menu** (`NAV` v `layout.ts`) má skupiny Přehledy, Transakce a Domácnost. Viditelnost položky kopíruje
  kontrolu přístupu její routy (role, moduly hosta), takže menu nikdy nevede na 403. Položky bez stránky
  (Předplatná, Rozpočet, Pravidla) jsou neaktivní „připravujeme“. Aktivní položka je nejdelší shoda prefixu cesty
  (`also` přidává další prefixy, např. detail sady `/zmeny/:id` patří pod Ke schválení).
- **Odznaky** počítá jeden dotaz přes `TenantScope.prepare`, jen při `transactions:read`: pohyby bez kategorie,
  výpisy ve stavu `failed`; vlastníkovi navíc čekající sady změn (`proposed` s politikou z `CHANGE_POLICIES`)
  - čekající návrhy pravidel a e-maily od nepovoleného odesílatele za posledních 30 dní. Odznak Ke schválení (v menu
    i ikona v horní liště) tak počítá jen položky, o kterých může rozhodnout přihlášený uživatel.
- **Sbalení na ikony**: cookie `rf_menu=collapsed` nastavuje skript `/assets/nav.js`; server ji čte, takže se
  stránka vykreslí správně i bez JS. Bez cookie je menu rozbalené. Na úzké obrazovce (≤ 900 px) je menu
  výsuvný panel ovládaný checkboxem (funguje bez JS). Skupiny jsou `<details>`.
- **Výchozí domácnost** je `users.default_tenant_id` (migrace 0023). `/` přesměruje při jediné domácnosti nebo
  při uložené výchozí, ve které je uživatel stále členem; jinak ukáže výběr (`/?vyber=1` ho vynutí). Ukládá ji
  `POST /vychozi-domacnost` (CSRF přes kontrolu Origin, jen domácnost, kde je uživatel členem). Je to nastavení
  uživatele, ne data rodiny, proto se neaudituje (stejně jako jméno a poslední přihlášení).
- Barva avataru domácnosti je odvozená z jejího id (8 tříd `av-N`), protože CSP nepovoluje inline styly.
- Světlý i tmavý režim přes `prefers-color-scheme` a CSS proměnné v `styles.ts`.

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
- Stránka, která potřebuje víc než text (např. Kategorie, náhled sady a Ke schválení s odkazem „Vrátit“ na existující
  undo), si hlášku převezme `claimFlash` a předá ji do `tenantPage(c, title, body, { toasts })`.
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
  Odpověď je `{ok, kind, message}` nebo `{ok:false, error}` se stavem 400.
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
