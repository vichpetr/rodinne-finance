/**
 * Nahrávání výpisů přetažením: soubory puštěné na formulář s `data-upload` se vloží do jeho
 * pole a formulář se odešle. Bez JavaScriptu funguje běžný výběr více souborů.
 */
export const UPLOAD_JS = `(() => {
  for (const form of document.querySelectorAll('form[data-upload]')) {
    const zone = form.querySelector('.dropzone');
    const input = form.querySelector('input[type=file]');
    const list = form.querySelector('[data-files]');
    const show = () => {
      const names = Array.from(input.files, (f) => f.name);
      list.textContent = names.length ? 'Vybráno ' + names.length + ': ' + names.join(', ') : '';
    };
    input.addEventListener('change', show);
    for (const type of ['dragenter', 'dragover']) {
      zone.addEventListener(type, (e) => {
        e.preventDefault();
        zone.classList.add('dragging');
      });
    }
    for (const type of ['dragleave', 'drop']) {
      zone.addEventListener(type, () => zone.classList.remove('dragging'));
    }
    zone.addEventListener('drop', (e) => {
      e.preventDefault();
      const pdfs = Array.from(e.dataTransfer.files).filter(
        (f) => f.type === 'application/pdf' || /\\.pdf$/i.test(f.name),
      );
      if (pdfs.length === 0) {
        list.textContent = 'Přetažené soubory nejsou PDF.';
        return;
      }
      const transfer = new DataTransfer();
      for (const f of pdfs) transfer.items.add(f);
      input.files = transfer.files;
      show();
      list.textContent += ' – nahrávám…';
      form.requestSubmit();
    });
    form.addEventListener('submit', () => {
      const button = form.querySelector('button[type=submit]');
      if (button) {
        button.disabled = true;
        button.textContent = 'Nahrávám…';
      }
    });
  }
})();
`;
