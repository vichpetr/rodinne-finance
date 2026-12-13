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
