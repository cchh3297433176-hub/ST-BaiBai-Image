import { readFileSync } from 'node:fs';
import * as Vue from 'vue';
import { createRenderer, nextTick, reactive, h } from 'vue';
import { compileScript, compileTemplate, parse } from 'vue/compiler-sfc';
import { describe, expect, it, vi } from 'vitest';
import AppearanceAssist, { type AppearanceDraft } from './AppearanceAssist.vue';

vi.mock('@/components/Icon.vue', () => ({ default: () => null }));
vi.mock('@/components/BbiTextarea.vue', () => ({
  default: {
    props: ['modelValue'],
    emits: ['update:modelValue'],
    setup: (_: object, { emit }: { emit: (event: string, value: string) => void }) =>
      () => h('textarea', { onSyntheticInput: (value: string) => emit('update:modelValue', value) }),
  },
}));
vi.mock('vue', async importOriginal => {
  const vue = await importOriginal<typeof import('vue')>();
  return { ...vue, vModelCheckbox: { mounted: (el: { props: Record<string, unknown> }, binding: { value: boolean }) => { el.props.checked = binding.value; } } };
});
const url = new URL('./AppearanceAssist.vue', import.meta.url);
const { descriptor } = parse(readFileSync(url, 'utf8'));
const result = compileTemplate({
  source: descriptor.template!.content, filename: url.pathname, id: 'appearance-test',
  compilerOptions: { mode: 'function', bindingMetadata: compileScript(descriptor, { id: 'appearance-test' }).bindings },
});
if (result.errors.length) throw new Error(result.errors.join('\n'));
const ClientPanel = { ...AppearanceAssist, render: new Function('Vue', result.code)(Vue) };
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

const flush = async () => { await new Promise(resolve => setImmediate(resolve)); await nextTick(); };
const click = async (n: Node) => { n.props.onClick(); await flush(); };
const makeDraft = (): AppearanceDraft => ({ name: '合成角色', fields: {
  fandom: '', sex: '1boy', hair: 'black hair', eyes: 'brown eyes', skin: 'yellow skin', body: '', extra: '', outfit: '',
}, raw: '', nl: '' });
function setup(generate = vi.fn(async (before: AppearanceDraft) => ({ ...before, fields: { ...before.fields, skin: 'warm tan skin' } }))) {
  const root = node('root');
  const props = reactive({ draft: makeDraft(), scopeToken: 'chat1', constraints: '' });
  const apply = vi.fn();
  const app = renderer.createApp({ setup: () => () => h(ClientPanel as Vue.Component, { ...props, generate, onApply: apply }) });
  app.provide(Vue.ssrContextKey, {});
  app.mount(root);
  const input = async (value: string) => { findAll(root, t => t.tag === 'textarea')[0]!.props.onSyntheticInput(value); await flush(); };
  return { root, props, apply, input, app, generate };
}
describe('appearance assist', () => {
  it('requests a targeted preview; adopting, not generating, emits the draft', async () => {
    const ui = setup();
    await click(button(ui.root, '用 AI 改外貌'));
    await ui.input('自然的暖调小麦色');
    await click(button(ui.root, '生成预览'));
    expect(ui.generate.mock.calls).toHaveLength(1);
    expect(ui.generate.mock.calls[0]?.[0].fields.skin).toBe('yellow skin');
    expect(text(ui.root)).toContain('warm tan skin');
    expect(ui.apply).not.toHaveBeenCalled();
    await click(button(ui.root, '采用到草稿'));
    expect(ui.apply.mock.calls[0]?.[0].fields.skin).toBe('warm tan skin');
    expect(ui.props.draft.fields.skin).toBe('yellow skin');
    ui.app.unmount();
  });
  it('cancels a pending preview on chat switch and never adopts the stale response', async () => {
    let resolve!: (draft: AppearanceDraft) => void;
    const generate = vi.fn(async (_before: AppearanceDraft) => new Promise<AppearanceDraft>(done => { resolve = done; }));
    const ui = setup(generate);
    await click(button(ui.root, '用 AI 改外貌'));
    await ui.input('合成修改');
    await click(button(ui.root, '生成预览'));
    const signal = (generate.mock.calls[0] as unknown[])[4] as AbortSignal;
    ui.props.scopeToken = 'chat2';
    await flush();
    expect(signal.aborted).toBe(true);
    resolve(makeDraft());
    await flush();
    expect(button(ui.root, '采用到草稿')).toBeUndefined();
    expect(ui.apply).not.toHaveBeenCalled();
    ui.app.unmount();
  });
  it('discard stale preview if the editable appearance changes', async () => {
    const ui = setup();
    await click(button(ui.root, '用 AI 改外貌'));
    await ui.input('合成修改');
    await click(button(ui.root, '生成预览'));
    ui.props.draft.fields.hair = 'silver hair';
    await flush();
    await click(button(ui.root, '采用到草稿'));
    expect(ui.apply).not.toHaveBeenCalled();
    expect(text(ui.root)).toContain('草稿已变化');
    ui.app.unmount();
  });
  it('shows a retryable error and sends full regeneration only when selected', async () => {
    const generate = vi.fn(async (before: AppearanceDraft) => ({ ...before, fields: { ...before.fields, hair: 'short silver hair' } }));
    generate.mockRejectedValueOnce(new Error('合成请求失败'));
    const ui = setup(generate);
    await click(button(ui.root, '用 AI 改外貌'));
    await ui.input('合成完整重写');
    await click(button(ui.root, '完整重生成'));
    await click(button(ui.root, '生成预览'));
    expect((generate.mock.calls[0] as unknown[])[2]).toBe('regenerate');
    expect(text(ui.root)).toContain('合成请求失败');
    expect(ui.apply).not.toHaveBeenCalled();
    await click(button(ui.root, '生成预览'));
    expect(text(ui.root)).toContain('short silver hair');
    await click(button(ui.root, '取消预览'));
    expect(button(ui.root, '采用到草稿')).toBeUndefined();
    ui.app.unmount();
  });
});
