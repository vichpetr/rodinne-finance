import {
  applyChanges,
  ChangeError,
  changeSnapshotGuard,
  revertChangeSet,
  type Operation,
} from '../changes';
import { sha256Hex } from '../crypto';
import { errorSummary } from '../log';
import { calendarDate, minor, paged, pagination, type PageInput } from '../mcp/read-common';
import { ToolError } from '../mcp/tools';
import { opaqueId } from '../mcp/write-validation';
import { addDays } from '../review/coverage';
import { TenantAccessError, type TenantScope } from '../tenancy';
import { enqueueRead } from './ai';
import { normalizeVs, type DocumentFacts, type DocumentItemInput, type PaymentKind } from './facts';
import { detect, extension, hash } from './files';
import { originalResponse } from './read';
import {
  accessGuard,
  currentAccess,
  immutablePut,
  now,
  objectKey,
  upload,
  type Actor,
} from './upload';

/** Okno data platby kolem data dokladu (vystavení či splatnosti), dny včetně. */
export const WINDOW_BEFORE = 30;
export const WINDOW_AFTER = 45;
const CANDIDATE_LIMIT = 100;
const STORED_CANDIDATES = 20;

export const REASONS = {
  missing_facts: 'Chybí údaje: částka, měna a datum s doloženým původem.',
  refund: 'Opravný doklad nebo refundace se automaticky neváže.',
  partial:
    'Dílčí nebo souhrnná platba (zálohy, více plateb, jiná částka se stejným VS) se automaticky neváže jako plná úhrada; rozdělené vazby nejsou podporované.',
  ambiguous: 'Více kandidátů se stejnou částkou, měnou a obdobím; samotná částka nestačí.',
  currency_mismatch: 'Platba se stejným variabilním symbolem je v jiné měně.',
  vs_mismatch: 'Jediný pohyb se shodnou částkou má jiný variabilní symbol.',
  candidate_linked: 'Kandidátní pohyb už má aktivní jiný doklad.',
  duplicate_facts: 'Jiný soubor se stejnými údaji už byl přijat (možný opakovaný import).',
  no_match: `Do ${WINDOW_AFTER} dnů od data dokladu se odpovídající pohyb neobjevil.`,
  unique_match: 'Jediný kandidát; vazbu z ručního nebo MCP zdroje potvrzuje vlastník.',
  decided: 'O párování už bylo rozhodnuto ručně nebo bylo vráceno; automatika znovu nerozhoduje.',
} as const;
export type Reason = keyof typeof REASONS;
export const STATUS_LABELS: Record<string, string> = {
  pending: 'Čeká na vyhodnocení',
  waiting: 'Čeká na platbu',
  review: 'Ke kontrole',
  linked: 'Spárováno',
  dismissed: 'Odmítnuto',
};

export type Candidate = {
  id: string;
  amount: number;
  currency: string;
  bookedAt: string;
  vs: string | null;
  linked: number | boolean;
};
export type Decision =
  | { kind: 'match'; transactionId: string }
  | { kind: 'waiting' }
  | { kind: 'review'; reason: Reason; candidates: string[]; count: number };

const review = (reason: Reason, list: Candidate[]): Decision => ({
  kind: 'review',
  reason,
  candidates: [...new Set(list.map((c) => c.id))].slice(0, STORED_CANDIDATES),
  count: new Set(list.map((c) => c.id)).size,
});

/**
 * Rozhodnutí nad kandidáty stejné rodiny v okně data. Automaticky jen jediná shoda měny, částky a data,
 * s přesně stejným VS (bez úvodních nul), nebo bez VS na straně platby a bez jiného kandidáta.
 */
export function decide(
  f: { amount: number; currency: string; vs: string | null; kind: PaymentKind },
  candidates: Candidate[],
  truncated = false,
): Decision {
  if (truncated) return review('ambiguous', candidates);
  const vsOf = (c: Candidate) => normalizeVs(c.vs);
  if (f.kind === 'refund')
    return review(
      'refund',
      candidates.filter((c) => c.amount === f.amount && c.currency === f.currency),
    );
  const exact = candidates.filter((c) => c.amount === -f.amount && c.currency === f.currency);
  const sameVs = f.vs ? candidates.filter((c) => vsOf(c) === f.vs) : [];
  if (f.kind !== 'full') return review('partial', [...sameVs, ...exact]);
  const pick = (c: Candidate): Decision =>
    c.linked ? review('candidate_linked', [c]) : { kind: 'match', transactionId: c.id };
  if (f.vs) {
    const strong = exact.filter((c) => vsOf(c) === f.vs);
    if (strong.length > 1) return review('ambiguous', strong);
    if (strong.length === 1) return pick(strong[0]!);
    const otherVs = sameVs.filter((c) => !exact.includes(c));
    if (otherVs.some((c) => c.currency !== f.currency)) return review('currency_mismatch', otherVs);
    if (otherVs.length) return review('partial', otherVs);
    const weak = exact.filter((c) => vsOf(c) === null);
    const conflicting = exact.filter((c) => vsOf(c) !== null);
    if (weak.length === 1 && !conflicting.length) return pick(weak[0]!);
    if (exact.length > 1) return review('ambiguous', exact);
    if (conflicting.length === 1) return review('vs_mismatch', conflicting);
    return { kind: 'waiting' };
  }
  if (exact.length > 1) return review('ambiguous', exact);
  if (exact.length === 1)
    return vsOf(exact[0]!) === null ? pick(exact[0]!) : review('vs_mismatch', exact);
  return { kind: 'waiting' };
}

export type Intake = {
  id: string;
  sha256: string;
  upload_id: string;
  document_id: string;
  origin: 'email' | 'ui' | 'mcp';
  inbound_email_id: string | null;
  facts_source: string | null;
  facts_ref: string | null;
  amount: number | null;
  currency: string | null;
  document_date: string | null;
  vs: string | null;
  payment_kind: PaymentKind;
  facts_issue: string | null;
  items: string | null;
  status: 'pending' | 'waiting' | 'review' | 'linked' | 'dismissed';
  reason: Reason | null;
  candidates: string;
  candidate_count: number;
  decision_note: string | null;
  received_count: number;
  evaluated_at: string | null;
  created_at: string;
};

export const intakeId = async (scope: TenantScope, sha: string) =>
  'intake-' + (await sha256Hex(scope.tenantId + ':' + sha));
export const linkId = async (scope: TenantScope, documentId: string, transactionId: string) =>
  'link-' + (await sha256Hex(scope.tenantId + ':' + documentId + ':' + transactionId));

export async function loadIntake(scope: TenantScope, id: string): Promise<Intake | null> {
  return scope
    .prepare('SELECT * FROM document_intakes WHERE tenant_id=?1 AND id=?2', id)
    .first<Intake>();
}

async function loadCandidates(scope: TenantScope, intake: Intake) {
  const rows = await scope
    .prepare(
      `SELECT t.id,t.amount,t.currency,substr(t.booked_at,1,10) AS bookedAt,t.vs,
        EXISTS(SELECT 1 FROM document_links l WHERE l.tenant_id=t.tenant_id AND l.transaction_id=t.id AND l.active=1) AS linked
      FROM transactions t WHERE t.tenant_id=?1 AND t.booked_at>=?2 AND substr(t.booked_at,1,10)<=?3
        AND (abs(t.amount)=?4 OR (?5 IS NOT NULL AND t.vs IS NOT NULL AND ltrim(trim(t.vs),'0')=?5))
      ORDER BY t.booked_at,t.id LIMIT ${CANDIDATE_LIMIT + 1}`,
      addDays(intake.document_date!, -WINDOW_BEFORE),
      addDays(intake.document_date!, WINDOW_AFTER),
      intake.amount,
      intake.vs,
    )
    .all<Candidate>();
  return {
    list: rows.results.slice(0, CANDIDATE_LIMIT),
    truncated: rows.results.length > CANDIDATE_LIMIT,
  };
}

async function setStatus(
  scope: TenantScope,
  intake: Intake,
  status: Intake['status'],
  reason: Reason | null,
  candidates: string[] = [],
  count = candidates.length,
): Promise<void> {
  await scope
    .prepare(
      `UPDATE document_intakes SET status=?3,reason=?4,candidates=?5,candidate_count=?6,evaluated_at=?7
       WHERE tenant_id=?1 AND id=?2 AND status=?8 AND status IN ('pending','waiting')`,
      intake.id,
      status,
      reason,
      JSON.stringify(candidates),
      count,
      now(),
      intake.status,
    )
    .run();
}

const noActiveLinkGuard = (scope: TenantScope, transactionId: string) =>
  scope.prepare(
    `INSERT INTO change_sets(tenant_id,id,source) SELECT ?1,?2,NULL WHERE EXISTS(
      SELECT 1 FROM document_links WHERE tenant_id=?1 AND transaction_id=?3 AND active=1)`,
    crypto.randomUUID(),
    transactionId,
  );

/**
 * Položky z ISDOC příjmu jako vložení do document_items se zdrojem isdoc, jen když doklad ještě žádné nemá.
 * Souběžný zápis položek stejného dokladu zastaví UNIQUE pozice ve stejné dávce.
 */
export async function intakeItemOps(
  scope: TenantScope,
  intake: { items: string | null; currency: string | null; document_id: string },
): Promise<Operation[]> {
  if (!intake.items || !intake.currency) return [];
  const has = await scope
    .prepare(
      'SELECT 1 FROM document_items WHERE tenant_id=?1 AND document_id=?2 LIMIT 1',
      intake.document_id,
    )
    .first();
  if (has) return [];
  return (JSON.parse(intake.items) as DocumentItemInput[]).map((item, i) => ({
    action: 'insert',
    entity: 'document_items',
    values: {
      id: crypto.randomUUID(),
      document_id: intake.document_id,
      position: i + 1,
      name: item.name,
      quantity: item.quantity,
      unit: item.unit,
      total: item.total,
      currency: intake.currency,
      vat_rate: item.vatRate,
      vat_amount: item.vatAmount,
      kind: item.kind,
      source: 'isdoc',
    },
  }));
}

/** Automatická vazba dokladu z e-mailu: jedna sada se zdrojem import, audit a undo jako každá jiná. */
async function autoLink(scope: TenantScope, intake: Intake, tx: Candidate): Promise<string> {
  const up = await scope
    .prepare(
      `SELECT id,name,expected_hash,size,mime,document_id FROM document_uploads WHERE tenant_id=?1 AND id=?2 AND state='verified'`,
      intake.upload_id,
    )
    .first<{
      id: string;
      name: string;
      expected_hash: string;
      size: number;
      mime: string;
      document_id: string;
    }>();
  if (!up) throw new Error('intake upload missing');
  const doc = await scope
    .prepare('SELECT id FROM documents WHERE tenant_id=?1 AND id=?2', intake.document_id)
    .first();
  const id = await linkId(scope, intake.document_id, tx.id);
  const link = await scope
    .prepare('SELECT active FROM document_links WHERE tenant_id=?1 AND id=?2', id)
    .first<{ active: number }>();
  const ops: Operation[] = [];
  if (!doc)
    ops.push({
      action: 'insert',
      entity: 'documents',
      values: {
        id: intake.document_id,
        upload_id: up.id,
        name: up.name,
        sha256: up.expected_hash,
        size: up.size,
        mime: up.mime,
      },
    });
  ops.push(...(await intakeItemOps(scope, intake)));
  if (!link)
    ops.push({
      action: 'insert',
      entity: 'document_links',
      values: { id, document_id: intake.document_id, transaction_id: tx.id, active: 1 },
    });
  else ops.push({ action: 'update', entity: 'document_links', id, values: { active: 1 } });
  ops.push({
    action: 'update',
    entity: 'document_intakes',
    id: intake.id,
    values: { status: 'linked' },
  });
  return applyChanges(
    scope,
    { source: 'import', userId: null, description: 'Automatické párování dokladu z e-mailu' },
    ops,
    [],
    [
      changeSnapshotGuard(scope, {
        entity: 'document_intakes',
        id: intake.id,
        values: {
          status: intake.status,
          amount: intake.amount,
          currency: intake.currency,
          document_date: intake.document_date,
          vs: intake.vs,
          payment_kind: intake.payment_kind,
        },
      }),
      changeSnapshotGuard(scope, {
        entity: 'transactions',
        id: tx.id,
        values: { amount: tx.amount, currency: tx.currency, vs: tx.vs },
      }),
      changeSnapshotGuard(scope, {
        entity: 'document_uploads',
        id: up.id,
        values: { state: 'verified', document_id: intake.document_id },
      }),
      noActiveLinkGuard(scope, tx.id),
    ],
  );
}

export type Evaluation = { intake: Intake; changeSetId?: string };

/**
 * Vyhodnotí příjem ve stavu pending/waiting. Automaticky váže jen e-mailový zdroj; ruční a MCP údaje
 * skončí u jediné shody „ke kontrole“ a vazbu potvrdí vlastník schválením sady.
 */
export async function evaluateIntake(
  scope: TenantScope,
  id: string,
  today = now().slice(0, 10),
): Promise<Evaluation> {
  for (let attempt = 0; ; attempt++) {
    const intake = await loadIntake(scope, id);
    if (!intake) throw new ToolError('Doklad k párování nebyl nalezen.');
    if (intake.status !== 'pending' && intake.status !== 'waiting') return { intake };
    if (
      intake.amount === null ||
      intake.currency === null ||
      intake.document_date === null ||
      intake.facts_issue !== null
    ) {
      await setStatus(scope, intake, 'review', 'missing_facts');
      return { intake: (await loadIntake(scope, id))! };
    }
    const { list, truncated } = await loadCandidates(scope, intake);
    const decided = await scope
      .prepare(
        `SELECT 1 FROM audit_log WHERE tenant_id=?1 AND entity='document_intakes' AND entity_id=?2 LIMIT 1`,
        id,
      )
      .first();
    const duplicate = await scope
      .prepare(
        `SELECT 1 FROM document_intakes WHERE tenant_id=?1 AND id<>?2 AND status<>'dismissed' AND amount=?3 AND currency=?4
         AND ((?5 IS NOT NULL AND vs=?5) OR (?5 IS NULL AND vs IS NULL AND document_date=?6)) LIMIT 1`,
        id,
        intake.amount,
        intake.currency,
        intake.vs,
        intake.document_date,
      )
      .first();
    const decision = decide(
      {
        amount: intake.amount!,
        currency: intake.currency!,
        vs: intake.vs,
        kind: intake.payment_kind,
      },
      list,
      truncated,
    );
    const ids = decision.kind === 'review' ? decision.candidates : [];
    if (decided || duplicate) {
      const all = decision.kind === 'match' ? [decision.transactionId] : ids;
      await setStatus(scope, intake, 'review', decided ? 'decided' : 'duplicate_facts', all);
    } else if (decision.kind === 'review') {
      await setStatus(scope, intake, 'review', decision.reason, ids, decision.count);
    } else if (decision.kind === 'waiting') {
      if (today > addDays(intake.document_date!, WINDOW_AFTER))
        await setStatus(scope, intake, 'review', 'no_match');
      else await setStatus(scope, intake, 'waiting', null);
    } else if (intake.origin !== 'email') {
      await setStatus(scope, intake, 'review', 'unique_match', [decision.transactionId]);
    } else {
      const tx = list.find((c) => c.id === decision.transactionId)!;
      try {
        const changeSetId = await autoLink(scope, intake, tx);
        return { intake: (await loadIntake(scope, id))!, changeSetId };
      } catch (error) {
        // Ztracený souběh: druhé vyhodnocení už uvidí aktivní vazbu nebo změněný stav.
        if (attempt > 0) {
          console.error('document auto link failed', errorSummary(error));
          await scope
            .prepare(
              'UPDATE document_intakes SET evaluated_at=?3 WHERE tenant_id=?1 AND id=?2',
              id,
              now(),
            )
            .run();
          return { intake: (await loadIntake(scope, id))! };
        }
        continue;
      }
    }
    return { intake: (await loadIntake(scope, id))! };
  }
}

/** Noční nové vyhodnocení příjmů, které čekají na platbu (nebo se nestihly vyhodnotit). */
export async function reevaluateIntakes(scope: TenantScope, today?: string, limit = 200) {
  // Nejdéle nevyhodnocené první, aby se při limitu vystřídaly všechny čekající doklady.
  const rows = await scope
    .prepare(
      `SELECT id FROM document_intakes WHERE tenant_id=?1 AND status IN ('pending','waiting')
       ORDER BY evaluated_at IS NOT NULL, evaluated_at, created_at, id LIMIT ?2`,
      limit,
    )
    .all<{ id: string }>();
  const result = { examined: rows.results.length, linked: 0, review: 0 };
  for (const r of rows.results) {
    const e = await evaluateIntake(scope, r.id, today);
    if (e.intake.status === 'linked') result.linked++;
    if (e.intake.status === 'review') result.review++;
  }
  return result;
}

function cleanName(name: string | null, mime: string): string {
  const base = Array.from((name ?? '').replace(/[\p{Cc}\p{Cf}\\/]/gu, '_').trim())
    .slice(0, 200)
    .join('');
  return base || `doklad${extension(mime)}`;
}

/**
 * Uloží originál z e-mailu (tenant určila adresa schránky, nikdy obsah) a zaeviduje ho k párování.
 * Stejný obsah znovu nevytvoří druhý originál, příjem ani vazbu.
 */
export async function receiveEmailDocument(
  scope: TenantScope,
  files: R2Bucket,
  input: { data: Uint8Array; filename: string | null; emailId: string; facts: DocumentFacts },
): Promise<{ intake: Intake; duplicate: boolean; changeSetId?: string }> {
  const sha = await hash(input.data);
  const id = await intakeId(scope, sha);
  const existing = await loadIntake(scope, id);
  if (existing) {
    await scope
      .prepare(
        'UPDATE document_intakes SET received_count=received_count+1 WHERE tenant_id=?1 AND id=?2',
        id,
      )
      .run();
    return { intake: existing, duplicate: true };
  }
  const mime = await detect(input.data);
  const owner = await scope
    .prepare(
      `SELECT m.user_id FROM memberships m JOIN users u ON u.id=m.user_id WHERE m.tenant_id=?1 AND m.role='owner' AND u.disabled=0 ORDER BY m.created_at,m.user_id LIMIT 1`,
    )
    .first<string>('user_id');
  if (!owner) throw new ToolError('Rodina nemá aktivního vlastníka; doklad nelze přijmout.');
  const documentId = 'doc-' + (await sha256Hex(scope.tenantId + ':' + sha));
  const uploadId = 'email-' + (await sha256Hex(scope.tenantId + ':' + sha));
  const name = cleanName(input.filename, mime);
  await immutablePut(files, objectKey(scope, sha), input.data, sha);
  const f = input.facts;
  await scope.batch([
    scope.prepare(
      `INSERT INTO document_uploads(tenant_id,id,user_id,connection_id,client_id,name,expected_hash,size,next_part,state,mime,document_id,expires_at,origin)
       VALUES(?1,?2,?3,NULL,?4,?5,?6,?7,?8,'verified',?9,?10,?11,'email') ON CONFLICT DO NOTHING`,
      uploadId,
      owner,
      'email:' + sha,
      name,
      sha,
      input.data.length,
      Math.min(40, Math.ceil(input.data.length / 262144)),
      mime,
      documentId,
      now(),
    ),
    scope.prepare(
      `INSERT INTO document_intakes(tenant_id,id,sha256,upload_id,document_id,origin,inbound_email_id,facts_source,facts_ref,amount,currency,document_date,vs,payment_kind,facts_issue,items)
       VALUES(?1,?2,?3,?4,?5,'email',?6,?7,?8,?9,?10,?11,?12,?13,?14,?15)
       ON CONFLICT(tenant_id,sha256) DO UPDATE SET received_count=received_count+1`,
      id,
      sha,
      uploadId,
      documentId,
      input.emailId,
      f.source,
      f.ref,
      f.amount,
      f.currency,
      f.date,
      f.vs,
      f.kind,
      f.issue,
      f.currency && f.items?.length ? JSON.stringify(f.items) : null,
    ),
  ]);
  const e = await evaluateIntake(scope, id);
  if (!f.source) await enqueueRead(scope, sha);
  return {
    intake: e.intake,
    duplicate: false,
    ...(e.changeSetId ? { changeSetId: e.changeSetId } : {}),
  };
}

export type FactsInput = {
  uploadId: string;
  amountMinor: number;
  currency: string;
  date: string;
  vs?: string | undefined;
  paymentKind?: PaymentKind | undefined;
};

/** Údaje zadané vlastníkem v UI nebo MCP volajícím k vlastnímu ověřenému nahrávání (původ ui/mcp). */
export async function registerFacts(
  scope: TenantScope,
  actor: Actor,
  input: FactsInput,
  origin: 'ui' | 'mcp',
): Promise<Intake> {
  await currentAccess(scope, actor);
  scope.require('transactions', 'read');
  const u = await upload(scope, actor, input.uploadId);
  if (u.state !== 'verified' || !u.document_id) throw new ToolError('Nahrávání není ověřené.');
  const vs = normalizeVs(input.vs);
  if (
    !Number.isSafeInteger(input.amountMinor) ||
    input.amountMinor <= 0 ||
    !/^[A-Z]{3}$/.test(input.currency) ||
    !calendarDate(input.date) ||
    vs === undefined ||
    !['full', 'partial', 'summary', 'refund'].includes(input.paymentKind ?? 'full')
  )
    throw new ToolError(
      'Neplatné údaje: kladná částka v nejmenších jednotkách, měna ISO (např. CZK), datum YYYY-MM-DD a VS z 1–10 číslic.',
    );
  const id = await intakeId(scope, u.expected_hash);
  const existing = await loadIntake(scope, id);
  const values = [
    origin,
    origin === 'ui' ? 'ručně zadané vlastníkem' : 'zadáno MCP volajícím',
    input.amountMinor,
    input.currency,
    input.date,
    vs,
    input.paymentKind ?? 'full',
  ] as const;
  if (existing) {
    if (existing.origin === 'email' || existing.status === 'linked')
      throw new ToolError(
        'Doklad se stejným obsahem už je evidován k párování; údaje doložené e-mailem nebo spárované se nemění.',
      );
    const r = await scope.batch([
      accessGuard(scope, actor),
      scope.prepare(
        `UPDATE document_intakes SET facts_source=?3,facts_ref=?4,amount=?5,currency=?6,document_date=?7,vs=?8,payment_kind=?9,facts_issue=NULL,
         status='pending',reason=NULL,candidates='[]',candidate_count=0 WHERE tenant_id=?1 AND id=?2 AND status=?10`,
        id,
        ...values,
        existing.status,
      ),
    ]);
    if (r[1]!.meta.changes !== 1)
      throw new ToolError('Stav dokladu se mezitím změnil. Obnovte ho.');
  } else {
    await scope.batch([
      accessGuard(scope, actor),
      scope.prepare(
        `INSERT INTO document_intakes(tenant_id,id,sha256,upload_id,document_id,origin,facts_source,facts_ref,amount,currency,document_date,vs,payment_kind)
         VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13)`,
        id,
        u.expected_hash,
        u.id,
        u.document_id,
        origin,
        ...values,
      ),
    ]);
  }
  return (await evaluateIntake(scope, id)).intake;
}

function requireMatchReader(scope: TenantScope): void {
  if (scope.membership.role !== 'owner') throw new TenantAccessError('owner required');
  scope.require('documents', 'read');
  scope.require('transactions', 'read');
}

/** Podmínka „ke kontrole“: rozhodnutí vlastníka nebo vazba spárovaného dokladu byla odebrána. */
export const NEEDS_REVIEW_SQL = `(i.status='review' OR (i.status='linked' AND NOT EXISTS(SELECT 1 FROM document_links l
  WHERE l.tenant_id=i.tenant_id AND l.document_id=i.document_id AND l.active=1)))`;

const FILTERS: Record<string, string> = {
  kontrola: NEEDS_REVIEW_SQL,
  ceka: "i.status IN ('pending','waiting')",
  sparovano: "i.status='linked'",
  odmitnuto: "i.status='dismissed'",
  vse: '1=1',
};
export const MATCH_FILTERS = Object.keys(FILTERS);

export async function listIntakes(
  scope: TenantScope,
  args: PageInput & { filter?: string | undefined } = {},
) {
  requireMatchReader(scope);
  const where = FILTERS[args.filter ?? 'kontrola'];
  if (!where) throw new ToolError('Neznámý filtr párování.');
  const { limit, offset } = pagination(args);
  const rows = await scope
    .prepare(
      `SELECT i.id,i.origin,i.status,i.reason,i.facts_source AS factsSource,i.amount AS amountMinor,i.currency,i.document_date AS documentDate,
        i.vs,i.payment_kind AS paymentKind,i.candidate_count AS candidateCount,i.received_count AS receivedCount,i.created_at AS receivedAt,
        u.name,${NEEDS_REVIEW_SQL} AS needsReview
       FROM document_intakes i JOIN document_uploads u ON u.tenant_id=i.tenant_id AND u.id=i.upload_id
       WHERE i.tenant_id=?1 AND ${where} ORDER BY i.created_at DESC,i.id LIMIT ?2 OFFSET ?3`,
      limit + 1,
      offset,
    )
    .all<Record<string, unknown>>();
  for (const r of rows.results) {
    minor(r.amountMinor as number | null);
    r.reasonText = describe(r.status as string, r.reason as Reason | null, !!r.needsReview);
  }
  return paged(rows.results, args);
}

export function describe(status: string, reason: Reason | null, needsReview: boolean): string {
  if (status === 'linked')
    return needsReview
      ? 'Vazba spárovaného dokladu byla odebrána; originál zůstává. Rozhodněte znovu.'
      : 'Doklad je spárovaný s pohybem.';
  if (reason) return REASONS[reason];
  return STATUS_LABELS[status] ?? status;
}

export async function intakeDetail(scope: TenantScope, id: string) {
  requireMatchReader(scope);
  opaqueId(id);
  const intake = await loadIntake(scope, id);
  if (!intake) throw new ToolError('Doklad k párování nebyl nalezen.');
  const [up, email, candidates, links, auto] = await scope.batch([
    scope.prepare(
      'SELECT name,size,mime,origin,user_id FROM document_uploads WHERE tenant_id=?1 AND id=?2',
      intake.upload_id,
    ),
    scope.prepare(
      'SELECT id,received_at,envelope_from,header_from,subject FROM inbound_emails WHERE tenant_id=?1 AND id=?2',
      intake.inbound_email_id,
    ),
    scope.prepare(
      `SELECT t.id,substr(t.booked_at,1,10) AS bookedAt,t.amount AS amountMinor,t.currency,t.vs,
        CASE WHEN length(t.counterparty_name)<=1000 THEN t.counterparty_name END AS counterpartyName,
        CASE WHEN length(a.name)<=1000 THEN a.name END AS accountName,
        EXISTS(SELECT 1 FROM document_links l WHERE l.tenant_id=t.tenant_id AND l.transaction_id=t.id AND l.active=1) AS hasDocument
       FROM json_each(?2) c CROSS JOIN transactions t ON t.tenant_id=?1 AND t.id=c.value
       JOIN accounts a ON a.tenant_id=t.tenant_id AND a.id=t.account_id ORDER BY t.booked_at,t.id`,
      intake.candidates,
    ),
    scope.prepare(
      `SELECT l.id AS linkId,l.transaction_id AS transactionId,l.active FROM document_links l WHERE l.tenant_id=?1 AND l.document_id=?2 ORDER BY l.id`,
      intake.document_id,
    ),
    scope.prepare(
      `SELECT a.change_set_id AS id FROM audit_log a JOIN change_sets c ON c.tenant_id=a.tenant_id AND c.id=a.change_set_id
       WHERE a.tenant_id=?1 AND a.entity='document_intakes' AND a.entity_id=?2 AND a.source='import' AND c.status='applied'
       ORDER BY a.id DESC LIMIT 1`,
      id,
    ),
  ]);
  const file = up!.results[0] as { name: string; size: number; mime: string };
  const active = (links!.results as { linkId: string; transactionId: string; active: number }[])
    .filter((l) => l.active === 1)
    .map(({ linkId, transactionId }) => ({ linkId, transactionId }));
  return {
    id: intake.id,
    status: intake.status,
    reason: intake.reason,
    reasonText: describe(
      intake.status,
      intake.reason,
      intake.status === 'linked' && !active.length,
    ),
    document: { name: file.name, size: file.size, mime: file.mime, sha256: intake.sha256 },
    source: {
      origin: intake.origin,
      receivedAt: intake.created_at,
      receivedCount: intake.received_count,
      email: (email!.results[0] as Record<string, unknown> | undefined) ?? null,
    },
    facts: {
      source: intake.facts_source,
      reference: intake.facts_ref,
      amountMinor: minor(intake.amount),
      currency: intake.currency,
      documentDate: intake.document_date,
      vs: intake.vs,
      paymentKind: intake.payment_kind,
      issue: intake.facts_issue,
    },
    items: intake.items ? (JSON.parse(intake.items) as DocumentItemInput[]) : null,
    window: intake.document_date
      ? {
          from: addDays(intake.document_date, -WINDOW_BEFORE),
          to: addDays(intake.document_date, WINDOW_AFTER),
        }
      : null,
    candidateCount: intake.candidate_count,
    candidates: candidates!.results as Record<string, unknown>[],
    activeLinks: active,
    autoChangeSetId: ((auto!.results[0] as { id: string } | undefined) ?? null)?.id ?? null,
    decisionNote: intake.decision_note,
  };
}

/** Vrátí automatické párování (undo sady); příjem pak zůstane ke kontrole, automatika ho znovu neváže. */
export async function revertAutoLink(scope: TenantScope, userId: string, id: string) {
  const detail = await intakeDetail(scope, id);
  if (!detail.autoChangeSetId) throw new ToolError('Automatické párování k vrácení není.');
  await currentAccess(scope, { userId });
  let revertId: string;
  try {
    revertId = await revertChangeSet(scope, detail.autoChangeSetId, userId);
  } catch (error) {
    if (
      error instanceof ChangeError ||
      (error instanceof Error && /constraint/i.test(error.message))
    )
      throw new ToolError(
        'Automatické párování nelze vrátit, protože se vazba nebo doklad mezitím změnily. Použijte odebrání vazby.',
      );
    throw error;
  }
  await evaluateIntake(scope, id);
  return revertId;
}

/** Originál příjmu jen pro aktuálního vlastníka; stejné bezpečné hlavičky jako stažení přílohy. */
export async function intakeOriginal(
  scope: TenantScope,
  bucket: R2Bucket,
  userId: string,
  id: string,
): Promise<Response> {
  requireMatchReader(scope);
  opaqueId(id);
  await currentAccess(scope, { userId });
  const row = await scope
    .prepare(
      `SELECT u.name,u.expected_hash AS sha256,u.size,u.mime FROM document_intakes i JOIN document_uploads u ON u.tenant_id=i.tenant_id AND u.id=i.upload_id
       WHERE i.tenant_id=?1 AND i.id=?2 AND u.state='verified'`,
      id,
    )
    .first<{ name: string; sha256: string; size: number; mime: string }>();
  if (!row) return new Response('Doklad není dostupný.', { status: 404 });
  const obj = await bucket.get(objectKey(scope, row.sha256));
  if (!obj || obj.size !== row.size)
    return new Response('Originál dočasně není dostupný.', { status: 503 });
  try {
    await currentAccess(scope, { userId });
  } catch (error) {
    await obj.body.cancel();
    throw error;
  }
  return originalResponse(obj.body, row);
}

/**
 * Nabídka pohybů k nahranému dokladu podle přečtených údajů: stejná měna a částka (nebo VS) v okně data,
 * bez aktivního dokladu, nejbližší datum první. Jen předvyplní výběr; vazbu dál potvrzuje vlastník.
 */
export async function suggestTransactions(
  scope: TenantScope,
  f: { amountMinor: number; currency: string; date: string; vs: string | null },
) {
  requireMatchReader(scope);
  if (!calendarDate(f.date) || !Number.isSafeInteger(f.amountMinor) || f.amountMinor === 0)
    return [];
  const vs = f.vs?.replace(/\D/g, '').replace(/^0+/, '') || null;
  const rows = await scope
    .prepare(
      `SELECT t.id,substr(t.booked_at,1,10) AS bookedAt,t.amount AS amountMinor,t.currency,
        CASE WHEN length(t.counterparty_name)<=1000 THEN t.counterparty_name END AS counterpartyName
       FROM transactions t WHERE t.tenant_id=?1 AND t.booked_at>=?2 AND substr(t.booked_at,1,10)<=?3
        AND t.currency=?4 AND (abs(t.amount)=?5 OR (?6 IS NOT NULL AND t.vs IS NOT NULL AND ltrim(trim(t.vs),'0')=?6))
        AND NOT EXISTS(SELECT 1 FROM document_links l WHERE l.tenant_id=t.tenant_id AND l.transaction_id=t.id AND l.active=1)
       ORDER BY abs(julianday(substr(t.booked_at,1,10))-julianday(?7)),t.id LIMIT 10`,
      addDays(f.date, -WINDOW_BEFORE),
      addDays(f.date, WINDOW_AFTER),
      f.currency,
      Math.abs(f.amountMinor),
      vs,
      f.date,
    )
    .all<{
      id: string;
      bookedAt: string;
      amountMinor: number;
      currency: string;
      counterpartyName: string | null;
    }>();
  return rows.results;
}

/** Ruční výběr pohybu téže rodiny bez aktivního dokladu, nezávisle na uložených kandidátech. */
export async function selectableTransactions(
  scope: TenantScope,
  args: { from: string; to: string; search?: string | undefined },
) {
  requireMatchReader(scope);
  if (!calendarDate(args.from) || !calendarDate(args.to) || args.from > args.to)
    throw new ToolError('Neplatné období. Použijte skutečné datum YYYY-MM-DD.');
  const rows = await scope
    .prepare(
      `SELECT t.id,substr(t.booked_at,1,10) AS bookedAt,t.amount AS amountMinor,t.currency,t.vs,
        CASE WHEN length(t.counterparty_name)<=1000 THEN t.counterparty_name END AS counterpartyName
       FROM transactions t WHERE t.tenant_id=?1 AND t.booked_at>=?2 AND substr(t.booked_at,1,10)<=?3
        AND (?4 IS NULL OR instr(lower(coalesce(t.counterparty_name,'')),lower(?4))>0 OR t.vs=?4)
        AND NOT EXISTS(SELECT 1 FROM document_links l WHERE l.tenant_id=t.tenant_id AND l.transaction_id=t.id AND l.active=1)
       ORDER BY t.booked_at DESC,t.id LIMIT 51`,
      args.from,
      args.to,
      args.search?.trim().slice(0, 100) || null,
    )
    .all<{
      id: string;
      bookedAt: string;
      amountMinor: number;
      currency: string;
      vs: string | null;
      counterpartyName: string | null;
    }>();
  return { items: rows.results.slice(0, 50), truncated: rows.results.length > 50 };
}
