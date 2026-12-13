import type { Line } from '../../src/statements/pdf';

type CellSpec = [number, string];

/** A synthetic text line as extractLines would return it. */
export function L(page: number, y: number, ...cells: CellSpec[]): Line {
  const c = cells.map(([x, text]) => ({ x, text }));
  return { page, y, cells: c, text: c.map((x) => x.text).join(' ') };
}

/** Minimal one-page PDF with Helvetica text at the given positions (ASCII only). */
export function minimalPdf(items: { x: number; y: number; text: string }[]): Uint8Array {
  const stream = items
    .map((i) => `BT /F1 10 Tf ${i.x} ${i.y} Td (${i.text.replace(/[()\\]/g, '\\$&')}) Tj ET`)
    .join('\n');
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let pdf = '%PDF-1.4\n';
  const offsets: number[] = [];
  objects.forEach((body, i) => {
    offsets.push(pdf.length);
    pdf += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const o of offsets) pdf += `${String(o).padStart(10, '0')} 00000 n \n`;
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return new TextEncoder().encode(pdf);
}

/** Synthetic one-page PDF locked with the user password `heslo-1234` (text "locked synthetic"). */
export const LOCKED_PDF_PASSWORD = 'heslo-1234';
export const lockedPdf = (): Uint8Array =>
  Uint8Array.from(
    atob(
      'JVBERi0xLjMKJeLjz9MKMSAwIG9iago8PAovUHJvZHVjZXIgPDkyOGVjMDQ2Njg+Cj4+CmVuZG9iagoyIDAgb2JqCjw8Ci9UeXBlIC9QYWdlcwovQ291bnQgMQovS2lkcyBbIDQgMCBSIF0KPj4KZW5kb2JqCjMgMCBvYmoKPDwKL1R5cGUgL0NhdGFsb2cKL1BhZ2VzIDIgMCBSCj4+CmVuZG9iago0IDAgb2JqCjw8Ci9UeXBlIC9QYWdlCi9SZXNvdXJjZXMgPDwKL0ZvbnQgPDwKL0YxIDUgMCBSCj4+Cj4+Ci9NZWRpYUJveCBbIDAuMCAwLjAgNTk1IDg0MiBdCi9QYXJlbnQgMiAwIFIKL0NvbnRlbnRzIDYgMCBSCj4+CmVuZG9iago1IDAgb2JqCjw8Ci9UeXBlIC9Gb250Ci9TdWJ0eXBlIC9UeXBlMQovQmFzZUZvbnQgL0hlbHZldGljYQo+PgplbmRvYmoKNiAwIG9iago8PAovTGVuZ3RoIDQ3Cj4+CnN0cmVhbQpAkWM3QSetcjLkqrj6CLBAp45c601GLAfi2P9Do4Vq9NFuYG3xWyA7j3VZUC2UDAplbmRzdHJlYW0KZW5kb2JqCjcgMCBvYmoKPDwKL1YgMgovUiAzCi9MZW5ndGggMTI4Ci9QIDQyOTQ5NjcyOTIKL0ZpbHRlciAvU3RhbmRhcmQKL08gPGZlODU5ZjcyZDdiYjg3MDQ0YTA4Mjc0ZWZkYzQ1ZTQ3YzI3M2RiNmQ5OTE3ZTcyNmQ3NWU3ZTUzN2U4Yjg1ZDE+Ci9VIDw4YmJiMDgwNTlkMGJiNGUyNGRmZjJmYmExOGE3YWFmZTI4YmY0ZTVlNGU3NThhNDE2NDAwNGU1NmZmZmEwMTA4Pgo+PgplbmRvYmoKeHJlZgowIDgKMDAwMDAwMDAwMCA2NTUzNSBmIAowMDAwMDAwMDE1IDAwMDAwIG4gCjAwMDAwMDAwNTkgMDAwMDAgbiAKMDAwMDAwMDExOCAwMDAwMCBuIAowMDAwMDAwMTY3IDAwMDAwIG4gCjAwMDAwMDAyOTkgMDAwMDAgbiAKMDAwMDAwMDM2OSAwMDAwMCBuIAowMDAwMDAwNDY2IDAwMDAwIG4gCnRyYWlsZXIKPDwKL1NpemUgOAovUm9vdCAzIDAgUgovSW5mbyAxIDAgUgovSUQgWyA8MzE2MTM4NjM2MzYxMzIzNTMxMzQzMDM2NjEzMjYyMzA2MjY0NjI2MTM1MzYzNjM1MzQ2NTMxMzEzODM2MzM2NT4gPDMxNjEzODYzNjM2MTMyMzUzMTM0MzAzNjYxMzI2MjMwNjI2NDYyNjEzNTM2MzYzNTM0NjUzMTMxMzgzNjMzNjU+IF0KL0VuY3J5cHQgNyAwIFIKPj4Kc3RhcnR4cmVmCjY4MQolJUVPRgo=',
    ),
    (c) => c.charCodeAt(0),
  );
