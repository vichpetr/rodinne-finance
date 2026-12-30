import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate } from 'node:timers';
import vm from 'node:vm';
import { CHANGE_SET_VIEW_HTML, CHANGE_SET_VIEW_JS } from '../apps/web/src/mcp/change-set-view.ts';

/** Nejmenší DOM, který náhled potřebuje; innerHTML záměrně chybí. */
class Node {
  constructor(tag) {
    this.tag = tag;
    this.children = [];
    this.listeners = {};
    this.dataset = {};
    this.own = '';
  }
  set textContent(value) {
    this.own = String(value);
    this.children = [];
  }
  get textContent() {
    return (
      this.own + this.children.map((c) => (typeof c === 'string' ? c : c.textContent)).join('')
    );
  }
  append(...nodes) {
    this.children.push(...nodes);
  }
  replaceChildren(...nodes) {
    this.own = '';
    this.children = nodes;
  }
  setAttribute() {}
  addEventListener(name, fn) {
    this.listeners[name] = fn;
  }
  getBoundingClientRect() {
    return { height: 100 };
  }
  querySelectorAll(tag) {
    return this.children.flatMap((c) =>
      typeof c === 'string' ? [] : [...(c.tag === tag ? [c] : []), ...c.querySelectorAll(tag)],
    );
  }
}

const op = (n, extra = {}) => ({
  entity: 'transactions',
  id: `tx${n}`,
  before: { category_id: 'c1', type: 'expense' },
  after: { category_id: 'c2', type: 'expense' },
  context: {
    booked_at: '2026-03-01',
    amount: -1234567,
    currency: 'CZK',
    counterparty_name: 'Testovací obchod',
  },
  ...extra,
});
const changeSet = (operations, extra = {}) => ({
  id: 'set-1',
  policy: 'mcp_classification_v1',
  status: 'proposed',
  reason: 'Syntetická oprava',
  operationCount: operations.length,
  references: [
    { entity: 'categories', id: 'c1', name: 'Ostatní' },
    { entity: 'categories', id: 'c2', name: 'Knihy' },
  ],
  splitPayments: [],
  operations,
  ...extra,
});

/** Spustí náhled proti falešnému klientovi a serveru; vrací nástroje pro test. */
async function open(set, { args = { changeSetId: 'set-1' }, capabilities, tool } = {}) {
  const root = new Node('main');
  const calls = [];
  const contexts = [];
  let listener;
  const settle = async () => {
    for (let i = 0; i < 30; i++) await new Promise((r) => setImmediate(r));
  };
  const page = (limit, offset) => {
    const items = set.operations.slice(offset, offset + limit);
    const hasMore = offset + limit < set.operations.length;
    return { ...set, operations: { items, hasMore, nextOffset: hasMore ? offset + limit : null } };
  };
  const ok = (value) => ({ content: [{ type: 'text', text: JSON.stringify(value) }] });
  const fail = (text) => ({ isError: true, content: [{ type: 'text', text }] });
  const parent = {};
  const send = (data, source = parent) => listener({ source, data: { jsonrpc: '2.0', ...data } });
  parent.postMessage = (message) => {
    const reply = (result) => Promise.resolve().then(() => send({ id: message.id, result }));
    if (message.method === 'ui/initialize')
      reply({
        hostCapabilities: capabilities ?? { serverTools: {}, updateModelContext: {} },
        hostContext: { theme: 'dark' },
      });
    else if (message.method === 'ui/update-model-context') {
      contexts.push(message.params.content[0].text);
      reply({});
    } else if (message.method === 'tools/call') {
      const { name, arguments: input } = message.params;
      calls.push({ name, input });
      reply(
        tool?.(name, input, { ok, fail, page }) ??
          (name === 'get_change_set' ? ok(page(input.limit, input.offset)) : ok({ id: set.id })),
      );
    }
  };
  const documentElement = new Node('html');
  vm.runInNewContext(CHANGE_SET_VIEW_JS, {
    window: { parent, addEventListener: (_name, fn) => (listener = fn) },
    document: {
      documentElement,
      getElementById: () => root,
      createElement: (tag) => new Node(tag),
    },
    ResizeObserver: class {
      observe() {}
    },
  });
  await settle();
  send({ method: 'ui/notifications/tool-input', params: { arguments: args } });
  send({ method: 'ui/notifications/tool-result', params: ok(page(1, 0)) });
  await settle();
  const buttons = () => root.querySelectorAll('button').map((b) => b.textContent);
  return {
    root,
    calls,
    contexts,
    buttons,
    documentElement,
    send,
    settle,
    async click(text) {
      const target = root.querySelectorAll('button').find((b) => b.textContent === text);
      assert.ok(target, `tlačítko „${text}“ mezi: ${buttons().join(', ')}`);
      target.listeners.click();
      await settle();
    },
  };
}

const names = (view) => view.calls.map((c) => c.name);

test('ukáže před → po se jmény a částkou, beze změny pole vynechá', async () => {
  const view = await open(changeSet([op(1)]));
  assert.match(view.root.textContent, /1\. 3\. 2026 · Testovací obchod · −12\u00a0345,67\u00a0CZK/);
  assert.match(view.root.textContent, /KategorieOstatní → Knihy/);
  assert.doesNotMatch(view.root.textContent, /Typ/);
  assert.equal(view.documentElement.dataset.theme, 'dark');
});

test('schválí až druhým kliknutím, právě jednou a se stejnou domácností', async () => {
  const view = await open(changeSet([op(1), op(2)]), {
    args: { changeSetId: 'set-1', householdId: 't1' },
  });
  await view.click('Schválit');
  assert.ok(!names(view).includes('apply_changes'));
  await view.click('Zpět');
  await view.click('Schválit');
  await view.click('Opravdu provést 2 změny');
  const applied = view.calls.filter((c) => c.name === 'apply_changes');
  assert.deepEqual(JSON.parse(JSON.stringify(applied)), [
    { name: 'apply_changes', input: { householdId: 't1', changeSetId: 'set-1' } },
  ]);
  assert.deepEqual(view.buttons(), []);
  assert.match(view.root.textContent, /Změny jsou provedené/);
  assert.match(view.contexts[0], /set-1 schválil/);
});

test('odmítnutí volá jen reject_changes', async () => {
  const view = await open(changeSet([op(1)]));
  await view.click('Odmítnout');
  await view.click('Opravdu odmítnout');
  assert.deepEqual(
    names(view).filter((n) => n !== 'get_change_set'),
    ['reject_changes'],
  );
});

test('velkou sadu načte celou i s menší stránkou, teprve pak nabídne schválení', async () => {
  const set = changeSet(Array.from({ length: 60 }, (_, i) => op(i)));
  const view = await open(set, {
    tool: (name, input, { fail }) =>
      name === 'get_change_set' && input.limit > 25 ? fail('Výstup je příliš velký.') : undefined,
  });
  assert.equal(view.root.querySelectorAll('section').length, 60);
  assert.ok(view.buttons().includes('Schválit'));
});

test('neúplnou sadu nejde schválit', async () => {
  const view = await open(changeSet([op(1)], { operationCount: 2 }));
  assert.deepEqual(view.buttons(), []);
  assert.match(view.root.textContent, /Zobrazeno 1 z 2/);
});

test('jiné politiky, neznámé záznamy, rozhodnuté sady a klient bez volání nástrojů nemají tlačítka', async () => {
  for (const [set, options] of [
    [changeSet([op(1)], { policy: 'mcp_investments_v1' })],
    [changeSet([op(1, { entity: 'neco_noveho' })])],
    [changeSet([op(1)], { status: 'applied' })],
    [changeSet([op(1)]), { capabilities: {} }],
  ])
    assert.deepEqual((await open(set, options)).buttons(), []);
});

test('chyba schválení se ukáže a stav se znovu načte ze serveru', async () => {
  const set = changeSet([op(1)]);
  const view = await open(set, {
    tool: (name, _input, { fail }) => {
      if (name !== 'apply_changes') return undefined;
      set.status = 'rejected';
      return fail('Sada už není v očekávaném stavu.');
    },
  });
  await view.click('Schválit');
  await view.click('Opravdu provést 1 změnu');
  assert.match(view.root.textContent, /Sada už není v očekávaném stavu/);
  assert.match(view.root.textContent, /Odmítnuto/);
  assert.deepEqual(view.buttons(), []);
  assert.deepEqual(view.contexts, []);
});

test('zprávy z jiného okna ignoruje', async () => {
  const view = await open(changeSet([op(1)]));
  const before = view.root.textContent;
  view.send({ method: 'ui/notifications/tool-result', params: { isError: true, content: [] } }, {});
  await view.settle();
  assert.equal(view.root.textContent, before);
});

test('HTML nevkládá texty jako kód a nesahá na síť ani úložiště', () => {
  assert.doesNotMatch(
    CHANGE_SET_VIEW_HTML,
    /innerHTML|insertAdjacentHTML|document\.write|eval\(|fetch\(|XMLHttpRequest|localStorage|sessionStorage|https?:\/\//,
  );
});
