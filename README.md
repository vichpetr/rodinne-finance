# Křeček – rodinné finance

Interní webová aplikace na přehled rodinných příjmů, výdajů, investic a předplatných (Cloudflare Workers + D1).

> **Repozitář je veřejný.** Nikdy sem necommituj bankovní výpisy, exporty, čísla účtů, jména, secrets ani jiná osobní data. Pravidla jsou v [AGENTS.md](AGENTS.md).

## Vývoj

```sh
pnpm install   # nastaví i pre-commit hook proti citlivým datům
pnpm check     # citlivá data, lint, formát, typecheck, testy
```

Volitelně si vytvoř `.sensitive-terms` (ignorovaný) se jmény, která hook nemá pustit do commitu.

## Záloha na Google Disk a test obnovy

Vlastník rodiny si na stránce **Záloha na Google Disk** (`/t/<rodina>/zaloha`) připojí svůj Disk. Aplikace dostane
jen přístup k souborům, které sama vytvoří, a jednou týdně do složky „Rodinné finance – zálohy“ nahraje šifrovanou
zálohu dat rodiny (`.rfbak`, posledních 8). Při prvním připojení ukáže **jednou** soukromý klíč – ulož ho do správce
hesel nebo offline, ne na stejný Disk. Kontrakt a nastavení serveru (`DRIVE_TOKEN_KEY`, Google konzole) jsou v
[docs/backup.md](docs/backup.md).

Dešifrování:

```sh
node scripts/decrypt-backup.mjs rodinne-finance-<rodina>-YYYY-MM-DDTHHMMSSZ.rfbak klic.json > zaloha.ndjson
```

**Čtvrtletní test obnovy:** stáhni z Disku nejnovější `.rfbak`, rozšifruj ho skriptem výše a zkontroluj, že skript
skončil hláškou „Počty řádků sedí s manifestem“ (počty po tabulkách z hlavičky vypíše na stderr) a že datum zálohy
není starší než týden. Porovnej pár počtů s aplikací (např. pohyby na úvodní stránce rodiny). Rozšifrovaný soubor
po testu smaž.
