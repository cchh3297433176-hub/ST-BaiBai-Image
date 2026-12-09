import { readFileSync } from 'node:fs';
import * as Vue from 'vue';
import { createRenderer, nextTick, ssrContextKey } from 'vue';
import { compileScript, compileTemplate, parse } from 'vue/compiler-sfc';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import DrawingWorldBooks from '@/components/DrawingWorldBooks.vue';
import { listDrawingWorldBooks, loadDrawingWorldBookEntries } from '@/autoTag/context';
import { settings } from '@/state/settings';

vi.mock('@/autoTag/context', () => ({ listDrawingWorldBooks: vi.fn(), loadDrawingWorldBookEntries: vi.fn() }));
vi.mock('@/state/settings', async () => {
  const { reactive } = await import('vue');
  return { settings: reactive({ autoTag: {
    contextSources: { chat: true, horae: true, worldBooks: false },
    worldBookSelection: {},
  } }) };
});
vi.mock('@/components/Collapsible.vue', () => ({
  default: { props: ['title', 'open'], setup: (_: object, { slots }: { slots: Vue.Slots }) => () => slots.default?.() },
}));
vi.mock('@/components/ModalMask.vue', () => ({
  default: { props: ['open'], emits: ['close'], setup: (props: { open: boolean }, { slots }: { slots: Vue.Slots }) => () => props.open ? slots.default?.() : null },
}));
vi.mock('@/components/Icon.vue', () => ({ default: () => null }));
vi.mock('vue', async importOriginal => {
  const vue = await importOriginal<typeof import('vue')>();
  return { ...vue, vModelText: {}, vModelCheckbox: {} };
});

const url = new URL('../../components/DrawingWorldBooks.vue', import.meta.url);
const { descriptor } = parse(readFileSync(url, 'utf8'));
const result = compileTemplate({
  source: descriptor.template!.content, filename: url.pathname, id: 'drawing-worldbook-test',
  compilerOptions: { mode: 'function', bindingMetadata: compileScript(descriptor, { id: 'drawing-worldbook-test' }).bindings },
});
if (result.errors.length) throw new Error(result.errors.join('\n'));
const ClientPanel = { ...DrawingWorldBooks, render: new Function('Vue', result.code)(Vue) };

interface Node {
  tag: string; text: string; props: Record<string, any>; children: Node[]; parent: Node | null;
}
const node = (tag: string, text = ''): Node => ({ tag, text, props: {}, children: [], parent: null });
const unlink = (n: Node) => {
  if (!n.parent) return;
  n.parent.children.splice(n.parent.children.indexOf(n), 1);
  n.parent = null;
};
const insert = (n: Node, parent: Node, before?: Node | null) => {
  unlink(n);
  parent.children.splice(before ? parent.children.indexOf(before) : parent.children.length, 0, n);
  n.parent = parent;
};
const renderer = createRenderer<Node, Node>({
  createElement: tag => node(tag), createText: text => node('#text', text),
  createComment: () => node('#comment'),
  setText: (n, text) => { n.text = text; },
  setElementText: (n, text) => { n.text = text; n.children = []; },
  insert, remove: unlink, parentNode: n => n.parent,
  nextSibling: n => n.parent?.children[n.parent.children.indexOf(n) + 1] ?? null,
  patchProp: (n, key, _, value) => { n.props[key] = value; },
  insertStaticContent: (s, parent, anchor) => {
    const n = node('#static', s); insert(n, parent, anchor); return [n, n];
  },
});
const findAll = (n: Node, test: (t: Node) => boolean): Node[] =>
  [...(test(n) ? [n] : []), ...n.children.flatMap(child => findAll(child, test))];
const text = (n: Node): string => n.text + n.children.map(text).join('');
const button = (n: Node, label: string) => findAll(n, t => t.tag === 'button' && text(t).includes(label))[0]!;
const className = (n: Node, name: string) => String(n.props.class).split(' ').includes(name);
const flush = async () => { await new Promise(resolve => setImmediate(resolve)); await nextTick(); };
const click = async (n: Node) => { n.props.onClick(); await flush(); };
const model = async (n: Node, value: unknown) => { n.props['onUpdate:modelValue'](value); await flush(); };
const mark = (suffix: string) => suffix.repeat(64);
const old = { uid: '1', label: '词条一 · 合成备注A', identity: mark('a') };
const later = { uid: '2', label: '新增词条 · 合成备注B', identity: mark('b') };
let app: ReturnType<typeof renderer.createApp> | undefined;

beforeEach(() => {
  settings.autoTag.worldBookSelection = {};
  settings.autoTag.contextSources = { chat: true, horae: true, worldBooks: false };
  vi.mocked(listDrawingWorldBooks).mockResolvedValue([
    { name: '可选世界书', isPrimary: false }, { name: '主世界书', isPrimary: true },
  ]);
  vi.mocked(loadDrawingWorldBookEntries).mockImplementation(async n => n === '可选世界书' ? [old] : []);
});
afterEach(() => { app?.unmount(); vi.clearAllMocks(); app = undefined; });
async function mount() {
  const root = node('root'); app = renderer.createApp(ClientPanel);
  app.provide(ssrContextKey, {}); app.mount(root);
  await click(button(root, '编辑白名单'));
  return root;
}

describe('drawing worldbook allowlist UI', () => {
  it('loads lazily, hides the primary book until requested, and finds an entry remark', async () => {
    const root = await mount();
    expect(loadDrawingWorldBookEntries).not.toHaveBeenCalled();
    expect(findAll(root, n => className(n, 'wbs-toggle')).map(text)).toEqual(['可选世界书']);
    const primaryToggle = findAll(root, n => n.tag === 'label' && text(n).includes('显示主世界书'))[0]!;
    await model(findAll(primaryToggle, n => n.tag === 'input')[0]!, true);
    expect(findAll(root, n => className(n, 'wbs-toggle')).map(text)).toContain('主世界书主世界书');
    const query = findAll(root, n => n.props['aria-label'] === '搜索世界书或条目')[0]!;
    await model(query, '合成备注A');
    await new Promise(resolve => setTimeout(resolve, 320)); await flush();
    expect(findAll(root, n => className(n, 'wbs-entry')).map(text)).toEqual([old.label]);
    expect(settings.autoTag.contextSources.worldBooks).toBe(false);
  });

  it('records only existing items, retains choices while disabled, and clears without changing the switch', async () => {
    const root = await mount();
    await click(button(root, '选整本'));
    expect(settings.autoTag.worldBookSelection).toEqual({ 可选世界书: { '1': old.identity } });
    expect(settings.autoTag.contextSources.worldBooks).toBe(false);
    await click(button(root, '完成'));
    vi.mocked(loadDrawingWorldBookEntries).mockResolvedValue([old, later]);
    await click(button(root, '编辑白名单'));
    await click(button(root, '可选世界书'));
    const rows = findAll(root, n => className(n, 'wbs-entry'));
    expect(findAll(rows[0]!, n => n.tag === 'input')[0]!.props.checked).toBe(true);
    expect(findAll(rows[1]!, n => n.tag === 'input')[0]!.props.checked).toBe(false);
    await click(button(root, '清空选择'));
    expect(settings.autoTag.worldBookSelection).toEqual({});
    expect(settings.autoTag.contextSources.worldBooks).toBe(false);
  });
});
