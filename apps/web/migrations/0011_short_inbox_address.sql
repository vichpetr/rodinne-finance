-- Kratší adresa rodiny bez „+“ pro banky, které delší adresu nebo „+“ nepřijmou (Air Bank, RB).
-- Každá potřebuje vlastní pravidlo Email Routingu na Worker, proto ji nastavuje správce, ne aplikace.
ALTER TABLE email_inboxes ADD COLUMN short_local_part TEXT;
CREATE UNIQUE INDEX email_inboxes_short ON email_inboxes (short_local_part)
  WHERE short_local_part IS NOT NULL;
