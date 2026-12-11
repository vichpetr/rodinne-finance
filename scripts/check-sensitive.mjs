#!/usr/bin/env node
// Blocks commits of personal financial data into this public repository.
// Usage: node scripts/check-sensitive.mjs [--staged]
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const BLOCKED_EXTENSIONS = [
  '.csv',
  '.xlsx',
  '.xls',
  '.pdf',
  '.pkl',
  '.ofx',
  '.qif',
  '.gpc',
  '.abo',
];
const BLOCKED_NAMES = [/^\.env(\..*)?$/, /^\.dev\.vars$/, /\.pem$/, /\.key$/];
const ALLOWED_PATH_PREFIXES = ['scripts/check-sensitive'];

// Czech bank codes (CNB list, common ones). Account numbers look like [prefix-]number/code.
const BANK_CODES = [
  '0100',
  '0300',
  '0600',
  '0710',
  '0800',
  '2010',
  '2060',
  '2070',
  '2100',
  '2220',
  '2250',
  '2260',
  '2600',
  '2700',
  '3030',
  '3050',
  '3060',
  '4000',
  '4300',
  '5500',
  '5800',
  '6000',
  '6100',
  '6200',
  '6210',
  '6300',
  '6700',
  '6800',
  '7910',
  '7950',
  '7970',
  '7990',
  '8030',
  '8040',
  '8060',
  '8090',
  '8150',
  '8250',
  '8255',
  '8265',
];
const PATTERNS = [
  {
    name: 'číslo účtu (CZ)',
    re: new RegExp(`\\b(?:\\d{1,6}-)?\\d{6,10}\\/(?:${BANK_CODES.join('|')})\\b`),
  },
  { name: 'IBAN', re: /\b[A-Z]{2}\d{2}(?: ?[0-9A-Z]{4}){3,7}\b/ },
  { name: 'privátní klíč', re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  { name: 'Anthropic API klíč', re: /\bsk-ant-[A-Za-z0-9_-]{20,}/ },
  { name: 'Cloudflare API token', re: /\bCLOUDFLARE_API_TOKEN\s*[=:]\s*['"]?[A-Za-z0-9_-]{30,}/ },
  { name: 'GitHub token', re: /\bgh[pousr]_[A-Za-z0-9]{30,}/ },
];

// Synthetic test accounts must use the prefix 000000- so they are never real.
const SYNTHETIC_ACCOUNT = /\b000000-\d{6,10}\/\d{4}\b/g;

// Local, untracked list of names (family members, counterparties). One term per line.
const LOCAL_TERMS_FILE = '.sensitive-terms';

export function loadLocalTerms(path = LOCAL_TERMS_FILE) {
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#'));
}

export function checkPath(path) {
  const lower = path.toLowerCase();
  const base = lower.split('/').pop() ?? lower;
  if (BLOCKED_EXTENSIONS.some((ext) => lower.endsWith(ext))) return `zakázaný typ souboru`;
  if (BLOCKED_NAMES.some((re) => re.test(base))) return `soubor s tajemstvím`;
  return null;
}

export function checkContent(text, terms = []) {
  const hits = [];
  const lines = text.split('\n');
  lines.forEach((line, i) => {
    const scrubbed = line.replace(SYNTHETIC_ACCOUNT, '');
    for (const { name, re } of PATTERNS) {
      if (re.test(scrubbed)) hits.push({ line: i + 1, what: name });
    }
    for (const term of terms) {
      if (line.toLowerCase().includes(term.toLowerCase())) {
        hits.push({ line: i + 1, what: 'jméno ze .sensitive-terms' });
      }
    }
  });
  return hits;
}

function git(args) {
  return execFileSync('git', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
}

function listFiles(staged) {
  const out = staged
    ? git(['diff', '--cached', '--name-only', '--diff-filter=ACMR'])
    : git(['ls-files']);
  return out.split('\n').filter(Boolean);
}

function readFile(path, staged) {
  return staged ? git(['show', `:${path}`]) : readFileSync(path, 'utf8');
}

function main() {
  const staged = process.argv.includes('--staged');
  const terms = loadLocalTerms();
  const problems = [];
  for (const path of listFiles(staged)) {
    if (ALLOWED_PATH_PREFIXES.some((p) => path.startsWith(p))) continue;
    const pathProblem = checkPath(path);
    if (pathProblem) {
      problems.push(`${path}: ${pathProblem}`);
      continue;
    }
    let text;
    try {
      text = readFile(path, staged);
    } catch {
      continue;
    }
    if (text.includes('\u0000')) continue;
    for (const hit of checkContent(text, terms)) {
      problems.push(`${path}:${hit.line}: ${hit.what}`);
    }
  }
  if (problems.length) {
    console.error('Nalezena možná citlivá data (repo je veřejné):');
    for (const p of problems) console.error(`  ${p}`);
    console.error('Použij anonymizovaná data (viz AGENTS.md), nebo soubor vynech.');
    process.exit(1);
  }
  console.log(
    `check-sensitive: OK (${staged ? 'staged' : 'tracked'} soubory, ${terms.length} lokálních jmen)`,
  );
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
