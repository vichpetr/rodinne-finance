import { afterEach, describe, expect, it, vi } from 'vitest';
import { SAVE_MODEL } from '../src/transaction-script';
import { APPLY_FIELDS, TOAST_TIMER } from '../src/ui-script';
import type { SaveInput, SaveSnapshot } from '../src/transaction-save';

const base: SaveSnapshot = {
  category_id: null,
  person_id: null,
  type: null,
  classified_by: null,
  rule_id: null,
  recurrence: null,
};
type State = {
  acknowledged: number;
  confirmed: SaveSnapshot;
  desired: { category_id: string | null; person_id: string | null };
  pending: boolean;
  running: boolean;
  error: string | null;
  reload: boolean;
};
type Model = {
  choose: (desired: State['desired']) => void;
  flush: () => void;
  retry: () => void;
  state: () => State;
};
const create = new Function('return ' + SAVE_MODEL)() as (
  initial: SaveSnapshot,
  send: (input: SaveInput) => Promise<{ saved: SaveSnapshot; current: SaveSnapshot }>,
  changed: (s: State) => void,
  clock: unknown,
  id: () => string,
  userId: string,
) => Model;
const makeTimer = new Function('return ' + TOAST_TIMER)() as (
  remove: () => void,
  clock: unknown,
  duration: number | null,
) => { pause: (key: string) => void; resume: (key: string) => void; close: () => void };
const clock = {
  now: () => Date.now(),
  setTimeout: (fn: () => void, n: number) => setTimeout(fn, n),
  clearTimeout: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
};
function harness() {
  const pending: {
    body: SaveInput;
    resolve: (value: { saved: SaveSnapshot; current: SaveSnapshot }) => void;
    reject: (error: Error) => void;
  }[] = [];
  const states: State[] = [];
  let id = 0;
  const model = create(
    base,
    (body) => new Promise((resolve, reject) => pending.push({ body, resolve, reject })),
    (s) => states.push(s),
    clock,
    () => String(++id),
    'owner',
  );
  const ack = async (
    i: number,
    saved = { ...pending[i]!.body.base, ...pending[i]!.body.patch },
  ) => {
    pending[i]!.resolve({ saved, current: saved });
    await vi.advanceTimersByTimeAsync(0);
  };
  return { model, pending, states, ack };
}
afterEach(() => vi.useRealTimers());
describe('autosave queues', () => {
  it('settles rapid choices, no-op has no request, latest A→B→A wins', async () => {
    vi.useFakeTimers();
    const h = harness();
    h.model.choose({ category_id: null, person_id: null });
    await vi.advanceTimersByTimeAsync(300);
    expect(h.pending).toHaveLength(0);
    h.model.choose({ category_id: 'food', person_id: null });
    await vi.advanceTimersByTimeAsync(100);
    h.model.choose({ category_id: 'other', person_id: null });
    await vi.advanceTimersByTimeAsync(300);
    expect(h.pending).toHaveLength(1);
    expect(h.pending[0]!.body.patch).toEqual({ category_id: 'other' });
    h.model.choose({ category_id: null, person_id: null });
    expect(h.model.state().desired.category_id).toBeNull();
    await h.ack(0);
    expect(h.pending).toHaveLength(2);
    expect(h.pending[1]!.body.base.category_id).toBe('other');
    expect(h.pending[1]!.body.patch).toEqual({ category_id: null });
    await h.ack(1);
    expect(h.model.state()).toMatchObject({
      pending: false,
      error: null,
      confirmed: { category_id: null },
    });
  });
  it('cancelled unsent choice has no acknowledgement or success eligibility', async () => {
    vi.useFakeTimers();
    const h = harness();
    h.model.choose({ category_id: 'food', person_id: null });
    h.model.choose({ category_id: null, person_id: null });
    await vi.advanceTimersByTimeAsync(300);
    expect(h.pending).toHaveLength(0);
    expect(h.model.state()).toMatchObject({ pending: false, acknowledged: 0 });
    h.model.choose({ category_id: 'food', person_id: null });
    await vi.advanceTimersByTimeAsync(300);
    await h.ack(0);
    expect(h.model.state()).toMatchObject({ pending: false, acknowledged: 1 });
  });
  it('keeps rows independent under reverse response order and preserves newer selections', async () => {
    vi.useFakeTimers();
    const a = harness(),
      b = harness();
    a.model.choose({ category_id: 'food', person_id: null });
    b.model.choose({ category_id: null, person_id: 'p1' });
    await vi.advanceTimersByTimeAsync(300);
    a.model.choose({ category_id: 'other', person_id: null });
    await b.ack(0);
    expect(b.model.state().pending).toBe(false);
    expect(a.model.state().running).toBe(true);
    await a.ack(0);
    expect(a.model.state().desired.category_id).toBe('other');
    expect(a.pending).toHaveLength(2);
    await a.ack(1);
    expect(a.model.state().confirmed.category_id).toBe('other');
  });
  it('resolves original ambiguous request before sending a newer selection', async () => {
    vi.useFakeTimers();
    const h = harness();
    h.model.choose({ category_id: 'food', person_id: null });
    await vi.advanceTimersByTimeAsync(300);
    h.model.choose({ category_id: 'other', person_id: null });
    h.pending[0]!.reject(new Error('Spojení'));
    await vi.advanceTimersByTimeAsync(0);
    expect(h.model.state().error).toBe('Spojení');
    h.model.retry();
    expect(h.pending[1]!.body).toEqual(h.pending[0]!.body);
    await h.ack(1);
    expect(h.pending[2]!.body.patch).toEqual({ category_id: 'other' });
    expect(h.pending[2]!.body.requestId).not.toBe(h.pending[0]!.body.requestId);
  });
  it('receipt after undo enters review and cannot automatically enqueue desired under new ID', async () => {
    vi.useFakeTimers();
    const h = harness();
    h.model.choose({ category_id: 'food', person_id: null });
    await vi.advanceTimersByTimeAsync(300);
    h.pending[0]!.resolve({ saved: { ...base, category_id: 'food' }, current: base });
    await vi.advanceTimersByTimeAsync(0);
    expect(h.model.state()).toMatchObject({ reload: true, pending: true });
    h.model.retry();
    h.model.choose({ category_id: 'other', person_id: null });
    await vi.advanceTimersByTimeAsync(1000);
    expect(h.pending).toHaveLength(1);
  });
  it('explicit definite rejection retains input, retry can send a corrected choice', async () => {
    vi.useFakeTimers();
    const h = harness();
    h.model.choose({ category_id: 'food', person_id: null });
    h.model.flush();
    h.pending[0]!.reject(Object.assign(new Error('Neplatná kategorie'), { definite: true }));
    await vi.advanceTimersByTimeAsync(0);
    h.model.choose({ category_id: 'other', person_id: null });
    h.model.retry();
    expect(h.pending[1]!.body.patch).toEqual({ category_id: 'other' });
    expect(h.model.state().desired.category_id).toBe('other');
  });
});
describe('toast lifetime', () => {
  it('uses the given duration and pauses until hover AND focus both leave', async () => {
    vi.useFakeTimers();
    const remove = vi.fn();
    const timer = makeTimer(remove, clock, 5000);
    await vi.advanceTimersByTimeAsync(1000);
    timer.pause('hover');
    timer.pause('focus');
    await vi.advanceTimersByTimeAsync(10000);
    timer.resume('hover');
    await vi.advanceTimersByTimeAsync(10000);
    expect(remove).not.toHaveBeenCalled();
    timer.resume('focus');
    await vi.advanceTimersByTimeAsync(3999);
    expect(remove).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(remove).toHaveBeenCalledOnce();
  });
  it('error stays until explicit dismissal', async () => {
    vi.useFakeTimers();
    const remove = vi.fn();
    const timer = makeTimer(remove, clock, null);
    await vi.advanceTimersByTimeAsync(60000);
    expect(remove).not.toHaveBeenCalled();
    timer.close();
    expect(remove).toHaveBeenCalledOnce();
  });
});

describe('applyFields po autosave', () => {
  const applyFields = new Function('return ' + APPLY_FIELDS)() as (
    form: unknown,
    fields: unknown,
    root: unknown,
  ) => void;
  type Input = { name: string; value: string; key: string | null };
  const input = (name: string, value: string, key: string | null = null): Input => ({
    name,
    value,
    key,
  });
  const node = (inputs: Input[]) =>
    inputs.map((i) =>
      Object.assign(i, { getAttribute: (a: string) => (a === 'data-state-key' ? i.key : null) }),
    );
  const scope = (inputs: Input[]) => ({
    querySelectorAll: (selector: string) =>
      node(inputs).filter((i) => !selector.includes('data-state-key') || i.key !== null),
  });

  it('obnoví stav ve všech formulářích téhož záznamu a nic jiného', () => {
    const edit = input('stav', 'old', 'hotovost:a');
    const other = input('note', 'x');
    const link = input('stav', 'old', 'hotovost:a');
    const remove = input('stav', 'old', 'hotovost:a');
    const foreign = input('stav', 'old', 'hotovost:b');
    applyFields(
      scope([edit, other]),
      { stav: 'new', note: 5 },
      scope([edit, other, link, remove, foreign]),
    );
    expect([edit.value, link.value, remove.value, foreign.value, other.value]).toEqual([
      'new',
      'new',
      'new',
      'old',
      'x',
    ]);
    applyFields(scope([edit]), undefined, scope([edit]));
    expect(edit.value).toBe('new');
  });
});
describe('tag autosave model', () => {
  it('compares tag sets by value and sends only a real change', async () => {
    vi.useFakeTimers();
    const sent: { base: unknown; patch: unknown }[] = [];
    const model = (
      create as unknown as (...args: unknown[]) => {
        choose: (d: unknown) => void;
        state: () => { pending: boolean; confirmed: unknown };
      }
    )(
      { tag_ids: ['a'] },
      (body: { base: unknown; patch: unknown }) => {
        sent.push(body);
        return Promise.resolve({ saved: body.patch, current: body.patch });
      },
      () => {},
      clock,
      () => 'k',
      'owner',
      ['tag_ids'],
    );
    model.choose({ tag_ids: ['a'] });
    await vi.advanceTimersByTimeAsync(300);
    expect(sent).toHaveLength(0);
    model.choose({ tag_ids: ['a', 'b'] });
    await vi.advanceTimersByTimeAsync(300);
    expect(sent).toEqual([
      { requestId: 'k', userId: 'owner', base: { tag_ids: ['a'] }, patch: { tag_ids: ['a', 'b'] } },
    ]);
    expect(model.state()).toMatchObject({ pending: false, confirmed: { tag_ids: ['a', 'b'] } });
  });
});
