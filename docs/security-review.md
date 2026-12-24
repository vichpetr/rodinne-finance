# Bezpečnostní review před ostrým provozem (RFIN-40)

Stav k prosinci 2026, větev `RFIN-40-bezpecnost`. Review prošlo kód `apps/web/src`, migrace, skripty v `scripts/`
a konfiguraci `wrangler.jsonc`. Dokument neobsahuje žádná reálná data; příklady v testech jsou syntetické.

Závažnost: **vysoká** (únik dat jiné rodiny nebo převzetí účtu), **střední** (zneužitelné za realistických
podmínek, omezený dopad), **nízká** (obrana do hloubky, DoS jednoho požadavku, provozní riziko), **info**.

## Shrnutí

| #   | Nález                                                                                | Závažnost | Stav     |
| --- | ------------------------------------------------------------------------------------ | --------- | -------- |
| 1   | Logy chyb obsahovaly celý text výjimky (může nést vstup, hodnoty z D1, data rodiny)  | střední   | opraveno |
| 2   | Kontrola XLSX „bomb“ věřila deklarovaným velikostem; SheetJS čte jiný konec adresáře | nízká     | opraveno |
| 3   | E-mail mohl mít neomezený počet příloh (ukládání do R2, import v jednom běhu)        | nízká     | opraveno |
| 4   | Odesílatel e-mailu se ověřuje jen podle adres `From`, bez SPF/DKIM/DMARC             | střední   | otevřené |
| 5   | Formulářové POSTy načítají tělo bez limitu velikosti                                 | nízká     | otevřené |
| 6   | Noční záloha v R2 není šifrovaná na úrovni aplikace a obsahuje všechny tabulky       | nízká     | otevřené |
| 7   | `xlsx` je tarball z CDN, `pnpm audit` ho nevidí                                      | nízká     | otevřené |
| 8   | Relace platí 30 dní bez nečinnostního limitu a bez „odhlásit všude“                  | nízká     | otevřené |
| 9   | Vlastník při přidávání člena pozná, zda je e-mail na allowlistu                      | info      | otevřené |
| 10  | `decrypt-backup.mjs` rozbaluje gzip bez limitu                                       | info      | otevřené |

Nová regresní sada: `apps/web/test/security-review.test.ts`.

## 1. Izolace tenantů

**Zkontrolováno**

- Všechna volání `.prepare(` v `src` (skript nad zdrojáky): 324 jde přes `TenantScope` (`scope`/`tenant`/rozsahy
  z `forMembership`), zbytek přes surové `DB` jen u globálních tabulek (`users`, `sessions`, `tenants`, `fx_*`,
  `mcp_usage`, `mcp_consent_claims`), výběru rodin v cronech/poště (`email_inboxes` s `archived_at IS NULL`,
  `drive_backups`, `systemScopes`) a v exportech (`backup.ts`, `drive/export.ts` – řádek `tenants` podle `id`,
  ostatní tabulky přes scope).
- Heuristika „počet tabulek v dotazu > počet výskytů `tenant_id`“ nad všemi SQL literály: zbylé nálezy jsou CTE
  (`catalog/bulk.ts`, `catalog/undo.ts`, `catalog/money.ts`), per-uživatelské MCP tabulky a fragment
  `statements/reconciliation.ts`, který `s.tenant_id = ?1` obsahuje.
- Schéma: rodinné tabulky mají složené cizí klíče `(tenant_id, x_id)`, takže ani podvržené ID z formuláře nemůže
  odkazovat na řádek jiné rodiny.
- ID v URL a formulářích (`/t/:tenantId/*`): `requireTenant` vrací 404 pro cizí, neexistující i archivovanou rodinu;
  ID záznamů jdou vždy jako další parametr vedle `tenant_id = ?1`.
- R2 klíče: `statements/<tenant>/<sha>`, `inbound/<tenant>/<emailId>/`, `inbound-raw/<tenant>/…`, doklady přes
  `objectKey(scope, sha)`. Žádný klíč se neskládá z textu požadavku; `emailId` se nejdřív ověří v D1 dané rodiny.
- Doklady: grant je náhodný 256bit token, v D1 jen jeho SHA-256, 5 minut, vázaný na uživatele (a MCP připojení),
  před i po čtení z R2 se znovu ověří přístup a aktivní vazba; odpověď `attachment`, `nosniff`, `sandbox` CSP,
  `no-store`.
- Předplatná přes domácnosti: cizí rodina se čte jen přes `forMembership` (aktuální členství), párování z jiné
  rodiny vyžaduje vlastníka obou, MCP takovou vazbu nečte.

**Nalezeno:** nic k opravě.

## 2. Přihlášení a relace

**Zkontrolováno**

- Cookies `__Host-` prefix, `Secure`, `HttpOnly`, `SameSite=Lax`, `Path=/` (`auth.ts`, flash, Drive, OAuth souhlas).
  Token relace náhodný 256bit, v D1 jen hash; odhlášení maže řádek v D1.
- OAuth Google: state + PKCE S256 + nonce v krátké cookie, porovnání v konstantním čase, `email_verified`,
  issuer/audience přes `jose`. Návrat po přihlášení jen na `/authorize?…` (žádný open redirect).
- Zakázaný uživatel (`users.disabled`) a odebrané členství se projeví hned (kontrola při každém požadavku).
  Archivovaná rodina: `listMemberships`, MCP `loadConnection`, e-mail, Disk, údržba i kurzy ji vynechávají.
- CSRF: globální `hono/csrf` (Origin nebo `Sec-Fetch-Site: same-origin`) pro formulářové typy; JSON POSTy pod `/t/`
  mají vlastní kontrolu Origin; navíc `SameSite=Lax`. Žádný GET handler nemění data (kromě OAuth callbacku se state).
- Role: každý soubor s routami má guard (`require`/`can`, `requireOwner`, `catalogOwner`, owner middleware u Disku,
  domácnosti a změn). `/sprava/*` kontroluje `is_app_admin` z D1 u každého požadavku a nesprávci vrací 404.

**Otevřené**

- **#8 (nízká)** Relace platí pevně 30 dní, bez nečinnostního limitu a bez možnosti odhlásit ostatní zařízení.
  Doporučení: zvážit 7–14 dní nebo klouzavé prodloužení a tlačítko „Odhlásit všude“ (smaže `sessions` uživatele).
  Produktové rozhodnutí.
- **#9 (info)** Vlastník při přidání přístupu (`household.ts`, hláška `email_not_allowed`) zjistí, zda je e-mail na
  globálním allowlistu. Pro rodinnou aplikaci přijatelné; jinak sjednotit hlášku.

## 3. MCP

**Zkontrolováno:** scope `mcp:read`/`mcp:write` + aktuální role a modul při každém volání (`registerFamilyTool`),
host jen s moduly, zápis jen vlastník; maskování výstupu i chybových textů (`maskAccounts`, `maskText`); limit těla
1 MiB a 32 KiB pro OAuth; limit na IP a kvóta na uživatele; Origin kontrola na `/mcp`; záznam `mcp_tool_calls`
před spuštěním (bez argumentů a výsledků); revokace v D1 rozhoduje před KV (`loadConnection` u každého požadavku
i obnovy tokenu, jednorázová výměna kódu a rozhodnutí souhlasu); logy jen jméno chyby.

**Nalezeno:** nic k opravě. Známé omezení (holé číslo účtu ve volném textu) je popsané v AGENTS.md.

## 4. Příjem e-mailů

**Zkontrolováno:** adresa rodiny je tajná (80 bitů), neznámá adresa a archivovaná rodina se odmítnou; limit 25 MiB
před parsováním; přílohy od nepovoleného odesílatele jen do karantény (R2) a raw zpráva nejvýš 1 MiB; výpis max.
10 MiB; CSV max. 20 000 řádků a 100 sloupců; PDF parsuje `unpdf` v rámci CPU limitu Workeru; hesla k PDF šifrovaná.

**Opraveno**

- **#2 XLSX bomby (nízká).** Původní kontrola sčítala jen deklarované velikosti z centrálního adresáře. SheetJS ale
  (a) věří lokální hlavičce a rozbaluje čistým JS bez ohledu na deklaraci (při lokální velikosti 0 neomezeně alokuje),
  (b) hledá konec adresáře od konce souboru (podvrh v komentáři ZIPu) a (c) bere počet záznamů „na disku“.
  Kontrola teď vyžaduje jediný konec adresáře a shodné počty a `verifyXlsxArchive` každou položku před parsováním
  nativně rozbalí (`DecompressionStream`) s limitem na deklarovanou velikost
  (`apps/web/src/statements/tabular.ts`, volání v `apps/web/src/statements/import.ts`).
- **#3 Počet příloh (nízká).** Zpráva s víc než 20 přílohami výpisů se jen zaeviduje jako chyba s vysvětlením;
  nic se neuloží do R2 ani neimportuje (`MAX_EMAIL_ATTACHMENTS`, `apps/web/src/email.ts`).

**Otevřené**

- **#4 Ověření odesílatele (střední).** `senderAllowed` stačí, aby povolenému vzoru odpovídala obálka _nebo_
  hlavička `From`, a obě jdou podvrhnout. Útočník, který zná tajnou adresu rodiny, tak může podstrčit falešný výpis
  nebo upozornění na platbu (falešné pohyby; výpisy s nesedícím zůstatkem skončí ke kontrole, CSV/XLSX zůstatky
  nemají). Doporučení: ověřit, které hlavičky (`Authentication-Results`/ARC, DKIM) Email Routing předává, a pro
  import vyžadovat DKIM `pass` pro doménu odesílatele, případně shodu obálky; zprávy bez ověření dát do karantény.
  Vyžaduje rozhodnutí kvůli přeposílání z Gmailu (mění obálku). Do té doby adresu rodiny chránit jako tajemství
  a při podezření ji v aplikaci vyměnit.

## 5. Zálohy a obnova

**Zkontrolováno:** noční export D1 do R2 (`backup.ts`) vynechává `sessions` a staging katalogu; R2 bucket je
privátní, bez veřejné URL a žádná routa nečte klíč pod `backups/`. Záloha na Disk (`drive/`): jen data jedné rodiny
přes `TenantScope`, bez tokenů, hesel PDF, grantů, MCP tabulek a potvrzení autosave; šifrování ECDH P-256 + HKDF +
AES-GCM s hlavičkou jako AAD, soukromý klíč se jen jednou zobrazí (`no-store`) a neukládá; refresh token šifrovaný
samostatným `DRIVE_TOKEN_KEY` s AAD `tenant_id`; revoke jen u posledního připojení téhož Google účtu.
`decrypt-backup.mjs` ověřuje otisk klíče, autentizuje hlavičku a kontroluje počty řádků.

**Otevřené**

- **#6 (nízká)** Noční export v R2 je čitelný každému, kdo má přístup k bucketu (API token, účet Cloudflare), a obsahuje
  všechny rodiny včetně e-mailů uživatelů, auditu MCP a šifrovaných tajemství (klíče k nim jsou jen v secrets Workeru).
  Doporučení: R2 tokeny jen s nutnými právy, 2FA na účtu, případně šifrovat export veřejným klíčem provozovatele
  stejně jako zálohu na Disk. Obnova OAuth stavu z KV není součástí zálohy (klienti se připojí znovu).
- **#10 (info)** `decrypt-backup.mjs` volá `gunzipSync` bez `maxOutputLength`. Obsah je autentizovaný klíčem
  vlastníka, takže jde jen o ochranu proti vlastnímu poškozenému souboru.

## 6. Závislosti

**Zkontrolováno:** `pnpm audit --prod` i plný `pnpm audit`: _No known vulnerabilities found_. Runtime závislosti:
`hono`, `jose`, `postal-mime`, `unpdf`, `@cloudflare/workers-oauth-provider`, `@modelcontextprotocol/server`, `xlsx`.

**Otevřené**

- **#7 (nízká)** `xlsx` je v lockfile jako tarball z `cdn.sheetjs.com` (0.20.3, mimo npm registr), takže ho
  `pnpm audit` neprověřuje. Starší verze z npm (0.18.x) mají známé chyby (prototype pollution, ReDoS). Doporučení:
  sledovat bezpečnostní oznámení SheetJS ručně a při aktualizaci ověřit integritu tarballu; zvážit náhradu vlastní
  čtečkou jediného podporovaného listu. Lokální instalace musí odpovídat lockfile (`pnpm install --frozen-lockfile`).

## 7. Logy

**Zkontrolováno:** všechna volání `console.*` v `src` a `scripts`. Workers Observability je zapnuté, logy tedy
čte provozovatel; ten ale podle RFIN-60 nemá vidět data rodin.

**Opraveno – #1 (střední).** `app.onError` logoval celý objekt chyby, stejně tak selhání importu přílohy e-mailu,
rychlé úpravy katalogu, noční záloha na Disk a detekce pravidelných plateb (text zprávy šel i do JSON výsledku cronu).
Text výjimek runtime a knihoven běžně obsahuje vstup (`JSON.parse`, `new URL`, hodnoty parametrů D1), tedy i jména,
čísla účtů nebo částky. Nový `errorSummary` (`apps/web/src/log.ts`) loguje jen jméno chyby, nejvýš tři rámce
zásobníku a u chyb D1 text bez hodnot v uvozovkách; `onError` navíc loguje metodu a vzor routy (ne cestu, která
může obsahovat token odkazu na doklad). Upraveno v `app.ts`, `index.ts` (včetně zachycení selhání celého nočního
řetězce a hodinových kurzů), `maintenance.ts`, `email.ts`, `catalog/manage.ts`, `drive/drive-backup.ts`,
`recurrence/run.ts` a `auth.ts`. Zprávy `DriveError` a `LoginError` jsou vlastní texty aplikace a zůstávají.

Ostatní logy obsahují jen ID rodin/připojení, stavové kódy a počty. Chybové stránky vracejí pevný text
(„Interní chyba“, „Přístup odepřen“, 404) bez zásobníku; katalog ukazuje jen texty `ToolError`.

## 8. Hlavičky a XSS

**Zkontrolováno:** `secureHeaders` na všech odpovědích aplikace: CSP `default-src 'self'; script-src 'self'`
(žádné inline skripty), `frame-ancestors 'none'`, `base-uri 'none'`, `form-action 'self'` (rozšířené jen o cíl OAuth
přesměrování), `X-Frame-Options`, `nosniff`, `Referrer-Policy: no-referrer`, HSTS, Permissions-Policy,
`Cache-Control: no-store` pro dynamické stránky. Protokolové odpovědi MCP/OAuth mají vlastní přísné hlavičky.
Všechny odpovědi nesou `X-Robots-Tag: noindex, nofollow` (doplněno 24. 12. 2026).
SSR: `escape` u všech textů z dat (heuristický průchod interpolacemi `${x.y}` v šablonách), `html` z Hono escapuje
title, flash zprávy jsou jen z pevného katalogu, klientské skripty nepoužívají `innerHTML` s daty.

**Nalezeno:** nic k opravě.

**Otevřené – #5 (nízká).** Asi 37 rout čte tělo přes `parseBody()`/`formData()` bez limitu (limit mají jen doklady,
katalog a MCP). Přihlášený uživatel tak může jedním požadavkem vyčerpat paměť isolate. Doporučení: globální
middleware s limitem `Content-Length` (např. 1 MiB, pro nahrávání výpisů počet souborů × 10 MiB) a odmítnutí těla
bez délky.
