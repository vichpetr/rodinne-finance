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
- `scripts/check-sensitive.mjs` běží v pre-commit hooku (`pnpm install` ho nastaví) a v CI.
  Lokálně si do `.sensitive-terms` (ignorovaný) dej seznam reálných jmen – hook je pak hlídá taky.
- Když něco citlivého unikne do commitu, nestačí ho smazat dalším commitem: zastav se a řekni to
  Petrovi (je potřeba přepsat historii a zneplatnit případné secrets).

## Konvence

- TypeScript strict, pnpm workspace (`apps/*`, `packages/*`), Node 22.
- Větev na úkol: `RFIN-<n>-<slug>`, PR do `main`, squash merge. Žádný přímý push do `main`.
- Komentáře v kódu jen tam, kde nejsou zřejmé z kódu. Texty UI česky.
- Tenant (`tenant_id`) se vynucuje v datové vrstvě – žádný dotaz na data bez něj.
- Každá změna dat jde přes auditní log / change set (viz specifikace).

## Project profile

- Tasks: Notion database "Implementační tasky – Rodinné finance" (stránka „Aplikace Rodinné finance – specifikace v1“), ID prefix `RFIN-`; stavy Připraveno → Rozpracováno → Ověřeno, blokace „Blokováno v realizaci“ + pole „Důvod blokace“, pole „Implementuje“ a „GitHub“
- Stack: TypeScript, Cloudflare Workers (Hono), frontend v Workers (upřesní RFIN-2)
- Database: Cloudflare D1 (SQLite); migrace `wrangler d1 migrations` v CI před nasazením
- Hosting / deploy: Cloudflare (účet Petr@petrvich.eu's Account), prostředí stage a prod; stage se nasazuje z `main` v GitHub Actions, prod jen z vydání (připraví RFIN-2 a RFIN-3)
- Delivery: staged — `main` = stage, produkce jen řízeným vydáním po otestování stage
- Merge: human — agent končí u ready PR, merguje Petr (dokud není k dispozici křížové review druhým modelem)
- Release: GitHub Release s tagem `vX.Y.Z` z ověřeného `main` → workflow nasazení do prod (doplní RFIN-3); approves human; smoke `GET /healthz`; rollback předchozí verze Workeru (`wrangler rollback`) + D1 Time Travel
- Consult before: default
- AI provider(s): Anthropic (Claude přes MCP, volitelně API pro PDF výpisy)
- Checks: `pnpm check` (citlivá data, lint, formát, typecheck, testy) / plná: `pnpm check` + E2E (od RFIN-4)
- Must change together: specifikace v Notionu při změně chování; `AGENTS.md` při změně nasazení nebo pravidel pro data
