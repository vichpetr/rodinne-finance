import { assetVersion } from './styles';
/**
 * Nahrávání výpisů přetažením: soubory puštěné kamkoli na stránku s formulářem `data-upload`
 * se vloží do jeho pole a formulář se odešle. Bez JavaScriptu funguje běžný výběr více souborů.
 */
export const UPLOAD_JS = `(() => {
  const form = document.querySelector('form[data-upload]');
  if (!form) return;
  const zone = form.querySelector('.dropzone');
  const input = form.querySelector('input[type=file]');
  const list = form.querySelector('[data-files]');
  const show = () => {
    const names = Array.from(input.files, (f) => f.name);
    list.textContent = names.length ? 'Vybráno ' + names.length + ': ' + names.join(', ') : '';
  };
  input.addEventListener('change', show);
  const hasFiles = (e) => e.dataTransfer && Array.from(e.dataTransfer.types).includes('Files');
  let depth = 0;
  window.addEventListener('dragenter', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    depth++;
    zone.classList.add('dragging');
  });
  window.addEventListener('dragleave', () => {
    depth = Math.max(0, depth - 1);
    if (depth === 0) zone.classList.remove('dragging');
  });
  window.addEventListener('dragover', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
  });
  window.addEventListener('drop', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    depth = 0;
    zone.classList.remove('dragging');
    const pdfs = Array.from(e.dataTransfer.files).filter(
      (f) => f.type === 'application/pdf' || /\\.(pdf|csv|xlsx)$/i.test(f.name),
    );
    if (pdfs.length === 0) {
      list.textContent = 'Přetažené soubory nejsou PDF, CSV nebo XLSX.';
      return;
    }
    const transfer = new DataTransfer();
    for (const f of pdfs) transfer.items.add(f);
    input.files = transfer.files;
    show();
    list.textContent += ' – nahrávám…';
    if (form.requestSubmit) form.requestSubmit();
    else form.submit();
  });
  form.addEventListener('submit', () => {
    const button = form.querySelector('button[type=submit]');
    if (button) {
      button.disabled = true;
      button.textContent = 'Nahrávám…';
    }
  });
})();
`;

export const UPLOAD_JS_URL = `/assets/upload.js?v=${assetVersion(UPLOAD_JS)}`;
