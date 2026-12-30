# AGENTS.md

Instrukce pro agenty (Claude, Codex) v tomto repozitáři. Specifikace aplikace je v Notionu:
„Aplikace Rodinné finance – specifikace v1“.

## Repo je veřejné – žádná osobní data

Repozitář je **public**. Do gitu nikdy nesmí:

- bankovní výpisy a exporty (CSV, XLSX, PDF, GPC/ABO, OFX…), ani jejich výřezy,
- čísla účtů, IBANy, variabilní symboly, částky nebo data konkrétních plateb,
- jména členů rodiny, protistran, nájemníků, opatrovanců, adresy,
- pravidla kategorizace s reálnými jmény (patří do DB, ne do kódu),
- secrets, tokeny, `.dev.vars`, `.env*`, ID Google tabulek a Notion stránek s daty.

Jak s tím pracovat:

- **Testovací data** jsou vždy syntetická (vymyšlená jména, čísla účtů vždy s předčíslím `000000-`, které check-sensitive propustí).
  Formát výpisů napodob, obsah ne.
- **Reálný seed** (osoby, účty, pravidla z původních skriptů) se nahrává do D1 skriptem z adresáře
  `private/` nebo přes MCP. Adresář `private/` je v `.gitignore`.
- **Secrets** jen přes `wrangler secret put` a GitHub Secrets.
  Worker secret `PDF_PASSWORD_KEY` (32 bajtů v base64) šifruje hesla k zamčeným PDF výpisům v D1
  (`pdf_passwords`, AES-GCM). Nový klíč uložená hesla zneplatní, rodina je pak musí zadat znovu.
  Samostatný secret `DRIVE_TOKEN_KEY` (32 bajtů v base64, nikdy ne kopie `PDF_PASSWORD_KEY`) šifruje refresh tokeny
  Google Disku v `drive_backups` (AES-GCM, AAD `tenant_id`); bez něj je záloha na Disk vypnutá. Nový klíč tokeny
  zneplatní, vlastníci pak Disk připojí znovu.
- **Týdenní záloha rodiny na Google Disk** (RFIN-9, `apps/web/src/drive/`, kontrakt v `docs/backup.md`): vlastník
  připojí Disk (scope `drive.file`, stejný `/auth/callback` rozlišený cookie `drive_connect`), záloha je šifrovaná
  veřejným klíčem ECDH P-256, soukromý klíč aplikace jen jednou ukáže a neukládá. Dešifruje `scripts/decrypt-backup.mjs`.
  Revoke u Googlu ruší autorizaci celého účtu, proto jen u posledního připojení téhož `google_account` (`sub`), při NULL nikdy.
  Originály dokladů jdou na Disk vedle zálohy jako šifrované `.rfdoc` inkrementálně podle `drive_document_copies`
  (RFIN-76, migrace 0045); nikdy se nemažou.
- **Kratší e-mailová adresa rodiny** (`email_inboxes.short_local_part`, bez „+“ pro banky, které delší adresu
  nepřijmou) potřebuje vlastní pravidlo Email Routingu na Worker; nastavuje se přes Cloudflare API/MCP, ne z aplikace.
  Kód adresy patří jen do D1 a do pravidla v Cloudflare, ne do repa.
- `scripts/check-sensitive.mjs` běží v pre-commit hooku (`pnpm install` ho nastaví) a v CI.
  Lokálně si do `.sensitive-terms` (ignorovaný) dej seznam reálných jmen – hook je pak hlídá taky.
- Když něco citlivého unikne do commitu, nestačí ho smazat dalším commitem: zastav se a řekni to
  Petrovi (je potřeba přepsat historii a zneplatnit případné secrets).

## Vzdálený MCP server (RFIN-23)

- `apps/web/src/mcp/`: `POST /mcp` (MCP SDK v2, bez stavu, nový server na každý požadavek) chrání
  `@cloudflare/workers-oauth-provider` (authorization code + PKCE S256, access token 10 min, připojení nejvýš 30 dní).
  `/authorize` je souhlas po přihlášení Googlem, `/oauth/token`, `/oauth/register` (DCR) a CIMD obsluhuje knihovna.
- Binding `OAUTH_KV` (KV namespace; v `wrangler.jsonc` musí být skutečné id, deploy nulové id odmítne),
  limiter `MCP_LIMITER`, proměnná `MCP_RESOURCE_URL` (kanonická `https://…/mcp`; bez ní je MCP vypnuté,
  adresa se nikdy neodvozuje z hlavičky Host) a příznak `global_fetch_strictly_public`. Žádný nový secret.
- Doménové nástroje patří do `FAMILY_TOOLS` (`mcp/server.ts`); registruje je jen `registerFamilyTool` (scope,
  domácnost volání, její úroveň a moduly, aktuální role, maskování, uzavření záznamu o volání). Zápisy přes
  `applyChanges` se `source: 'mcp'`. Vlastník a člen čtou vše, host jen vybrané moduly, zapisuje jen aktuální
  vlastník. Nástroje předplatných omezují hosta i na řádky, kterých je účastníkem (RFIN-33).
- Připojení patří uživateli (RFIN-69, migrace 0040): `mcp_connections` je bez `tenant_id`, přístup k domácnosti je
  `mcp_connection_households` (úroveň read/propose/apply, volitelné zúžení modulů, FK na členství). Úroveň omezuje
  aktuální role; `TenantScope` z `householdScope` nese limity i do `can()`. Nástroje rozhodující o sadě (`approval`)
  chtějí `apply`. Každé volání pracuje s jednou domácností (`householdId`, `pickHousehold`), `list_households` je
  nástroj připojení. Vlastník domácnosti přístup cizímu připojení jen odebírá; změny úrovní jdou do auditu domácnosti.
  Kontrakt v docs/mcp.md.
- Stav v D1 rozhoduje (KV je eventually consistent): každý požadavek i obnova tokenu ověří `mcp_connections`
  (zrušení, stáří nejvýš 30 dní od souhlasu, zakázaný uživatel), každé volání nástroje i domácnost, roli a úroveň. Výměnu kódu (`code_redeemed_at`) a
  rozhodnutí souhlasového formuláře (`mcp_consent_claims`, maže se po dni) zabírá atomický zápis, takže projdou
  nejvýš jednou; selže-li potom zápis do KV, začíná se novým souhlasem. Druhá výměna, která projde kontrolou
  knihovny (správné PKCE), připojení v D1 zruší. Pokud knihovna sama pozná už použitý kód, zruší jen grant v KV.
  Obnovu refresh tokenu řídí knihovna nad KV.
- Desetiminutovou platnost autorizačního kódu a souhlasového formuláře zajišťuje jen TTL v KV, uložené časové
  razítko se neověřuje. Vypršení klíče má podle [dokumentace KV](https://developers.cloudflare.com/kv/api/write-key-value-pairs/)
  přednost před `cacheTtl`.
- Kvóta: 1000 JSON-RPC zpráv na uživatele a hodinu (`mcp_usage`, přes všechna připojení i IP), dávka nejvýš 20,
  navíc limit na IP. Požadavky nad kvótu se neauditují.
- `mcp_tool_calls`: jeden řádek na pokus o volání ještě před validací SDK (domácnost se doplní, až ji nástroj určí);
  bez záznamu se nic nespustí. Neznámé
  jméno se ukládá jako `unknown`; argumenty, výsledky ani tokeny nikdy. `started` po dokončení požadavku znamená
  neznámý výsledek (zápis mohl proběhnout). Záznamy se nemažou.
- Maskování je podle vzorů (IBAN, účet/kód banky, předčíslí-číslo, karta) ve všech textech včetně identifikátorů
  a podle názvu pole. Holé číslo účtu ve volném textu od VS nebo částky odlišit nejde a projde.

## Účty a IBAN

- Český IBAN je jen jiný zápis čísla účtu (`apps/web/src/account-identity.ts`): formulář účtu z něj doplní číslo a kód
  banky, nesedící IBAN odmítne a duplicitu hledá i přes IBAN, vždy jen ve stejné měně (měnové účty Revolutu sdílejí IBAN,
  měnový podúčet české banky číslo; migrace 0051 dělá číslo účtu jedinečné v rámci měny). Výpis bankovního účtu
  (čtyřmístný kód banky) patří jen účtu v měně výpisu, jinak čeká ke kontrole na účet v té měně.
  Párování vlastních převodů a Ke kontrole hledají vlastní účet přes `ownAccountIndex`, ne přes holé `normAccount`.
- Sloučení účtů (`/t/:tenantId/ucty/:id/sloucit`, jen vlastník) smaže jen účet bez navázaných dat
  (`ACCOUNT_REFERENCES` + guard ve stejné D1 dávce) a přenese chybějící číslo/IBAN k cíli; sada `ui` s undo.
  Nová tabulka s vazbou na účet musí přibýt do `ACCOUNT_REFERENCES`.
- Smazání účtu (modal na detailu účtu, `POST /t/:tenantId/ucty/:id/smazat`, jen vlastník, potvrzení názvem účtu, `account-delete.ts`) je samostatný
  krok: smaže účet s výpisy (i R2), pohyby, jejich tagy a rozpady, snímky hodnoty a očekávanými výpisy v jedné D1 dávce
  se sadou `ui` a auditem `delete` se snímkem každého řádku (bez undo). Vazby z jiných modulů (`ACCOUNT_DELETE_BLOCKERS`:
  předplatná, úvěry, smlouvy, doklady, investice, obálky, pravidla…) smazání zastaví i guardem ve stejné dávce. Nová
  tabulka s vazbou na účet nebo pohyb musí přibýt do blokací, nebo do mazaných tabulek a `SNAPSHOT_COLUMNS`.
  Jednotlivý výpis jde smazat jen nezpracovaný (`/vypisy/:id/smazat`, `statements/delete.ts`).

## Konvence

- TypeScript strict, pnpm workspace (`apps/*`, `packages/*`), Node 22.
- Větev na úkol: `RFIN-<n>-<slug>`, PR do `main`, squash merge. Žádný přímý push do `main`.
- Komentáře v kódu jen tam, kde nejsou zřejmé z kódu. Texty UI česky.
- Tenant (`tenant_id`) se vynucuje v datové vrstvě – žádný dotaz na data bez něj. Data rodiny čti a zapisuj jen přes `TenantScope.prepare` (`apps/web/src/tenancy.ts`), kde `?1` je vždy `tenant_id`.
- Každá změna dat jde přes auditní log / change set (viz specifikace).
- Chyba formulářové akce se nikdy neukazuje jako holý text: `errorToasts` (`apps/web/src/error-toast.ts`) vrátí odeslání
  pod `/t/…` a `/sprava` s textovou chybou (mimo 401/403/404/405/429) nebo chybou aplikace na stránku z Refereru
  (jen stejný původ, `referrerPolicy: same-origin`) s chybovou hláškou vpravo nahoře; textová chyba stránky rodiny se
  vykreslí v layoutu. JSON požadavky beze změny. Nová chyba proto stačí jako `c.text(zpráva, 4xx)` srozumitelně česky.
- D1 je pro celou aplikaci jedna fronta: dotaz, který běží sekundy (UI, MCP i cron), zdrží všechny ostatní a D1 pak
  odmítá i jednoduché požadavky („DB is overloaded“, aplikace odpoví 503 se Zkusit znovu). `json_each(?)` spojuj
  s tabulkou přes `CROSS JOIN` (jinak plánovač projde celou tabulku), korelovaný poddotaz počítej až po stránkování
  a drahý pohled `investment_bank_legs` jen za levnou `BANK_POSSIBLE_SQL`. Pomalé dotazy ukáže D1 Insights.
- Čtení stránek jde přes D1 Sessions API z repliky (`apps/web/src/read-replica.ts`, na databázi zapnutá read replication):
  GET/HEAD mimo MCP/OAuth začínají `first-unconstrained`, po vlastním zápisu záložkou z cookie `d1b`; ostatní metody
  a MCP/OAuth začínají `first-primary`. Kontrola, která musí vidět aktuální stav, nepatří do GET. Crony a příjem
  e-mailu čtou primár přímo. Bez zapnuté replikace jde všechno na primár, kód je tedy bezpečný i před zapnutím.

## Project profile

- Tasks: Notion database "Implementační tasky – Rodinné finance" (stránka „Aplikace Rodinné finance – specifikace v1“), ID prefix `RFIN-`; stavy Připraveno → Rozpracováno → Ověřeno, blokace „Blokováno v realizaci“ + pole „Důvod blokace“, pole „Implementuje“ a „GitHub“
- Stack: TypeScript, Cloudflare Workers (Hono, server-side HTML bez frontendového buildu), testy Vitest + `@cloudflare/vitest-plugin` (Miniflare); jeden Worker `apps/web`
- Database: Cloudflare D1 (SQLite); migrace `wrangler d1 migrations` v CI před nasazením
- Hosting / deploy: Cloudflare (účet Petr@petrvich.eu's Account); produkce se nasazuje z `main` workflow `Deploy (produkce)` (D1 migrace, `wrangler deploy`, smoke) – potřebuje GitHub secrets `CLOUDFLARE_API_TOKEN` a `CLOUDFLARE_ACCOUNT_ID`; URL https://rodinne-finance.petrvich.work (vlastní doména, `MCP_RESOURCE_URL` a `APP_URL` míří na ni; adresa workers.dev zůstává zapnutá, MCP klient se ale připojuje jen přes vlastní doménu); stage zatím není
- Delivery: direct — `main` = produkce, každý merge se nasadí
- Merge: agent — agent merguje sám přes merge bránu (cross-review SAFE od druhého modelu, zelené CI, `--match-head-commit`); dokud není projekt ve fázi ostrého testování, smí agent mergovat i bez review druhým modelem, když ten není k dispozici (Petr 11. 12. 2026); pak přejít na kontrolovanější režim
- Release: každý merge do `main` = nasazení do produkce; smoke `GET /healthz`; rollback předchozí verze Workeru (`wrangler rollback`) + D1 Time Travel nebo noční export D1 v R2 (`backups/YYYY-MM-DD/`, 35 dní)
- Crony Workeru: `30 1 * * *` záloha D1 do R2, týdenní šifrovaná záloha rodin s připojeným Google Diskem (po R2, každá rodina nejvýš jednou za 7 dní), noční údržba (vlastní převody, detekce pravidelných plateb, párování dokladů čekajících na platbu), měsíční souhrn e-mailem (jen když je zapnutý, docs/monthly-summary.md) a kurzy; `20 * * * *` čtení dokladů přes AI (nejvýš 3, jen se souhlasem rodiny), kurzy ČNB (`fx_rates`, stahuje roky z API ČNB `api.cnb.cz/cnbapi/exrates`) a přepočet cizích měn na Kč (`amount_czk`, jen systém přes sady změn)
- Consult before: default
- AI provider(s): Anthropic (Claude přes MCP, volitelně API pro PDF výpisy); čtení dokladů v aplikaci přes OpenRouter (Claude)
- Checks: `pnpm check` (citlivá data, lint, formát, typecheck, testy) / plná: `pnpm check` + E2E (od RFIN-4)
- Must change together: specifikace v Notionu při změně chování; `AGENTS.md` při změně nasazení nebo pravidel pro data

## Schvalované MCP zápisy (RFIN-25)

- `propose_changes` ukládá jen neměnný konkrétní review s před/po a snapshoty; obchodní audit,
  opravy a učení nastanou až po výslovném potvrzení konkrétní sady přes MCP nebo vlastnické SSR
  (seznam `/t/:tenantId/ke-schvaleni`, náhled `/t/:tenantId/zmeny/:id`). OAuth souhlas ani modelový boolean nejsou schválení změny.
- Whitelist politiky `mcp_classification_v1` je jen klasifikace pohybu a ruční pravidla, source/autor/provenance a interní
  learned/evidence se nepřijímají. Patche zachovají neuvedené podmínky na serveru. Nové/změněné
  regex pattern nejsou přes MCP povolené; stávající lze ponechat nebo odstranit.
- Apply i undo mají unconditional statusový a řádkový guard ve stejné D1 dávce s auditem/učením.
  Selhání constraintu vrací celou dávku; review/status chyby se nesmějí zaměnit za learning race
  a plošně retryovat. Starší review-less návrh je třeba vytvořit znovu. Applied historie zůstává.
- Náhled sady v chatu (RFIN-98, `mcp/change-set-view.ts`, MCP Apps) je statický zdroj bez dat; texty vkládá jen přes
  `textContent` a rozhoduje jen přes `apply_changes`/`reject_changes`. Novou entitu nebo politiku do něj přidej, až
  když ji umí věrně zobrazit; jinak zůstává bez tlačítek. Chování testuje `scripts/change-set-view.test.mjs`.
- MCP náhledy procházejí sdíleným maskováním. JSON pravidel musí být rozbalen i uvnitř context,
  aby account-valued klíče zůstaly maskované; display-only výstup není náhrada originálu.
  UI vlastník vidí původní hodnoty s escapováním a přesné částky včetně měny. Detaily jsou
  stránkované i pro 500 operací. Nepodporované importy se nenabízejí k obecnému undo.

## Správce aplikace (RFIN-60)

- Globální role `users.is_app_admin` se nastavuje jen přímo v D1 (konzole, Cloudflare MCP), nikdy z aplikace ani
  migrací; reálné e-maily správců nepatří do repa. Ověřuje se na serveru u každého požadavku `/sprava/*`
  (nesprávce i zakázaný uživatel nedostane nic, nesprávce 404).
- Správce smí jen zakládat domácnosti, přejmenovat je, nastavit vlastníka a archivovat/obnovit (`/sprava/domacnosti`);
  každá změna je v `audit_log` dotčené rodiny. Data rodiny (pohyby, účty, osoby, doklady…) tím nečte: do rodiny
  vidí jen jako její člen. Členy a přístupy uvnitř domácnosti spravuje vlastník. Domácnost se nikdy nemaže.
- Archivovaná domácnost (`tenants.archived_at`) se nikomu nenabízí ani neotevře (404), MCP připojení se odmítnou,
  záloha na Disk, údržba a kurzy ji přeskočí a e-maily na její adresu se odmítnou. Nový kód, který vybírá rodiny
  mimo `listMemberships` (crony, příjem pošty, MCP), musí archivované vynechat také. Detail v docs/ui.md.

## Doklady

- PDF/PNG/JPEG originály (RFIN-75, fotky z telefonu, migrace 0044) jsou tenantově oddělené neměnné objekty v existujícím privátním FILES, se skutečným SHA-256. Žádný nový secret ani PDF key reuse. Upload není publikace; documents metadata/vazby/očekávání vznikají jen schváleným auditem přes pevnou documents policy. Bankovní údaje se tím nemění.
- MCP zůstává 1 MiB; bounded upload 10 MiB/40 částí po 256 KiB používá staging objekty, nikoli R2 multipart. UI limituje stream před parse. Podporované formáty a lifecycle/selhání jsou v docs/documents.md.
- Download je pouze attachment/nosniff/sandbox/no-store; krátký náhodný hashovaný odkaz vyžaduje přihlášení stejného uživatele i aktuální modul/vazbu/connection. Unlink zruší vydané granty i pro pozdější undo; originál se nemaže. Žádné veřejné R2 URL/klíče ani obecný URL fetch.
- Documents-only host nevidí bankovní ledger/context ani unapproved staging. Očekávané/chybějící doklady potřebují také transactions read. Nepřidávat bankovní detaily do obecného guest DTO.
- Položky dokladu (RFIN-77, migrace 0046, `document_items`): částka s DPH, neznámé DPH NULL, druh, původ isdoc/ui/mcp, bez kategorie (ta až rozpadem RFIN-78). Zápis jen schválenou sadou `set_document_items` (celý seznam), z ISDOC jen převzetím neměnných `document_intakes.items` při vazbě, když doklad položky nemá. Detail v docs/documents.md.
- Záruky (RFIN-79, migrace 0047, `document_warranties`): jen schválenou sadou `set_document_warranty`/`remove_document_warranty`; zákonná doba bez konce = návrh 24 měsíců od převzetí (§ 2165 OZ), ostatní druhy konec nikdy neodhadují. Čte se jen u dokladu s aktivní vazbou; Ke kontrole ukazuje záruky končící do 30 dnů. Detail v docs/documents.md.
- Podklad k DPH (RFIN-80, migrace 0048, `document_tax`, `document_tax_lines`, `documents/vat.ts`): daňové údaje dokladu jen schválenou sadou `set_document_tax`/`remove_document_tax`, částky v Kč tak, jak jsou na dokladu, podíl podnikání výslovně, nic se neodhaduje ani nepřepočítává. Čte jen vlastník; CSV + ZIP originálů pro účetního, MCP bez DIČ. Oddíl KH je orientační. Detail v docs/documents.md.
- Čtení přes AI (RFIN-82, migrace 0050, `documents/ai.ts`): secret `DOCUMENT_AI_KEY` (API klíč OpenRouteru, model Claude `anthropic/claude-opus-5.5`), volitelně `DOCUMENT_AI_MODEL` a `DOCUMENT_AI_BASE_URL` (výchozí OpenRouter, jen https); bez klíče vypnuto. Originál se posílá jen se souhlasem vlastníka (`tenants.document_ai`, audit). `document_ai_reads` je odvozená fronta bez auditu; výsledek jen předvyplní formuláře a návrhy ke schválení, nikdy nic neváže ani nezapíše. Detail v docs/documents.md.
- Párování (RFIN-36, migrace 0033, `documents/matching.ts`): doklad z e-mailu rodiny (ISDOC nebo předmět doklad/faktura/účtenka) je `document_uploads.origin='email'` + `document_intakes`; tenant určuje jen schránka. Údaje jen s doloženým původem (ISDOC, textový SPD, ruční/MCP), VS přesně bez úvodních nul. Automaticky váže jen e-mail a jen jedinou shodu měny/částky/data (sada `applyChanges` source import s CAS a guardem „pohyb bez aktivního dokladu“); vše ostatní ke kontrole s důvodem, ruční/MCP údaje vždy přes schválení. Po auditovaném rozhodnutí nebo undo už automatika neváže. Disk z RFIN-9 zůstává `drive.file`; detail a follow-up v docs/documents.md.

## Automatické ukládání pohybů

- Osoba bankovního pohybu je vždy aktuální vlastník účtu (`PERSON_SQL`, RFIN-51), jen ke čtení. `transactions.person_id` je historický sloupec: zapsat ho smí jen undo dřívější sady; UI, autosave, pravidla, učení i MCP návrhy osobu odmítnou. Hotovost (`cash_entries.person_id`) se tím neomezuje.
- Vlastnické UI ukládá kategorii bez reloadu přes samostatný JSON endpoint s explicitním same-origin guardem, povinným klientským classification snapshotem a očekávaným user ID. Aktuální owner/disabled, CAS referencí, audit/učení a receipt jsou v jedné D1 dávce; stávající trusted callery zůstávají.
- `transaction_save_receipts` obsahuje pouze potvrzení úprav, nejvýš 2000 na user/tenant, cleanup starších než 24 hodin při dalším zápisu. UUIDv7 má serverem kontrolovaný nejvýše hodinový čas v identitě, takže promazání neumožní starý replay po undo. Výsledek bez doručené odpovědi zůstává nejasný do ověření původního klíče. Detail kontraktu a migrace: docs/transaction-autosave.md.

## Tagy (RFIN-53)

- Tag je volitelné doplňkové označení bankovního pohybu vedle jedné kategorie (migrace 0037, `apps/web/src/tags/`);
  nikdy nemění kategorii, typ, provenance, částky ani učení a nikdy není povinný. Žádné názvy tagů v kódu.
- `tags` (jedinečnost `name_key` = NFC + `toLowerCase` normalizovaného názvu v rodině) se nemažou: archivovaný se
  nenabízí k novému přiřazení, vazby zůstávají. `transaction_tags` má UNIQUE a složené FK na tag i pohyb téže rodiny.
  Zápisy jen aktuální vlastník sadami s auditem a undo; autosave vazeb má stejný kontrakt jako autosave kategorie
  (CAS celé množiny tagů pohybu v dávce). Filtr Pohybů je AND přes `EXISTS` (hotovost tagy nemá a s filtrem se
  vylučuje); nový filtr nesmí řádky násobit JOINem. MCP tagy jen čte (`tags`, `tagIds`, `list_tags`), zápis přes
  MCP je odložený. Kontrakt v docs/tags.md.

## Rozpad plateb (RFIN-62)

- Bankovní pohyb jde rozdělit na 2–20 částí s vlastní kategorií (migrace 0039, `apps/web/src/splits/`): jen v rámci
  stejného druhu (typ pohybu se nemění), znaménko a směr (RFIN-52) jako pohyb, součet přesně částka pohybu. Poměr
  zadává vlastník ručně nebo šablonou (pevné částky, pak procenta ze zbytku dolů, jeden zbytek), nikdy odhad.
  Žádné názvy kategorií ani šablon v kódu. Kontrakt v docs/splits.md.
- Zápisy jen aktuální vlastník sadami `applyChanges` s auditem a undo (UI editor a šablony, MCP `split_transaction`
  v `mcp_classification_v1`). Součet, druh a směr hlídá postcondition `splitGuards` v `plan()` ve stejné dávce,
  znaménko trigger. Kategorii ani typ rozděleného pohybu nesmí změnit žádný zapisovatel (ani autosave či MCP).
- Platný rozpad čte `LEDGER_SQL` po částech (Kč dělené beze ztráty `partCzkSql`), počty jsou `count(DISTINCT id)`;
  filtry kategorie jdou přes `categoryMatchSql`/`splitJoinSql` (`splits/sql.ts`), aby pohyb byl ve výpisu jednou
  a součty braly jen odpovídající části. Nový souhrn po kategoriích musí jít přes `LEDGER_SQL` nebo tyto helpery.
  Změna částky pohybu rozpad nepřepočítá: je neplatný, počítá se celý a čeká Ke kontrole. Párování úhrad zůstává
  na celý pohyb.
- Rozpad z položek dokladu (RFIN-78, `splits/document.ts`): kategorie položek volí vlastník, spropitné/doprava/
  poplatky/zálohy na obaly do vlastních kategorií, sleva poměrně podle zboží (celé jednotky, největší zbytky);
  součet položek musí přesně sedět na pohyb. Výstup jsou běžné části se stejnou validací a schválením.
- Automatický návrh podle šablony (RFIN-81, migrace 0049, `splits/auto.ts`): pravidlo šablony (protiúčet, VS) jen
  v D1; noční údržba vytvoří pro každou sedící nerozdělenou platbu posledních 60 dní jeden návrh ke schválení, nikdy
  ho sama neuloží, nejednoznačnou shodu vynechá a pohyb z `split_rule_proposals` už znovu nenavrhne.

## Pravidelné platby (RFIN-21)

- `transactions.recurrence_source` je původ pravidelnosti: `detected` smí měnit jen noční detekce (sady `system`
  „Detekce pravidelných plateb“), `explicit` a starší vyplněnou hodnotu nikdy. `plan()` označí každý jiný zápis
  `recurrence` jako `explicit`; nový zapisovatel pravidelnosti to nesmí obcházet. Vrácená sada detekce je trvalé
  odmítnutí pro dotčené pohyby.
- Výjimky z pravidla jednorázových plateb jsou jen data (`categories.recurrence_exempt`, nastavuje vlastník), žádné
  názvy kategorií v kódu. `recurring_series` je odvozený read model bez auditu; nic z něj nejsou očekávané platby
  ani skutečné příjmy/výdaje. Kontrakt a rozhraní pro RFIN-32 v docs/recurrence.md.
- Stránka Pravidelné platby jsou měsíční náklady: jen odchozí platby na cizí účty ve vybraném měsíci, čtvrtletní
  a roční celou částkou v měsíci splatnosti (nic se nerozpočítává), předplatná jedním souhrnem, smlouvy a úvěry
  z evidence. Karta, vlastní účty a řady pokryté evidencí se vynechají (žádné dvojí započtení). Skupiny podle typu
  a `categories.optional_cost` (migrace 0043, jen vlastník auditovanou sadou, katalog ho nemění).

## Hotovost (RFIN-22, RFIN-65)

- Hotovost nemá vlastní stránku ani menu: vlastník ji přidává jako hotovostní pohyb v Pohybech (`apps/web/src/cash/`,
  prostý formulář, model `cash_entries`). Výběr z bankomatu a vklad na účet jsou běžné bankovní pohyby, nic se
  nepáruje ani nevyúčtovává. Každý zápis (vytvoření, oprava, smazání) je sada `applyChanges` s auditem a undo;
  opakované odeslání blokuje `cash_entry_requests` ve stejné dávce. Kontrakt v docs/cash.md.
- Seznam Pohybů spojuje `transactions` a `cash_entries` přes `UNION ALL` se sdílenými parametry filtru; nový filtr
  Pohybů musí určit, jak se chová u hotovosti (nebo ji výslovně vyloučit), jinak se rozejdou počet, součty a stránky.
- Starší vazbu útraty na výběr z bankomatu (`withdrawal_transaction_id`) dál hlídá trigger na `cash_entries`
  (migrace 0028) pro každého zapisovatele včetně undo; sloupce se nemažou.
- Přehledy čtou pohyby přes `LEDGER_SQL` (`reports.ts`): propojené útraty se odečtou od výběru, předání (kapesné) je
  převod. Nový souhrn příjmů a výdajů, který má zahrnout hotovost, musí použít stejné pravidlo, jinak výdaj započte dvakrát.

## Předplatná (RFIN-32)

- Politika `mcp_subscriptions_v1` (`subscriptions`, `subscription_prices`, `subscription_participants`,
  `subscription_payments`; migrace 0026): každý zápis včetně UI formulářů je neměnný návrh, který aktuální vlastník
  výslovně potvrdí v náhledu sady nebo přes `apply_changes`; audit a undo ve stejné dávce. Ceny se nepřepisují (nový
  řádek s datem platnosti), očekávané platby se jen počítají a nejsou zaplacené pohyby. Kontrakt v docs/subscriptions.md.
- Úhrada je jen skutečný pohyb; `UNIQUE (transaction_tenant_id, transaction_id)` a trigger proti pohybu brání
  dvojímu započtení i vymyšlené platbě. Nejednoznačné shody a jiné měny se nikdy nepřiřazují hromadně; neznámý kurz
  není změna ceny.
- Platba z účtu/karty jiné spravované rodiny: jen vlastnické UI a jen vlastník obou rodin; zdrojová rodina se čte
  a hlídá výhradně přes její `TenantScope` (`forMembership`, `externalGuards` ve stejné D1 dávce, owner guard pro
  každou operaci na takovém předplatném, jeho ceně, účastníkovi či úhradě). MCP takovou vazbu nenavrhne, sadu nevypíše, nepřečte ani o ní
  nerozhodne a nedostane ID pohybu či účtu jiné rodiny.

## Vyúčtování předplatných a přístup hostů (RFIN-33)

- Podíl účastníka je splatný se splatností každého období (roční jednou ročně) z ceny platné k ní; poměrný se
  zaokrouhlí dolů, zbytek nese plátce, plátce sám nedluží. Zůstatky po měnách, kurz se nikdy neodhaduje.
- Platba účastníka (`subscription_participant_payments`, migrace 0027) je jen skutečný příchozí pohyb vlastní rodiny
  v dlužené měně; `UNIQUE (tenant_id, transaction_id)`, trigger, typový guard a snapshoty ve stejné dávce brání dvojímu
  započtení i vymyšlené platbě. Hromadně jen jednoznačné shody s otiskem účastníků a příchozích pohybů v okně.
- Host vidí předplatná jen s modulem a jen ta, kde je účastníkem (`persons.user_id` → `subscription_participants.person_id`,
  `subscriptionAccess`/`visibleSubscriptions` v `settlement-read.ts`), a jen své účastníky a zůstatky; nikdy účty,
  protistrany, VS, ID pohybů, kandidáty ani ostatní účastníky, a to ani s modulem pohybů. Host nezapisuje. Nové
  čtení předplatných pro hosta musí jít přes tyto funkce; `requireSubscriptionReader` zůstává jen pro plné čtenáře.

## Rozpočet a pronajímaná nemovitost (RFIN-27)

- Očekávané pravidelné platby se počítají jen z evidence předplatných (splatnost po splatnosti s cenou platnou k ní);
  rozpočet nevede vlastní částky ani sazby a nic nepřepočítává na měsíce. Skutečné částky čte z `LEDGER_SQL`,
  frekvenci ze spárované úhrady, jinak z `transactions.recurrence`; odhad detekce vždy označí. Neznámá frekvence,
  cena či kurz je neznámá, ne nula; měny se nesčítají.
- Nemovitost a mapování (`rental_properties`, `rental_property_mappings`, migrace 0029) jsou jen data v D1, žádné
  názvy, kategorie ani podíly v kódu. Podíl je výslovný zlomek s dokladem, bez něj „nenastaveno“; nikdy odhad
  z popisu pohybu. Převody mezi vlastními účty nejsou nájemní příjem ani náklad. Kontrakt v docs/budget.md.
- Splátky úvěrů (RFIN-64) jsou samostatná sekce Rozpočtu pro tento a příští měsíc jen s modulem `networth` (host bez
  něj nevidí nic); jen otevřené úvěry, ne pohledávky. Očekávaná splátka je evidovaná, jinak označený odhad z poslední
  pravidelné splátky, jinak neznámá (nikdy nula); měny zvlášť, Kč jen kurzem ČNB k dnešku. Součty rozpočtu nemění.

## Ke kontrole (RFIN-28)

- Seznam `/ke-kontrole` jen čte; nic nepotvrzuje, nepáruje ani neodmítá. Nová skupina musí odkazovat na stávající
  detail či akci a použít stejnou podmínku pro počet i seznam. Stav oznámení bere z `RECONCILIATION_SQL`, příjem
  e-mailem podle aktuálního výpisu se stejným otiskem (RFIN-48); tělo e-mailu ani klíč R2 se nezobrazují.
- Chybějící výpis se tvrdí jen pro účet s výslovným `statement_expectations` (kalendářní četnost, začátek sledování,
  lhůta); žádná výchozí četnost, backfill ani reálná nastavení v kódu či migracích. Pokrytí je sjednocení intervalů
  nahraných výpisů, nikdy součet dnů. CSV bez zůstatků je neověřitelné, ne nesedící. Kontrakt v docs/review-list.md.

## Měsíční souhrn e-mailem (RFIN-29)

- Odesílání je výchozí vypnuté: potřebuje binding `send_email` `SUMMARY_EMAIL`, `MONTHLY_SUMMARY_FROM`,
  `MONTHLY_SUMMARY_SENDING = "on"` a `APP_URL`, které nastaví provozovatel (kroky v docs/monthly-summary.md), a vlastník
  souhrn v rodině zapne. Žádný secret. Reálné adresy příjemců ani odesílací doménu s daty do repa nedávat.
- Generátor (`apps/web/src/summary/data.ts`) jen čte a znovu používá read modely Přehledů, Rozpočtu, pravidelných
  plateb a Ke kontrole pro konkrétního čtenáře; nedodaný modul je „nedostupné“, nikdy nula. Volné texty jdou přes
  `maskText`, žádné VS, bankovní zprávy ani klíče R2; odkazy jen `/t/…` do aplikace.
- Cron posílá jen poslední ukončený měsíc (nikdy backfill). `monthly_summary_sends` je audit bez těla s claimem
  `UNIQUE (tenant_id, month, user_id, generation)`; `uncertain` se nikdy automaticky neposílá znovu, ruční odeslání
  jen vlastník s vysvětlením. Nastavení a příjemci jen sadami `applyChanges`, odhlášení dělá uživatel sám s auditem.

## Obálky (RFIN-34)

- Obálka (`envelopes`, `envelope_allocations`, migrace 0032) je jen virtuální vyčlenění zůstatku skutečného účtu
  rodiny: nevzniká převod ani pohyb a nic z ní nevstupuje do příjmů, výdajů ani čistého jmění. Zápisy jen vlastník
  sadami `applyChanges` (source ui, undo); přidělení hlídá ve stejné D1 dávce i součet přidělení na účtu
  (`allocationSumGuard`). Měnu přidělení = obálky = účtu a archivaci bez přidělení hlídají triggery pro každého
  zapisovatele; měny se nepřepočítávají.
- Krytí se porovnává jen s konečným zůstatkem posledního výpisu (ověřený = importovaný s oběma zůstatky a nulovou
  odchylkou); chybějící, neověřený či starý (>45 dní) zůstatek se přizná, cíle se nikdy samy nesnižují. Rezerva
  z výdajů (`LEDGER_SQL`, 12 ukončených měsíců) se vyčíslí jen z úplných dat a cílem je až po potvrzení vlastníkem.
  Kontrakt v docs/envelopes.md.

## Čisté jmění, úvěry a pohledávky (RFIN-37)

- Modul `networth`, migrace 0034 (`networth_assets`, `networth_asset_values`, `loans`, `loan_balances`, `loan_rates`,
  `loan_payments`). Zápisy jen aktuální vlastník přes politiku `mcp_networth_v1` (i UI formuláře jsou neměnný návrh
  potvrzený v náhledu sady), audit a undo ve stejné dávce. Úvěry a majetek se nemažou.
- Čisté jmění k datu bere jen doložené údaje k tomu dni: zůstatek posledního výpisu, vybraný produktový snímek RFIN-30,
  potvrzené ocenění a doloženou jistinu. Chybějící je neznámé (nikdy nula ani dnešní hodnota), výsledek je pak známý
  mezisoučet. Úvěrové a investiční účty, produkty evidované jako pohledávka a účetní ocenění účtu s produkty se
  nezapočítají dvakrát; obálky vůbec. Měny se sčítají zvlášť, souhrn v Kč a v primární měně domácnosti jen kurzem
  ČNB k datu (RFIN-71).
- Celá splátka není snížení jistiny; rozpis jen doložený a celý. Dopočtený kalendář je neověřený, nic nezapisuje
  a nepřepisuje doloženou jistinu. Jeden pohyb je splátkou nejvýš jednou a nesmí být zároveň úhradou předplatného,
  platbou účastníka ani investičním tokem (UNIQUE + triggery v obou směrech; nový zapisovatel je nesmí obcházet).
- Host s modulem vidí banku a investice jen jako souhrn po měnách bez detailu, pokud nemá i jejich modul. Žádné reálné
  protistrany, nemovitosti ani částky do repa. Kontrakt v docs/net-worth.md.

## Smlouvy a pojistky (RFIN-38)

- Modul `contracts`, migrace 0035 (`contracts`, `contract_amounts`, `contract_deadlines`, `contract_payments`). Zápisy jen
  aktuální vlastník přes politiku `mcp_contracts_v1` (i UI formuláře), audit a undo ve stejné dávce; smlouvy se nemažou.
  Neznámá částka, frekvence, trvání či lhůta je NULL a „neúplné“, nikdy nula. Kontrakt v docs/contracts.md.
- Termíny: kalendářní měsíce posunem (chybějící den = konec měsíce, bez převodu na 30 dní), řady vždy od kotvy;
  potvrzený termín má přednost před dopočteným výročím a odhadem výpovědi. Jen podklad, ne právní závěr; nic se
  neodesílá třetím stranám.
- Úhrada smlouvy je jen skutečný odchozí pohyb; jeden pohyb nejvýš jednou napříč smlouvami, splátkami, předplatnými
  a investičními toky (UNIQUE + triggery v obou směrech, nový zapisovatel je nesmí obcházet). Hromadně jen jednoznačné
  shody, nejvýš 20 v sadě, s otiskem pohybů v okně.
- `contractIdentifier`/`contract_identifier` (číslo smlouvy) MCP maskování nebere jako účet (jen IBAN); platební klíče
  (protiúčet) se maskují. Klíče plateb a úhrady jen s `transactions:read`, doklad jen s `documents:read` a bez odkazu
  ke stažení mimo modul Doklady. Žádná reálná čísla smluv ani poskytovatelé do repa.

## Opatrovnictví (RFIN-39)

- Podklad k ročnímu vyúčtování (migrace 0036, `apps/web/src/guardianship/`, politika `mcp_guardianship_v1`): čte
  i zapisuje jen aktuální vlastník domácnosti opatrovance (UI i MCP), zápisy jen schválenými sadami s auditem a undo.
  Výstup je vždy „podklad – návrh k přepsání“; nic se nikam neodesílá. Kontrakt v docs/guardianship.md.
- Výstupní řádky, mapování kategorií, náklady opatrovníka a slovní části jsou jen data v D1 potvrzená vlastníkem;
  žádná jména opatrovanců, soudů, spisové značky ani částky do repa. Cestovné je doložená schválená částka, ne sazba.
- Dorovnání je jen skutečný pohyb domácnosti (ne vlastní převod), nejvýš jednou a ne zároveň úhradou smlouvy,
  splátkou, předplatným, platbou účastníka ani investičním tokem (UNIQUE + triggery v obou směrech); měny a meze
  rozpisu na náklady hlídají triggery. Náklad patří do roku vzniku. Chybějící výpis, zůstatek či kurz je neúplné, ne nula.

## Investiční evidence

- `mcp_investments_v1` rozšiřuje schvalovací registry o produkty, produktové `valuations`, doložené toky/rozpisy, přesná mapování a potvrzené plány. Původní `mcp_classification_v1` a jeho trusted callery zůstávají podporované. Všechny externí zápisy mají immutable review, aktuální owner CAS a audit/undo ve stejné dávce. Podrobný kontrakt a rollout je v `docs/investments.md`.
- Bank-native budget a produktové měny/role se nezaměňují. Rozdílné měny vyžadují výslovné částky i FX důkaz; unresolved s null částkou produktu je trvalá neúplná evidence, nikoli vklad. Dva známé bankovní legy zabírá jeden event. Stav samotného legacy internal_transfer neurčuje hranici portfolia.
- Investiční host nevidí bankovní názvy/detail, protistrany, VS ani mapovací pravidla; bankovní kontext vyžaduje transactions:read. Source odkazy jsou text bez automatického fetch. Nativní canonical decimal a staré localized holdings jsou odlišné kontrakty a oba podléhají globálnímu maskování.
- Hromadné párování (`propose_investment_matches`, RFIN-68, `investments/bulk.ts`) jen generuje běžné sady `proposeInvestment` z jednoznačných shod `set_mapping`; nikdy je samo neschvaluje, nehádá FX ani pojistný rozpis. Čistý přírůstek (`investment_performance`) je hodnota posledního snímku minus zaznamenané ověřené platby; bez toků je neznámý, nikdy rovný hodnotě, a není to výnos (XIRR/TWR v RFIN-31).
- Náklady produktů (RFIN-41, migrace 0038, `investments/costs.ts`): sazby (`investment_fee_rates`) a nákladové položky/souhrny (`investment_costs`) jen schválenými sadami `mcp_investments_v1`. Neznámá sazba či náklad je `unknown`/NULL, nikdy nula. Změna sazby je nový řádek s `validFrom`, přepis hodnoty jen výslovnou opravou; přednost výpis > smlouva > KID > sazebník. Souhrn za období (i `valuations.costs` s obdobím výpisu) je autoritativní a položky v něm jsou jen rozpis; překryv bez vnoření je rozpor mimo součty. Skutečný náklad nahradí odhad ve výpočtu, odhad zůstává. Náklad stržený v portfoliu nebo v NAV se od hodnoty znovu neodečítá. Nový souhrn nákladů musí jít přes `summarizeCosts`.
- Výnos za období (RFIN-31, `investments/returns.ts`, `investment_returns`) je čistý read model: jen ověřené úplné toky mezi skutečnými daty ocenění, jinak `incomplete` s důvodem (nikdy 0 %); XIRR je `ok` jen s dokázanou jednoznačností kořene (Descartes nebo Norström v obou směrech času), jinak stav, TWR jen s oceněním ke dni každého toku jistiny. Před poplatky jen přičtením doložených skutečných nákladů RFIN-41 (náklad navázaný na tok ne podruhé; náklad mimo portfolio s neznámou částkou = `incomplete`), odhady zvlášť; přesun uvnitř výběru se v agregátu vynechá, Kč i primární měna domácnosti (`combinedPrimary`) jen kurzem ČNB k datu. Renta je scénář, ne výnos.
- Přehled s grafy (RFIN-43, `/investice/prehled`, `investments/dashboard*.ts`) jen skládá výstup `investmentReturns` (`includeSeries`) a `summarizeCosts`; vlastní výpočet výnosu ani nákladů nepřidávat. Body grafu jen ve dnech skutečných snímků, chybějící = mezera (dluhopis drží jmenovitou hodnotu do dalšího snímku); portfolio jako sloupce vklady + přírůstek jen za produkty se známými vklady (`depositBars`, dílčí výpočet na mřížce `monthGrid`), ostatní šedě, nic se nedopočítává; produkt bez zaznamenaných toků má vklady i výnos neznámé, ne nulu. Spoření (`asset_type` savings) v přehledu nahrazuje součet zůstatků spořicích bankovních účtů z posledních výpisů (`investments/savings.ts`, jen s `transactions:read`), mimo hodnotu portfolia a výnos; bez filtrů se přičte jen do souhrnu „Investice celkem“ v primární měně (kurz ČNB ke dni výpisu, chybějící = známý mezisoučet).
- Kusy, ceny a tituly (RFIN-96, migrace 0052, `investments/positions.ts`): `valuations.positions` je rozpis hodnoty produktového snímku, nikdy se k ní nepřičítá a hodnotu nemění; doplnění jen `set_snapshot_detail` se zdrojem. Neznámý kus, cena či kurz je neznámý (koncentrace pak také), kusy × cena je vždy označené. Texty pozic z výpisů se nepočítají.
- Příležitosti (RFIN-97, `investments/candidates.ts`, `investment_candidates`, `investment_candidate_quotes`): jen doložená fakta o titulech mimo portfolio se zdrojem a datem, žádné stahování, skóre ani doporučení. Sledované tituly nevstupují do portfolia, výnosu ani čistého jmění. Reálné tituly rodiny do repa nepatří.
- Import historie z Google Sheets (RFIN-42, `investments/history-import.ts`): normalizovaný JSON přes MCP (`preview_investment_history_import` čtení, `propose_investment_history_import` vlastník), žádné OAuth ke Googlu. Produkt jen podle ID, potvrzeného aliasu nebo mapy `aliases` schválené se sadou, nikdy podle pořadí; datum jen přesné ISO; chyby vzorců, pomlčka a prázdné nejsou nula. Stejná hodnota produkt+den+měna (i v čekajícím návrhu) je duplicita, jiná konflikt; zápis jen běžnými sadami `record_snapshot` (sheets, unverified). Kontrolní součty se vysvětlují, nedorovnávají.
- Odstranění (`remove_snapshot`, `remove_product`) jen pro produktové snímky mimo výpisy a produkt bez toků a vazeb, snímky v téže sadě před produktem; jinak se produkt uzavírá. Detail v docs/investments.md.
- Produktové a účetní snímky jsou ve stejné tabulce, ale mají XOR scope; nesčítají se s podkladovými pozicemi. Změna hodnoty není výnos. Kvalita zaznamenaných událostí nikdy nepotvrzuje úplnost historie.

## Primární měna domácnosti (RFIN-71)

- `tenants.primary_currency` (migrace 0041, výchozí CZK, bez backfillu) mění jen aktuální vlastník na stránce
  Domácnost s auditem; nabízí se jen CZK a měny s kurzem ČNB (`primaryCurrencies()` v `currency.ts`). Přechod reálných
  produktů na jejich měnu je práce s daty (MCP), ne kód ani migrace.
- Investiční produkty a snímky zůstávají ve své měně. Souhrny, podíly a graf portfolia (RFIN-43), čisté jmění
  (RFIN-37) a `combinedPrimary` výnosu se přepočítávají do primární měny jediným `convertMinor` kurzem ČNB k datu
  snímku/výpočtu (mimo CZK křížově přes Kč, poslední kurz nejvýš 10 dní starý, zaokrouhlení jednou na konci). Bez
  kurzu je hodnota neznámá a souhrn známý mezisoučet s výčtem, nikdy nula. Přehled investic má při víc měnách
  jediný celek v primární měně (karty, graf, tabulka): toky kurzem ke dni toku (`seriesFlows` z `combinedPrimary`),
  náklady se nepřepočítávají. Bankovní ledger (`amount_czk`), rozpočet a Pohyby zůstávají v Kč. Pole `czk`/`combinedCzk` v MCP
  zůstávají, primární měna je v nových polích `primaryCurrency`/`primary*`/`combinedPrimary`.

## Katalog kategorií

- Katalogová normalizace má pevnou serverovou policy, vlastní uzavřený bulk snapshot a current-owner/epoch/row/finanční guardy v D1 batchi. Nemění bankovní fakta ani type/provenance a nespouští falešné učení; auditní source zůstává ui/mcp. Kontrakt je v docs/categories.md.
- Žádné skutečné katalogové názvy/mapování do Gitu ani deploy-time backfill. Cíle a nejednoznačné sloučení potvrzuje vlastník nad immutable server review. Archivované historické přiřazení se při jiné editaci zachová; nově se nepřiřazuje.
- Nejvýš1pending katalog/tenant,500řídicích operací,50000bank+cash refs,4KiB/context,10MiBcontextsum a16MiBcontext+IDs. Applied frozen data žijí v append-only auditu; rejected/applied staging se čistí atomicky. Backup explicitně vynechává nové category_catalog_rows+category_catalog_seals; po JSONrestore se pending vždy odmítne a vytvoří znovu, i0bulk/rename-only. JSON restore historických archivovaných přiřazení jen s dočasným řádkem `category_catalog_restore` pro tenant (operátor, po importu smazat).
- `categories.direction` (income/expense/both, RFIN-52) nastavuje jen vlastník auditovanou sadou, bez backfillu. Nové přiřazení musí sedět ke znaménku částky (UI, autosave, pravidla, učení, MCP i apply pending návrhu); undo a nesouvisející editace historickou hodnotu zachovají. Detail v docs/categories.md.
- Součty a filtry „včetně podkategorií“ (RFIN-61: Přehledy, Pohyby `podkategorie=1`, MCP `includeDescendants`/`categoryRoot`)
  jdou jen přes `CATEGORY_CLOSURE_CTE`/`subtreeSql` (`apps/web/src/category-tree.ts`, mez rekurze proti cyklu), aby výpis,
  počet i součty vybraly tytéž pohyby a každý se na úrovni započetl jednou. Jen čtení, žádná migrace. Detail v docs/reports.md.
- Pairing po katalogu používá explicitní category_roles. Starý Worker je ignoruje, proto rollback po skutečném apply vyžaduje compatible catalog inverse či ověřenou koordinovanou obnovu včetně stávajícího OAuth restore caveatu; nikoli prosté vrácení Workeru.
