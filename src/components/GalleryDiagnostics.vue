<script setup lang="ts">
import { formatBytes } from '@/bytes';
import Icon from '@/components/Icon.vue';
import type { RetentionDiagnostic } from '@/floor/retention';
import { computed, ref } from 'vue';

const props = defineProps<{
  diagnostic?: RetentionDiagnostic;
  roleNames: ReadonlyMap<string, string>;
  busy: boolean;
  error?: string;
  rules: string;
  canClean: boolean;
}>();
const emit = defineEmits<{ (e: 'scan'): void; (e: 'clean'): void; (e: 'back'): void }>();
type Item = RetentionDiagnostic['items'][number];
type Association = Item['associations'][number];
type Picture = { item: Item; link: Association | null };
type Chat = { id: string; name: string; floors: Map<number | null, Picture[]> };
type Role = { name: string; chats: Map<string, Chat>; count: number };

const STATUS: Record<Item['status'], string> = {
  retained: '正常保留', expired: '超出保留楼层', rollResidual: 'Roll 替换残留',
  overLimit: '超过每楼上限', unmatched: '未确认楼层',
};
const statusFilter = ref<string>('');
const query = ref('');
const roles = computed(() => {
  const output = new Map<string, Role>();
  const q = query.value.trim().toLocaleLowerCase();
  for (const item of props.diagnostic?.items ?? []) {
    if (statusFilter.value && item.status !== statusFilter.value) continue;
    const roleName = props.roleNames.get(item.path) ?? '未归类角色';
    const matchesRole = !q || roleName.toLocaleLowerCase().includes(q);
    const links = (item.associations.length ? item.associations : [null]).filter(
      link => matchesRole || link?.chatId.toLocaleLowerCase().includes(q),
    );
    if (!links.length) continue;
    let role = output.get(roleName);
    if (!role) { role = { name: roleName, count: 0, chats: new Map() }; output.set(roleName, role); }
    role.count++;
    for (const link of links) {
      const id = link ? `chat:${link.chatKey}` : 'unassociated';
      let chat = role.chats.get(id);
      if (!chat) {
        chat = { id, name: link?.chatId || '归属待确认', floors: new Map() };
        role.chats.set(id, chat);
      }
      const floor = link?.floor ?? null;
      if (!chat.floors.has(floor)) chat.floors.set(floor, []);
      chat.floors.get(floor)!.push({ item, link });
    }
  }
  return [...output.values()].sort((a, b) => a.name.localeCompare(b.name, 'zh'));
});
const stats = computed(() => {
  const d = props.diagnostic;
  return !d ? [] : [
    ['图片', d.total], ['独立聊天', d.chats], ['正常保留', d.retained], ['超出保留楼层', d.expired],
    ['Roll 替换残留', d.rollResidual], ['超过每楼上限', d.overLimit], ['未确认楼层', d.unmatched],
    ['预计可清理', d.cleanable],
  ];
});
const shortName = (path: string) => path.slice(path.lastIndexOf('/') + 1);
</script>

<template>
  <div class="diagnostic">
    <p class="bbi-field-hint">只核对文件名和楼层索引，不加载图片，不在扫描时删除。{{ rules }}</p>
    <div class="diag-actions">
      <button type="button" class="bbi-btn bbi-btn-sm" @click="emit('back')"><Icon name="gallery" /> 返回图片</button>
      <button type="button" class="bbi-btn bbi-btn-sm" :disabled="busy" @click="emit('scan')"><Icon name="refresh" /> 重新诊断</button>
      <button v-if="diagnostic?.cleanable" type="button" class="bbi-btn bbi-btn-sm bbi-btn-danger"
        :disabled="!canClean || busy" @click="emit('clean')"><Icon name="trash" /> 核对并清理</button>
    </div>
    <p v-if="busy" class="bbi-field-hint" role="status">正在核对图片及关联记录…</p>
    <p v-if="error" class="bbi-field-hint" role="alert">{{ error }}</p>
    <template v-if="diagnostic">
      <dl class="diag-stats">
        <div v-for="[label, count] in stats" :key="label"><dt>{{ label }}</dt><dd>{{ count }}</dd></div>
      </dl>
      <p class="bbi-field-hint">预计释放空间：{{ diagnostic.estimatedBytes == null ? '未知' : formatBytes(diagnostic.estimatedBytes) }}。归属不明的图片不会纳入自动清理。</p>
      <div class="diag-actions">
        <input v-model="query" class="bbi-input" type="search" placeholder="搜索角色或聊天" aria-label="搜索诊断结果" />
        <select v-model="statusFilter" class="bbi-input" aria-label="按图像状态筛选">
          <option value="">全部状态</option>
          <option v-for="(label, value) in STATUS" :key="value" :value="value">{{ label }}</option>
        </select>
      </div>
      <details v-for="role in roles" :key="role.name" class="diag-role">
        <summary>{{ role.name }} <small>{{ role.count }} 张</small></summary>
        <details v-for="chat in role.chats.values()" :key="chat.id" class="diag-chat">
          <summary>{{ chat.name }}</summary>
          <details v-for="[floor, pictures] in [...chat.floors].sort(([a], [b]) => (b ?? -1) - (a ?? -1))" :key="floor ?? 'none'" class="diag-floor">
            <summary>{{ floor == null ? '未确认 AI 楼层' : '第 ' + (floor + 1) + ' 楼' }} <small>{{ pictures.length }} 条关联</small></summary>
            <ul class="diag-items">
              <li v-for="({ item, link }, displayIndex) in pictures" :key="item.path + ':' + displayIndex">
                <span>{{ shortName(item.path) }}</span>
                <small>{{ STATUS[item.status] }}<template v-if="link"> · Swipe {{ link.swipe + 1 }}</template></small>
              </li>
            </ul>
          </details>
        </details>
      </details>
      <p v-if="roles.length === 0" class="bbi-field-hint">当前筛选没有记录。</p>
    </template>
  </div>
</template>

<style scoped>
.diagnostic { min-width: 0; }
.diag-actions { display: flex; flex-wrap: wrap; gap: 8px; margin: 8px 0; }
.diag-actions .bbi-input { flex: 1 1 8rem; min-width: 0; }
.diag-stats { display: grid; grid-template-columns: repeat(auto-fit, minmax(7rem, 1fr)); gap: 6px 12px; margin: 10px 0; }
.diag-stats div { display: flex; align-items: center; justify-content: space-between; gap: 5px; background: var(--bbi-surface-2); border-radius: 8px; padding: 7px; }
.diag-stats dt, small { color: var(--bbi-ink-soft); font-size: .86em; }
.diag-stats dd { font-variant-numeric: tabular-nums; font-weight: 600; margin: 0; }
.diag-role { border-bottom: 1px solid var(--bbi-line); }
.diag-chat, .diag-floor { margin-inline-start: .85rem; }
.diag-role summary, .diag-chat summary, .diag-floor summary { padding-block: 7px; cursor: pointer; overflow-wrap: anywhere; }
.diag-items { margin: 0; padding-inline-start: 1.3em; }
.diag-items li { padding-block: 5px; overflow-wrap: anywhere; }
.diag-items li > small { display: block; }
</style>
