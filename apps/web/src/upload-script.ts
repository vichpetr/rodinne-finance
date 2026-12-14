import { assetVersion } from './styles';

/** Kolik souborů a bajtů jde nejvýš v jednom požadavku; větší výběr pošle skript po dávkách. */
export const UPLOAD_BATCH_FILES = 50;
const UPLOAD_BATCH_BYTES = 40 * 1024 * 1024;

/**
 * Nahrávání výpisů: soubory puštěné kamkoli na stránku s formulářem `data-upload` nebo vybrané
 * v poli se pošlou po dávkách a výsledky dávek se sečtou do jednoho souhrnu.
 * Bez JavaScriptu funguje běžné odeslání formuláře (nejvýš jedna dávka).
 */
export const UPLOAD_JS = `(() => {
  const form = document.querySelector('form[data-upload]');
  if (!form) return;
  const MAX_FILES = ${UPLOAD_BATCH_FILES};
  const MAX_BYTES = ${UPLOAD_BATCH_BYTES};
  const zone = form.querySelector('.dropzone');
  const input = form.querySelector('input[type=file]');
  const list = form.querySelector('[data-files]');
  const button = form.querySelector('button[type=submit]');
  const supported = (f) => f.type === 'application/pdf' || /\\.(pdf|csv|xlsx)$/i.test(f.name);
  let busy = false;
  const show = () => {
    const files = Array.from(input.files);
    const ok = files.filter(supported);
    let text = files.length ? 'Vybráno ' + files.length + ': ' + files.map((f) => f.name).join(', ') : '';
    if (ok.length < files.length) text += ' (' + (files.length - ok.length) + ' nepodporovaných se přeskočí)';
    const batches = split(ok).length;
    if (batches > 1) text += ' – nahraje se po ' + batches + ' dávkách';
    list.textContent = text;
  };
  const split = (files) => {
    const batches = [];
    let cur = [];
    let size = 0;
    for (const f of files) {
      if (cur.length && (cur.length >= MAX_FILES || size + f.size > MAX_BYTES)) {
        batches.push(cur);
        cur = [];
        size = 0;
      }
      cur.push(f);
      size += f.size;
    }
    if (cur.length) batches.push(cur);
    return batches;
  };
  const setBusy = (on, label) => {
    busy = on;
    if (button) {
      button.disabled = on;
      button.textContent = label || 'Nahrát';
    }
  };
  const upload = async (files) => {
    const ok = files.filter(supported);
    if (ok.length === 0) {
      list.textContent = 'Vybrané soubory nejsou PDF, CSV nebo XLSX.';
      return;
    }
    const batches = split(ok);
    const totals = {};
    const rejected = [];
    let failed = '';
    for (let i = 0; i < batches.length; i++) {
      setBusy(true, batches.length > 1 ? 'Nahrávám dávku ' + (i + 1) + ' z ' + batches.length + '…' : 'Nahrávám…');
      const body = new FormData();
      for (const f of batches[i]) body.append('file', f, f.name);
      let res;
      try {
        res = await fetch(form.action, { method: 'POST', body, credentials: 'same-origin' });
      } catch (e) {
        failed = 'spojení selhalo';
      }
      if (res && !res.ok) failed = (await res.text()).slice(0, 200) || 'chyba ' + res.status;
      if (failed) {
        failed = 'Dávka ' + (i + 1) + ' z ' + batches.length + ' se nenahrála: ' + failed + '.';
        break;
      }
      for (const [k, v] of new URL(res.url).searchParams) {
        if (k === 'odmitnuto') rejected.push(v);
        else totals[k] = (totals[k] || 0) + (Number(v) || 0);
      }
    }
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries(totals)) if (v) q.set(k, String(v));
    if (rejected.length) q.set('odmitnuto', rejected.join(', ').slice(0, 300));
    if (failed) {
      setBusy(false);
      list.textContent = failed + (q.has('souboru') ? ' Předchozí dávky se nahrály, seznam níže je po obnovení stránky aktuální.' : '');
      return;
    }
    location.assign(location.pathname + '?' + q.toString());
  };
  input.addEventListener('change', show);
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    if (!busy) upload(Array.from(input.files));
  });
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
    if (busy) return;
    const files = Array.from(e.dataTransfer.files);
    const transfer = new DataTransfer();
    for (const f of files.filter(supported)) transfer.items.add(f);
    input.files = transfer.files;
    show();
    upload(files);
  });
})();
`;

export const UPLOAD_JS_URL = `/assets/upload.js?v=${assetVersion(UPLOAD_JS)}`;
