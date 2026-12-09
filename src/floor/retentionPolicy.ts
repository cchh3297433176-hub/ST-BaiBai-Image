import { isLegacyFloorImage, normalizeImagePath } from '@/floor/missingImages';
import { isAiStoryMessage, type STMessage } from '@/st/context';

export interface ImageRetentionPolicy {
  enabled: boolean;
  keepFloors: number;
  idleDays: number;
  /**
   * 没有楼层记录（聊天已删、角色改名、早期残留）的图片是否也按「不保留即清理」处理。
   * 旧版本只清聊天里还挂着的指针，图库里大量无主文件永远清不掉。
   */
  cleanUnmatched: boolean;
}

export const DEFAULT_IMAGE_RETENTION: ImageRetentionPolicy = {
  enabled: false,
  keepFloors: 10,
  idleDays: 30,
  cleanUnmatched: false,
};

export function normalizeImageRetention(raw: Partial<ImageRetentionPolicy> = {}): ImageRetentionPolicy {
  const positiveInt = (value: number | undefined, fallback: number) =>
    typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : fallback;
  return {
    enabled: raw.enabled === true,
    keepFloors: positiveInt(raw.keepFloors, DEFAULT_IMAGE_RETENTION.keepFloors),
    idleDays: positiveInt(raw.idleDays, DEFAULT_IMAGE_RETENTION.idleDays),
    // 旧界面兼容字段，只用于诊断；未关联文件从不自动成为候选。
    cleanUnmatched: raw.cleanUnmatched === true,
  };
}

/** AI 楼照常计数，包括没有出图和被酒馆 /hide 隐藏的剧情楼。 */
export function firstRetainedFloor(chat: readonly STMessage[], keepFloors: number): number {
  let remaining = keepFloors;
  for (let i = chat.length - 1; i >= 0; i--) {
    if (isAiStoryMessage(chat[i]) && --remaining === 0) return i;
  }
  return 0;
}

export function ownedImagePath(value: unknown): string | undefined {
  if (typeof value !== 'string') return;
  const path = normalizeImagePath(value);
  // 目录和文件名同时核对。公开接口存图用同一目录，但不写入楼层 bbiImage。
  if (isLegacyFloorImage(path) || /^user\/images\/柏宝绘_[^/\\\x00-\x1f]+\/bbi_[a-z0-9_]+-[a-z0-9]+\.(?:png|jpe?g|webp|gif|avif)$/i.test(path)) {
    return path;
  }
}

export const MAX_FLOOR_IMAGE_SLOTS = 5;

export interface MetadataImageEntry {
  path: string;
  swipe: number;
  slot?: number;
  createdAt: number;
  generationId?: string;
  ownerChat?: string;
  replacedPaths: string[];
}

/** Read only gallery metadata; de-duplicate ST's active-swipe copy of the same pointer. */
export function metadataImageEntries(message: STMessage): MetadataImageEntry[] {
  const records = new Map<string, MetadataImageEntry>();
  const swipeByStamp = new Map<string, number>();
  for (const [index, swipe] of (message.swipe_info ?? []).entries()) {
    const stamp = swipe?.extra?.bbiImageSwipeId;
    if (typeof stamp === 'string') swipeByStamp.set(stamp, index);
  }
  const stamp = message.extra?.bbiImageSwipeId;
  if (typeof stamp === 'string') swipeByStamp.set(stamp, Number(message.swipe_id ?? 0));
  const scan = (extra: Record<string, unknown> | undefined) => {
    const store = extra?.bbiImage;
    if (!store || typeof store !== 'object') return;
    for (const [swipe, bucket] of Object.entries(store)) {
      if (!/^(0|[1-9]\d*)$/.test(swipe) || !bucket || typeof bucket !== 'object') continue;
      for (const entries of Object.values(bucket)) {
        if (!Array.isArray(entries)) continue;
        for (const entry of entries) {
          const path = ownedImagePath(entry?.path);
          if (!path) continue;
          const row: MetadataImageEntry = {
            path, swipe: swipeByStamp.get(entry.ownerSwipe) ?? Number(swipe),
            slot: Number.isSafeInteger(entry.slotSeq) && entry.slotSeq >= 0 ? entry.slotSeq : undefined,
            createdAt: Number.isFinite(entry.createdAt) ? entry.createdAt : 0,
            generationId: typeof entry.generationId === 'string' ? entry.generationId : undefined,
            ownerChat: typeof entry.ownerChat === 'string' ? entry.ownerChat : undefined,
            replacedPaths: Array.isArray(entry.replacedPaths)
              ? [...new Set<string>(entry.replacedPaths.map(ownedImagePath).filter((p: string | undefined): p is string => Boolean(p)))]
              : [],
          };
          const key = JSON.stringify([row.swipe, path]);
          const previous = records.get(key);
          if (!previous || row.createdAt > previous.createdAt) records.set(key, row);
        }
      }
    }
  };
  scan(message.extra);
  for (const swipe of message.swipe_info ?? []) scan(swipe?.extra);
  return [...records.values()];
}

/** Preserve ST's native attachment references; they are not plugin-owned disposable outputs. */
export function nativeImageReferences(message: STMessage): string[] {
  const paths = new Set<string>();
  for (const extra of [message.extra, ...(message.swipe_info ?? []).map(s => s?.extra)]) {
    if (!extra) continue;
    const candidates = [extra.image, ...(Array.isArray(extra.media) ? extra.media.map(item => item?.url) : [])];
    for (let candidate of candidates) {
      if (typeof candidate === 'string' && /^https?:/i.test(candidate)) {
        try {
          const url = new URL(candidate);
          if (typeof location === 'undefined' || url.origin !== location.origin) continue;
          candidate = url.pathname;
        } catch { continue; }
      }
      const path = ownedImagePath(candidate);
      if (path) paths.add(path);
    }
  }
  return [...paths];
}

export interface ImageReferencePlan {
  keep: Set<string>;
  expire: Set<string>;
  candidates?: ReadonlySet<string>;
}

/**
 * 留存位按楼计算，翻页版本与该楼的所有出图历史共用留存位。
 * 活跃聊天按位置，闲置聊天按最后曾经出图的位置。遇到跨楼重复引用，留存优先。
 */
export function planChatRetention(
  chat: readonly STMessage[],
  keepFloors: number,
  idle: boolean,
  plan: ImageReferencePlan,
): void {
  const cutoff = firstRetainedFloor(chat, keepFloors);
  let keptIdleFloor = false;
  for (let i = chat.length - 1; i >= 0; i--) {
    const message = chat[i];
    const paths = metadataImageEntries(message).map(entry => entry.path);
    for (const path of nativeImageReferences(message)) {
      if (!plan.candidates || plan.candidates.has(path)) plan.keep.add(path);
    }
    if (!paths.length) continue;
    let keep = true;
    if (isAiStoryMessage(message)) {
      keep = idle ? !keptIdleFloor : i >= cutoff;
      keptIdleFloor = true;
    }
    for (const path of paths) {
      if (!plan.candidates || plan.candidates.has(path)) (keep ? plan.keep : plan.expire).add(path);
    }
  }
}
