<script setup lang="ts">
import Collapsible from '@/components/Collapsible.vue';
import { imageRetentionProgress } from '@/floor/retention';
import type { ImageRetentionPolicy } from '@/floor/retentionPolicy';
import { settings } from '@/state/settings';
import { ref, watch } from 'vue';

const keepFloors = ref<number | string>(settings.storage.retention.keepFloors);
const idleDays = ref<number | string>(settings.storage.retention.idleDays);
const status = ref('');

watch(() => settings.storage.retention, current => {
  keepFloors.value = current.keepFloors;
  idleDays.value = current.idleDays;
});

function readRules(enabled: boolean): ImageRetentionPolicy | undefined {
  const floors = Number(keepFloors.value);
  const days = Number(idleDays.value);
  if (!Number.isSafeInteger(floors) || floors < 1 || !Number.isSafeInteger(days) || days < 1) {
    status.value = '楼数和闲置天数需填写大于 0 的整数。';
    return;
  }
  return { enabled, keepFloors: floors, idleDays: days, cleanUnmatched: false };
}

function saveRules(enabled: boolean) {
  if (imageRetentionProgress.value || !settings.enabled) return;
  const policy = readRules(enabled);
  if (!policy) return;
  settings.storage.retention = policy;
  status.value = enabled ? '自动清理规则已保存。处理已有图库请先查看清理诊断。' : '规则已保存，自动清理仍关闭。';
}

function disable() {
  settings.storage.retention = { ...settings.storage.retention, enabled: false, cleanUnmatched: false };
  status.value = '自动清理已暂停。';
}
</script>

<template>
  <Collapsible title="旧图自动清理" :open="!!imageRetentionProgress">
    <label class="bbi-num-row">
      <span class="bbi-field-label">最近保留 AI 楼数</span>
      <input v-model.number="keepFloors" class="bbi-input bbi-num" type="number" inputmode="numeric" min="1" step="1" :disabled="!!imageRetentionProgress" />
    </label>
    <label class="bbi-num-row">
      <span class="bbi-field-label">闲置天数</span>
      <input v-model.number="idleDays" class="bbi-input bbi-num" type="number" inputmode="numeric" min="1" step="1" :disabled="!!imageRetentionProgress" />
    </label>
    <p class="bbi-field-hint">
      楼数按聊天分别计算，每楼最多保留 5 张有效插图。闲置从最后一条消息算起，满天数只保留最后一个有图的 AI 楼。归属不明的图片不会自动删除。
    </p>
    <p class="bbi-field-hint">
      <template v-if="settings.storage.retention.enabled">已开启 · 最近 {{ settings.storage.retention.keepFloors }} 个 AI 楼 · 闲置 {{ settings.storage.retention.idleDays }} 天</template>
      <template v-else>自动清理已关闭。</template>
    </p>
    <button type="button" class="bbi-btn bbi-btn-primary" :disabled="!!imageRetentionProgress || !settings.enabled" @click="saveRules(true)">
      {{ settings.storage.retention.enabled ? '更新清理规则' : '开启自动清理' }}
    </button>
    <button v-if="settings.storage.retention.enabled" type="button" class="bbi-btn" :disabled="!!imageRetentionProgress && !imageRetentionProgress.automatic" @click="disable">暂停自动清理</button>
    <button v-else type="button" class="bbi-btn" :disabled="!!imageRetentionProgress" @click="saveRules(false)">保存规则</button>
    <p v-if="status" class="bbi-field-hint" role="status">{{ status }}</p>
  </Collapsible>
</template>
