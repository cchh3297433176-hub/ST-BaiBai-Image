<script setup lang="ts">
import Collapsible from '@/components/Collapsible.vue';
import Icon from '@/components/Icon.vue';
import ModalMask from '@/components/ModalMask.vue';
import { listDrawingWorldBooks, loadDrawingWorldBookEntries } from '@/autoTag/context';
import { settings } from '@/state/settings';
import { computed, onBeforeUnmount, ref, shallowRef, watch } from 'vue';

type Book = Awaited<ReturnType<typeof listDrawingWorldBooks>>[number];
type Entry = Awaited<ReturnType<typeof loadDrawingWorldBookEntries>>[number];

const open = ref(false);
const books = ref<Book[]>([]);
const listBusy = ref(false);
const error = ref(false);
const query = ref('');
const showPrimary = ref(false);
const onlySelected = ref(false);
const expanded = shallowRef(new Set<string>());
const searchCollapsed = shallowRef(new Set<string>());
const entries = shallowRef(new Map<string, Entry[]>());
const loading = shallowRef(new Set<string>());
const errors = shallowRef(new Set<string>());
let pending = new Map<string, Promise<Entry[] | undefined>>();
let session = 0;
let searchEpoch = 0;
let clearEpoch = 0;
let searchTimer: ReturnType<typeof setTimeout> | undefined;

const selections = computed(() => settings.autoTag.worldBookSelection);
const stats = computed(() => {
  const present = Object.values(selections.value).map(Object.keys).filter(group => group.length);
  return { books: present.length, entries: present.reduce((sum, group) => sum + group.length, 0) };
});
function inSelection(name: string): Record<string, string> {
  return Object.prototype.hasOwnProperty.call(selections.value, name) ? selections.value[name] ?? {} : {};
}
function hasSelection(name: string): boolean { return !!Object.keys(inSelection(name)).length; }
function selected(name: string, entry: Entry): boolean {
  const stored = inSelection(name);
  return Object.prototype.hasOwnProperty.call(stored, entry.uid) && stored[entry.uid] === entry.identity;
}
function replace(name: string, values: [string, string][]) {
  const others = Object.entries(selections.value).filter(([book]) => book !== name);
  if (values.length) others.push([name, Object.fromEntries(values)]);
  settings.autoTag.worldBookSelection = Object.fromEntries(others);
}
function toggleEntry(name: string, entry: Entry) {
  const wasSelected = selected(name, entry);
  const values = Object.entries(inSelection(name)).filter(([uid]) => uid !== entry.uid);
  if (!wasSelected) values.push([entry.uid, entry.identity]);
  replace(name, values);
}
function wholeSelected(name: string): boolean {
  const rows = entries.value.get(name);
  return !!rows?.length && rows.every(entry => selected(name, entry));
}
async function toggleWhole(name: string) {
  const stamp = session;
  const clearStamp = clearEpoch;
  if (wholeSelected(name)) { replace(name, []); return; }
  const loaded = await load(name);
  if (session !== stamp || clearEpoch !== clearStamp || !open.value || !loaded?.length) return;
  // Captures only entries in the book now. New or changed entries need fresh approval.
  replace(name, loaded.map(entry => [entry.uid, entry.identity]));
}
function updatedSet(set: Set<string>, name: string, enabled: boolean): Set<string> {
  const next = new Set(set);
  if (enabled) next.add(name); else next.delete(name);
  return next;
}
function load(name: string): Promise<Entry[] | undefined> {
  if (entries.value.has(name)) return Promise.resolve(entries.value.get(name));
  const running = pending.get(name);
  if (running) return running;
  const stamp = session;
  loading.value = updatedSet(loading.value, name, true);
  errors.value = updatedSet(errors.value, name, false);
  const request = Promise.resolve().then(() => loadDrawingWorldBookEntries(name)).then(result => {
    if (stamp === session) entries.value = new Map(entries.value).set(name, result);
    return stamp === session ? result : undefined;
  }).catch(() => {
    if (stamp === session) errors.value = updatedSet(errors.value, name, true);
    return undefined;
  }).finally(() => {
    if (stamp !== session) return;
    pending.delete(name);
    loading.value = updatedSet(loading.value, name, false);
  });
  pending.set(name, request);
  return request;
}
function isExpanded(name: string): boolean {
  return words.value.length ? !searchCollapsed.value.has(name) : expanded.value.has(name);
}
function toggleExpand(name: string) {
  const next = !isExpanded(name);
  if (words.value.length) searchCollapsed.value = updatedSet(searchCollapsed.value, name, !next);
  else expanded.value = updatedSet(expanded.value, name, next);
  if (next) void load(name);
}
const normalize = (value: string) => value.trim().toLocaleLowerCase();
const eligible = computed(() => books.value.filter(book => (showPrimary.value || !book.isPrimary)
  && (!onlySelected.value || hasSelection(book.name))));
const words = computed(() => normalize(query.value).split(/\s+/u).filter(Boolean));
function matches(value: string): boolean {
  const text = normalize(value);
  return words.value.every(word => text.includes(word));
}
const shownBooks = computed(() => eligible.value.filter(book => !words.value.length || matches(book.name)
  || entries.value.get(book.name)?.some(entry => matches(`${book.name} ${entry.label}`))));
function shownEntries(name: string): Entry[] {
  return (entries.value.get(name) ?? []).filter(entry => (!onlySelected.value || selected(name, entry))
    && (!words.value.length || matches(`${name} ${entry.label}`)));
}
const searchChecking = computed(() => !!words.value.length && eligible.value.some(book =>
  !entries.value.has(book.name) && !errors.value.has(book.name)));
function finish() {
  open.value = false;
  session++;
  searchEpoch++;
  clearTimeout(searchTimer);
  pending = new Map();
  // Do not retain book or entry metadata after closing.
  books.value = [];
  entries.value = new Map();
  loading.value = new Set();
  errors.value = new Set();
}
async function refreshList() {
  const stamp = session;
  listBusy.value = true;
  error.value = false;
  try {
    const listed = await listDrawingWorldBooks();
    if (stamp === session) {
      const known = new Map(listed.map(book => [book.name, book]));
      // Old entries may point to renamed/deleted books: keep them visible for removal
      // without attempting to load a name that does not exist on this source.
      for (const name of Object.keys(selections.value)) if (!known.has(name)) known.set(name, { name, isPrimary: false });
      books.value = [...known.values()].sort((a, b) => a.name.localeCompare(b.name, 'zh'));
    }
  } catch { if (stamp === session) error.value = true; }
  finally { if (stamp === session) listBusy.value = false; }
}
function begin() {
  query.value = '';
  showPrimary.value = false;
  onlySelected.value = false;
  expanded.value = new Set();
  open.value = true;
  void refreshList();
}
function clearChoices() {
  clearEpoch++;
  settings.autoTag.worldBookSelection = {};
}
watch(words, () => { searchCollapsed.value = new Set(); });
watch([open, words, eligible], () => {
  clearTimeout(searchTimer);
  const token = ++searchEpoch;
  if (!open.value || !words.value.length) return;
  const names = eligible.value.map(book => book.name);
  searchTimer = setTimeout(() => {
    let i = 0;
    const scan = async () => {
      while (token === searchEpoch && i < names.length) {
        const name = names[i++]!;
        if (!errors.value.has(name)) await load(name);
      }
    };
    void Promise.all([scan(), scan(), scan()]);
  }, 260);
}, { deep: false });
onBeforeUnmount(finish);
</script>

<template>
  <Collapsible title="绘图参考来源" :open="false">
    <label class="bbi-switch-row">
      <span class="bbi-field-label">聊天正文</span>
      <input v-model="settings.autoTag.contextSources.chat" type="checkbox" class="bbi-checkbox" />
    </label>
    <label class="bbi-switch-row">
      <span class="bbi-field-label">柏宝书角色描述</span>
      <input v-model="settings.autoTag.contextSources.horae" type="checkbox" class="bbi-checkbox" />
    </label>
    <label class="bbi-switch-row">
      <span class="bbi-field-label">发送白名单世界书</span>
      <input v-model="settings.autoTag.contextSources.worldBooks" type="checkbox" class="bbi-checkbox" />
    </label>
    <p class="bbi-field-hint">只影响绘图 Tag；关闭世界书不会清空选择。手动文生图仅用提示词。</p>
    <div class="wbs-controls wbs-summary">
      <span>已选 {{ stats.books }} 本 · {{ stats.entries }} 条</span>
      <button class="bbi-btn bbi-btn-primary bbi-btn-sm" type="button" @click="begin"><Icon name="edit" /> 编辑白名单</button>
    </div>
  </Collapsible>

  <ModalMask :open="open" @close="finish">
    <div class="bbi-modal wbs-modal" role="dialog" aria-modal="true" aria-label="绘图世界书白名单" @keydown.esc.stop="finish">
      <header class="bbi-modal-head">
        <span class="bbi-modal-title">绘图世界书白名单</span>
        <button type="button" class="bbi-btn bbi-btn-sm" aria-label="关闭白名单" @click="finish"><Icon name="close" /></button>
      </header>
      <input v-model="query" class="bbi-input" type="search" placeholder="搜索世界书名、条目名或备注" aria-label="搜索世界书或条目" spellcheck="false" />
      <div class="wbs-controls">
        <label><input v-model="showPrimary" class="bbi-checkbox" type="checkbox" /> 显示主世界书</label>
        <label><input v-model="onlySelected" class="bbi-checkbox" type="checkbox" /> 仅显示已选</label>
      </div>
      <p class="bbi-field-hint">整本选择只包含当下条目；新增条目默认不发送。</p>
      <p v-if="listBusy" class="bbi-field-hint" role="status">正在读取世界书…</p>
      <p v-else-if="error" class="bbi-field-hint" role="status">
        无法读取世界书。 <button class="bbi-btn bbi-btn-sm" type="button" @click="refreshList">重试</button>
      </p>
      <p v-else-if="!shownBooks.length && !searchChecking" class="bbi-field-hint">没有匹配的世界书或条目。</p>
      <p v-if="searchChecking && !listBusy" class="bbi-field-hint" role="status">正在检索条目名与备注…</p>
      <div class="wbs-books">
        <div v-for="book in shownBooks" :key="book.name" class="wbs-book">
          <div class="wbs-book-head">
            <button class="wbs-toggle" type="button" :aria-expanded="isExpanded(book.name)" @click="toggleExpand(book.name)">
              <Icon name="chevron" :class="{ 'wbs-folded': !isExpanded(book.name) }" />
              <span>{{ book.name }}</span><small v-if="book.isPrimary">主世界书</small>
            </button>
            <span v-if="hasSelection(book.name)" class="wbs-count">{{ Object.keys(inSelection(book.name)).length }} 条</span>
            <button v-if="hasSelection(book.name)" class="bbi-btn bbi-btn-sm" type="button" @click="replace(book.name, [])">取消整本</button>
            <button v-if="!wholeSelected(book.name)" class="bbi-btn bbi-btn-sm" type="button"
              :disabled="loading.has(book.name) || entries.get(book.name)?.length === 0"
              @click="toggleWhole(book.name)">选整本</button>
          </div>
          <p v-if="loading.has(book.name)" class="bbi-field-hint" role="status">正在读取条目…</p>
          <p v-else-if="errors.has(book.name)" class="bbi-field-hint" role="status">条目暂不可读取，可重试或取消选中。</p>
          <div v-if="isExpanded(book.name)" class="wbs-entries">
            <label v-for="entry in shownEntries(book.name)" :key="entry.uid" class="wbs-entry">
              <input class="bbi-checkbox" type="checkbox" :checked="selected(book.name, entry)" @change="toggleEntry(book.name, entry)" />
              <span>{{ entry.label }}</span>
            </label>
            <p v-if="entries.has(book.name) && !shownEntries(book.name).length" class="bbi-field-hint">没有符合当前筛选的条目。</p>
          </div>
        </div>
      </div>
      <p v-if="errors.size && !!words.length" class="bbi-field-hint">有 {{ errors.size }} 本书未完成条目检索。</p>
      <footer class="wbs-controls wbs-summary">
        <span aria-live="polite">已选 {{ stats.books }} 本 · {{ stats.entries }} 条</span>
        <button class="bbi-btn bbi-btn-sm" type="button" :disabled="!stats.entries" @click="clearChoices">清空选择</button>
        <button class="bbi-btn bbi-btn-primary bbi-btn-sm" type="button" @click="finish">完成</button>
      </footer>
    </div>
  </ModalMask>
</template>

<style scoped>
.wbs-modal { width: min(680px, 100%); min-width: 0; }
.wbs-controls { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 14px; }
.wbs-controls label { display: inline-flex; align-items: center; gap: 6px; min-height: 36px; }
.wbs-summary { margin-top: 10px; }
.wbs-summary > span { flex: 1 1 auto; color: var(--bbi-ink-soft); font-size: .9em; }
.wbs-books { margin-block: 4px; }
.wbs-book { padding-block: 6px; border-bottom: 1px solid var(--bbi-line); }
.wbs-book-head { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
.wbs-toggle { display: inline-flex; align-items: center; gap: 6px; flex: 1 0 10rem; min-width: 0; min-height: 40px; padding: 4px 0; border: 0; background: transparent; color: var(--bbi-ink); text-align: start; font: inherit; cursor: pointer; }
.wbs-toggle svg { flex: 0 0 auto; }
.wbs-toggle span, .wbs-entry span { overflow-wrap: anywhere; min-width: 0; }
.wbs-toggle small, .wbs-count { color: var(--bbi-ink-soft); font-size: .8em; flex: 0 0 auto; }
.wbs-folded { transform: rotate(-90deg); }
.wbs-entries { padding-inline-start: 14px; }
.wbs-entry { display: flex; align-items: center; gap: 8px; min-height: 34px; }
</style>
