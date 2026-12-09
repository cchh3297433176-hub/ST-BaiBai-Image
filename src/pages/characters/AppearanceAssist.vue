<script setup lang="ts">
import { computed, onBeforeUnmount, ref, shallowRef, watch } from 'vue';
import BbiTextarea from '@/components/BbiTextarea.vue';
import Icon from '@/components/Icon.vue';
import { CHAR_TAG_FIELDS, CHAR_TAG_FIELD_LABELS, type CharTagField } from '@/state/charTags';

export interface AppearanceDraft {
  name: string;
  fields: Record<CharTagField, string>;
  raw: string;
  nl: string;
}
export type AppearanceMode = 'patch' | 'regenerate';

const props = defineProps<{
  draft: AppearanceDraft;
  scopeToken: string;
  constraints: string;
  generate: (draft: AppearanceDraft, instruction: string, mode: AppearanceMode, constraints: string, signal: AbortSignal) => Promise<AppearanceDraft>;
}>();
const emit = defineEmits<{
  apply: [result: AppearanceDraft, remembered?: string];
}>();

const opened = ref(false);
const instruction = ref('');
const mode = ref<AppearanceMode>('patch');
const remember = ref(false);
const running = ref(false);
const error = ref('');
const preview = shallowRef<{ before: AppearanceDraft; after: AppearanceDraft; expected: string; remembered?: string }>();
let epoch = 0;
let controller: AbortController | undefined;

const keys = [...CHAR_TAG_FIELDS, 'raw', 'nl'] as const;
const fieldLabels = { ...CHAR_TAG_FIELD_LABELS, raw: '整串 Tag', nl: '自然语言外貌' };
const value = (draft: AppearanceDraft, key: typeof keys[number]) => key === 'raw' || key === 'nl' ? draft[key] : draft.fields[key];
const delta = computed(() => preview.value ? keys
  .filter(key => value(preview.value!.before, key) !== value(preview.value!.after, key))
  .map(key => ({ key, label: fieldLabels[key], before: value(preview.value!.before, key), after: value(preview.value!.after, key) })) : []);
function stateSignature(): string {
  return JSON.stringify([props.scopeToken, props.draft.name, ...keys.map(key => value(props.draft, key)), props.constraints]);
}
function cancel() {
  ++epoch;
  controller?.abort();
  controller = undefined;
  preview.value = undefined;
  running.value = false;
  error.value = '';
}
function toggle() {
  if (opened.value) cancel();
  opened.value = !opened.value;
}
watch(() => props.scopeToken, () => {
  cancel();
  opened.value = false;
  instruction.value = '';
  remember.value = false;
});
onBeforeUnmount(cancel);
async function run() {
  const input = instruction.value.trim();
  if (!input || !props.draft.name.trim() || running.value) return;
  const stamp = ++epoch;
  const expected = stateSignature();
  const before = { ...props.draft, fields: { ...props.draft.fields } };
  const stored = props.constraints.trim();
  const remembered = remember.value
    ? [...new Set([stored, input].filter(Boolean))].join('\n') : undefined;
  if (remembered && remembered.length > 2000) {
    error.value = '长期要求最多 2000 字，请先精简。';
    return;
  }
  controller = new AbortController();
  running.value = true;
  error.value = '';
  preview.value = undefined;
  try {
    const after = await props.generate(before, input, mode.value, stored, controller.signal);
    if (stamp !== epoch) return;
    if (expected !== stateSignature()) { error.value = '角色草稿已变化，请基于当前内容重新生成。'; return; }
    preview.value = { before, after, expected, remembered };
  } catch (cause) {
    if (stamp === epoch) error.value = cause instanceof Error ? cause.message : '生成失败，请重试。';
  } finally {
    if (stamp === epoch) { running.value = false; controller = undefined; }
  }
}
function apply() {
  const result = preview.value;
  if (!result) return;
  if (result.expected !== stateSignature()) {
    cancel();
    error.value = '角色草稿已变化，请基于当前内容重新生成。';
    return;
  }
  emit('apply', result.after, result.remembered);
  cancel();
  instruction.value = '';
  remember.value = false;
}
</script>

<template>
  <section class="appearance-assist">
    <button class="bbi-btn appearance-heading" type="button" :aria-expanded="opened" @click="toggle">
      <Icon name="sparkles" /> 用 AI 改外貌 <Icon name="chevron" class="appearance-caret" />
    </button>
    <div v-if="opened" class="appearance-content">
      <p class="bbi-field-hint" v-if="!draft.name.trim()">先填写角色名。</p>
      <label class="bbi-modal-field">
        <span class="bbi-modal-label">这次想改什么？</span>
        <BbiTextarea v-model="instruction" :rows="2" :max-rows="5"
          placeholder="例如：皮肤改成自然的暖调小麦色，不要偏亮黄，其他保持不变" />
      </label>
      <div class="bbi-segmented" role="group" aria-label="改写范围">
        <button class="bbi-seg" :class="{ 'is-on': mode === 'patch' }" :aria-pressed="mode === 'patch'" type="button"
          :disabled="running" @click="mode = 'patch'">只改指定部分</button>
        <button class="bbi-seg" :class="{ 'is-on': mode === 'regenerate' }" :aria-pressed="mode === 'regenerate'" type="button"
          :disabled="running" @click="mode = 'regenerate'">完整重生成</button>
      </div>
      <label class="appearance-reminder">
        <input v-model="remember" type="checkbox" :disabled="running" /> 同时记为长期要求
      </label>
      <div class="appearance-actions">
        <button class="bbi-btn bbi-btn-primary" type="button" :disabled="running || !draft.name.trim() || !instruction.trim()" @click="run">
          <Icon :name="preview ? 'refresh' : 'sparkles'" /> {{ running ? '生成中…' : preview ? '重新生成' : '生成预览' }}
        </button>
        <button v-if="running || preview" class="bbi-btn" type="button" @click="cancel">取消预览</button>
      </div>
      <p role="status" class="bbi-field-hint">{{ running ? '正在使用绘图 Tag 模型，不生成图片。' : '只在你采用预览并保存角色后生效。' }}</p>
      <p v-if="error" role="alert" class="bbi-field-hint appearance-error">{{ error }}</p>
      <div v-if="preview" class="appearance-preview" aria-label="改写预览">
        <strong>改写预览</strong>
        <p v-if="!delta.length" class="bbi-field-hint">没有外貌字段发生变化。</p>
        <dl v-else>
          <template v-for="row in delta" :key="row.key">
            <dt>{{ row.label }}</dt><dd><del>{{ row.before || '（空）' }}</del><span aria-hidden="true"> → </span>{{ row.after || '（空）' }}</dd>
          </template>
        </dl>
        <p v-if="preview.remembered !== undefined" class="bbi-field-hint">采用后也会更新长期要求草稿。</p>
        <button class="bbi-btn bbi-btn-primary" type="button" :disabled="!delta.length && preview.remembered === undefined" @click="apply">采用到草稿</button>
      </div>
    </div>
  </section>
</template>

<style scoped>
.appearance-assist{border:1px solid var(--bbi-line, currentColor);border-radius:10px;overflow:hidden}
.appearance-heading{width:100%;justify-content:flex-start;min-height:40px;border:0;border-radius:0}
.appearance-caret{margin-left:auto}
.appearance-heading[aria-expanded="true"] .appearance-caret{transform:rotate(90deg)}
.appearance-content{display:grid;gap:10px;padding:12px}
.appearance-content .bbi-modal-field,.appearance-content .bbi-field-hint{margin:0}
.appearance-actions{display:flex;flex-wrap:wrap;gap:8px}
.appearance-reminder{display:flex;gap:7px;align-items:center;min-height:32px}
.appearance-preview{display:grid;gap:8px;padding:10px;border:1px solid var(--bbi-line,currentColor);border-radius:8px;overflow-wrap:anywhere}
.appearance-preview dl{margin:0}.appearance-preview dt{font-weight:600}.appearance-preview dd{margin:0 0 6px}.appearance-preview del{opacity:.72}
.appearance-preview button{justify-self:start}
.appearance-error{color:var(--bbi-danger, currentColor)}
</style>
