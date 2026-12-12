-- Druh transakce a kategorie banky z výpisu, aby na ně šla psát pravidla.
ALTER TABLE transactions ADD COLUMN kind TEXT;
ALTER TABLE transactions ADD COLUMN bank_category TEXT;
