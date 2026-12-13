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
- **Kratší e-mailová adresa rodiny** (`email_inboxes.short_local_part`, bez „+“ pro banky, které delší adresu
  nepřijmou) potřebuje vlastní pravidlo Email Routingu na Worker; nastavuje se přes Cloudflare API/MCP, ne z aplikace.
  Kód adresy patří jen do D1 a do pravidla v Cloudflare, ne do repa.
- `scripts/check-sensitive.mjs` běží v pre-commit hooku (`pnpm install` ho nastaví) a v CI.
  Lokálně si do `.sensitive-terms` (ignorovaný) dej seznam reálných jmen – hook je pak hlídá taky.
- Když něco citlivého unikne do commitu, nestačí ho smazat dalším commitem: zastav se a řekni to
  Petrovi (je potřeba přepsat historii a zneplatnit případné secrets).

## Konvence

- TypeScript strict, pnpm workspace (`apps/*`, `packages/*`), Node 22.
- Větev na úkol: `RFIN-<n>-<slug>`, PR do `main`, squash merge. Žádný přímý push do `main`.
- Komentáře v kódu jen tam, kde nejsou zřejmé z kódu. Texty UI česky.
- Tenant (`tenant_id`) se vynucuje v datové vrstvě – žádný dotaz na data bez něj. Data rodiny čti a zapisuj jen přes `TenantScope.prepare` (`apps/web/src/tenancy.ts`), kde `?1` je vždy `tenant_id`.
- Každá změna dat jde přes auditní log / change set (viz specifikace).

## Project profile

- Tasks: Notion database "Implementační tasky – Rodinné finance" (stránka „Aplikace Rodinné finance – specifikace v1“), ID prefix `RFIN-`; stavy Připraveno → Rozpracováno → Ověřeno, blokace „Blokováno v realizaci“ + pole „Důvod blokace“, pole „Implementuje“ a „GitHub“
- Stack: TypeScript, Cloudflare Workers (Hono, server-side HTML bez frontendového buildu), testy Vitest + `@cloudflare/vitest-plugin` (Miniflare); jeden Worker `apps/web`
- Database: Cloudflare D1 (SQLite); migrace `wrangler d1 migrations` v CI před nasazením
- Hosting / deploy: Cloudflare (účet Petr@petrvich.eu's Account); produkce se nasazuje z `main` workflow `Deploy (produkce)` (D1 migrace, `wrangler deploy`, smoke) – potřebuje GitHub secrets `CLOUDFLARE_API_TOKEN` a `CLOUDFLARE_ACCOUNT_ID`; URL https://rodinne-finance.petr-c3c.workers.dev; stage zatím není
- Delivery: direct — `main` = produkce, každý merge se nasadí
- Merge: agent — agent merguje sám přes merge bránu (cross-review SAFE od druhého modelu, zelené CI, `--match-head-commit`); dokud není projekt ve fázi ostrého testování, smí agent mergovat i bez review druhým modelem, když ten není k dispozici (Petr 11. 12. 2026); pak přejít na kontrolovanější režim
- Release: každý merge do `main` = nasazení do produkce; smoke `GET /healthz`; rollback předchozí verze Workeru (`wrangler rollback`) + D1 Time Travel nebo noční export D1 v R2 (`backups/YYYY-MM-DD/`, 35 dní)
- Crony Workeru: `30 1 * * *` záloha D1 do R2, noční údržba (vlastní převody) a kurzy; `20 * * * *` kurzy ČNB (`fx_rates`, stahuje roční soubory z cnb.cz) a přepočet cizích měn na Kč (`amount_czk`, jen systém přes sady změn)
- Consult before: default
- AI provider(s): Anthropic (Claude přes MCP, volitelně API pro PDF výpisy)
- Checks: `pnpm check` (citlivá data, lint, formát, typecheck, testy) / plná: `pnpm check` + E2E (od RFIN-4)
- Must change together: specifikace v Notionu při změně chování; `AGENTS.md` při změně nasazení nebo pravidel pro data
