# Rodinné finance

Interní webová aplikace na přehled rodinných příjmů, výdajů, investic a předplatných (Cloudflare Workers + D1).

> **Repozitář je veřejný.** Nikdy sem necommituj bankovní výpisy, exporty, čísla účtů, jména, secrets ani jiná osobní data. Pravidla jsou v [AGENTS.md](AGENTS.md).

## Vývoj

```sh
pnpm install   # nastaví i pre-commit hook proti citlivým datům
pnpm check     # citlivá data, lint, formát, typecheck, testy
```

Volitelně si vytvoř `.sensitive-terms` (ignorovaný) se jmény, která hook nemá pustit do commitu.
