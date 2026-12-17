-- Číslo smlouvy investičního účtu: některé dokumenty téhož portfolia nesou místo čísla účtu jen číslo
-- smlouvy (custody report RB Portfolio Management). Výpis se pak k účtu přiřadí podle <smlouva>/<kód banky>.
-- Expand only, NULL = beze změny chování; starý Worker sloupec nečte. Nastavuje vlastník auditovanou sadou.
ALTER TABLE accounts ADD COLUMN contract_number TEXT;
