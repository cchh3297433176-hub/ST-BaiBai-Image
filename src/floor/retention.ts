import { floorOwnerKey, forgetDeletionReceipts, onDeletionReceiptChange, readDeletionReceipts, type DeletionReceipt } from './deletionJournal';
import { isImageMissing, isLegacyFloorImage, markImagesMissing, normalizeImagePath } from '@/floor/missingImages';
import { MAX_FLOOR_IMAGE_SLOTS, metadataImageEntries, nativeImageReferences, planChatRetention, type ImageReferencePlan, type ImageRetentionPolicy } from '@/floor/retentionPolicy';
import { deleteImageFileOnly, retireActiveImageRefs } from '@/floor/storage';
import { deleteUploadedFile } from '@/floor/upload';
import { mapLimit } from '@/pool';
import { settings } from '@/state/settings';
import { getContext, type STContext, type STMessage } from '@/st/context';
import { ARTIST_PREVIEW_FOLDER, listUserImageFolders, listUserImages, probeUserImage } from '@/st/images';
import { computed, shallowRef, watch } from 'vue';

type SavedChat = { id: string; avatar?: string; groupId?: string };
type Phase = 'scanning' | 'confirming' | 'verifying' | 'deleting';
type Progress = { phase: Phase; automatic: boolean; done?: number; total?: number };

export interface RetentionResult {
  deleted: number;
  failed: number;
  reclassified?: number;
  interrupted?: string;
}

export interface GalleryRetentionSummary {
  retained: number;
  unmatched: ReadonlySet<string>;
}

const DAY = 86_400_000;
const AUTOMATIC_INTERVAL = 10 * 60_000;
const AUTOMATIC_DELAY = 30_000;
const CHAT_CONCURRENCY = 3;
const FILE_CONCURRENCY = 6;
const FILE_VERIFY_BATCH = 250;
const SCAN_TIMEOUT = 45_000;
let revision = 0;
let bound = false;
let scheduleSweep: (() => void) | undefined;

/** A floor file save can change eligibility without emitting an ST message event. */
export function noteFloorImageSaved(): void {
  revision++;
  scheduleSweep?.();
}
let lastSweep: { time: number; revision: number; policy: ImageRetentionPolicy } | undefined;
let hostDateParser: ((value: string) => { valueOf(): number }) | undefined;

const progress = shallowRef<Progress>();
export const imageRetentionProgress = computed(() => progress.value);
export const imageRetentionStatus = computed(() => {
  const state = progress.value;
  if (!state) return '';
  const labels = {
    scanning: '正在检索',
    confirming: '等待确认',
    verifying: '正在复核',
    deleting: '正在删除',
  };
  const label = labels[state.phase];
  return state.total ? `${label} ${state.done}/${state.total}` : label;
});

function setProgress(phase: Phase, done?: number, total?: number): void {
  progress.value = { phase, automatic: progress.value?.automatic ?? false, done, total };
}

async function post(ctx: STContext, route: string, body: object): Promise<Response> {
  return fetch(route, {
    method: 'POST',
    headers: ctx.getRequestHeaders(),
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(SCAN_TIMEOUT),
  });
}

async function readJson(ctx: STContext, route: string, body: object): Promise<unknown> {
  const response = await post(ctx, route, body);
  if (!response.ok) throw new Error('读取聊天失败（HTTP ' + response.status + '）');
  return response.json();
}

function currentChat(ctx: STContext): SavedChat | undefined {
  const id = ctx.getCurrentChatId();
  if (!id) return;
  if (ctx.groupId != null && String(ctx.groupId)) return { id, groupId: String(ctx.groupId) };
  const avatar = ctx.characters?.[Number(ctx.characterId)]?.avatar;
  if (avatar) return { id, avatar };
}

function chatKey(chat: SavedChat): string {
  return JSON.stringify([chat.avatar ? 'character' : 'group', chat.avatar ?? chat.groupId ?? null, chat.id]);
}

/** 遇到读取错误就停止领新任务，等已发出的读取结束后再释放清理锁。 */
async function scanInParallel<T, R>(
  items: readonly T[], limit: number, valid: () => void, read: (item: T) => Promise<R>,
): Promise<R[]> {
  let failure: { error: unknown } | undefined;
  const results = await mapLimit(items, limit, async item => {
    if (failure) return;
    try {
      valid();
      return await read(item);
    } catch (error) {
      failure = { error };
    }
  });
  if (failure) throw failure.error;
  valid();
  return results as R[];
}

async function savedAvatarChats(ctx: STContext, avatar: string, strict = false): Promise<SavedChat[]> {
  // simple only enumerates filenames. The actual reference proof comes from strict chat reads.
  const result = await readJson(ctx, '/api/characters/chats', { avatar_url: avatar, simple: true });
  if (result && typeof result === 'object' && 'error' in result && result.error === true) {
    // ST 1.19.1 uses this for both no directory and a failed listing. Do not
    // accept it as proof of absence in the floor-deletion physical file path.
    if (strict) throw new Error('聊天目录状态无法核实，图片暂时保留');
    return [];
  }
  if (!Array.isArray(result)) throw new Error('酒馆未返回可识别的聊天列表');
  return result.map(chat => {
    if (typeof chat?.file_id !== 'string') throw new Error('酒馆返回了无法识别的聊天文件名');
    return { id: chat.file_id, avatar };
  });
}

async function savedChats(
  ctx: STContext, active: SavedChat | undefined, valid: () => void, strict = false,
): Promise<SavedChat[]> {
  const avatars = [...new Set(ctx.characters?.map(character => character.avatar).filter(Boolean))];
  const lists = await scanInParallel(avatars, CHAT_CONCURRENCY, valid, avatar => savedAvatarChats(ctx, avatar, strict));
  const chats = new Map<string, SavedChat>();
  for (const list of lists) {
    for (const chat of list) chats.set(chatKey(chat), chat);
  }
  for (const group of ctx.groups ?? []) {
    for (const id of group.chats ?? []) {
      if (typeof id !== 'string') throw new Error('酒馆返回了无法识别的群聊文件名');
      const chat = { id, groupId: String(group.id) };
      chats.set(chatKey(chat), chat);
    }
  }
  if (active) chats.delete(chatKey(active));
  return [...chats.values()];
}

async function readChat(ctx: STContext, chat: SavedChat): Promise<STMessage[]> {
  const result = chat.avatar
    ? await readJson(ctx, '/api/chats/get', { avatar_url: chat.avatar, file_name: chat.id })
    : await readJson(ctx, '/api/chats/group/get', { id: chat.id });
  if (!Array.isArray(result)) throw new Error('无法完整读取历史聊天');
  return result.filter(message => message && typeof message.mes === 'string');
}

function isIdle(chat: readonly STMessage[], now: number, days: number): boolean {
  for (let i = chat.length - 1; i >= 0; i--) {
    const value = chat[i].send_date;
    if (!value) continue;
    const nativeTime = /^\d+$/.test(String(value)) ? Number(value) : Date.parse(value);
    const time = Number.isFinite(nativeTime) ? nativeTime : hostDateParser?.(value).valueOf();
    return typeof time === 'number' && Number.isFinite(time) && now - time >= days * DAY;
  }
  return false;
}

function assertEnabled(): void {
  if (!settings.enabled) throw new Error('柏宝绘已停用');
}

function isGenerating(): boolean {
  return typeof document !== 'undefined' && document.body?.dataset.generating === 'true';
}

function assertCanDelete(snapshot: number): void {
  assertEnabled();
  if (revision !== snapshot) throw new Error('聊天刚刚发生变化，请重新清理');
  if (isGenerating()) throw new Error('酒馆正在生成回复，请等回复结束后再清理旧图');
}

async function scanImageReferences(
  ctx: STContext, policy: ImageRetentionPolicy, valid: () => void,
  phase: 'scanning' | 'verifying', candidates?: ReadonlySet<string>,
  inspect?: (id: SavedChat | undefined, messages: readonly STMessage[]) => void,
  strictChatHeaders = false,
): Promise<ImageReferencePlan> {
  if (!ctx.characters || !Array.isArray(ctx.groups)) throw new Error('酒馆的角色和群聊列表尚未就绪');
  setProgress(phase);
  const utilsUrl = '/scripts/utils.js';
  if (!hostDateParser && typeof window !== 'undefined') {
    const utils = await import(/* @vite-ignore */ utilsUrl).catch(() => null);
    if (typeof utils?.timestampToMoment === 'function') hostDateParser = utils.timestampToMoment;
  }
  valid();
  const active = currentChat(ctx);
  const plan: ImageReferencePlan = { keep: new Set(), expire: new Set(), candidates };
  const now = Date.now();
  planChatRetention(ctx.chat, policy.keepFloors, isIdle(ctx.chat, now, policy.idleDays), plan);
  inspect?.(active, ctx.chat);
  const chats = await savedChats(ctx, active, valid, strictChatHeaders);
  let checked = 0;
  setProgress(phase, checked, chats.length);
  await scanInParallel(chats, CHAT_CONCURRENCY, valid, async chat => {
    const messages = await (strictChatHeaders ? readOwnerWithHeader(ctx, chat) : readChat(ctx, chat));
    planChatRetention(messages, policy.keepFloors, isIdle(messages, now, policy.idleDays), plan);
    inspect?.(chat, messages);
    setProgress(phase, ++checked, chats.length);
  });
  return plan;
}

function expiredImages(plan: ImageReferencePlan): string[] {
  return [...plan.expire].filter(path => !plan.keep.has(path) && !isImageMissing(path));
}

function summarizeGallery(plan: ImageReferencePlan, paths: readonly string[]): GalleryRetentionSummary {
  const unmatched = new Set<string>();
  let retained = 0;
  for (const path of paths) {
    if (plan.keep.has(path)) retained++;
    else if (!plan.expire.has(path)) unmatched.add(path);
  }
  return { retained, unmatched };
}

async function existingImages(ctx: STContext, paths: readonly string[], valid: () => void): Promise<string[]> {
  const byFolder = new Map<string, Map<string, string>>();
  const legacy: string[] = [];
  for (const path of paths) {
    if (isLegacyFloorImage(path)) {
      legacy.push(path);
      continue;
    }
    const [, , folder, file] = path.split('/');
    const files = byFolder.get(folder) ?? new Map();
    files.set(file, path);
    byFolder.set(folder, files);
  }

  setProgress('scanning');
  const existing = new Set<string>();
  if (byFolder.size) {
    const folders = (await listUserImageFolders(AbortSignal.timeout(SCAN_TIMEOUT))).filter(folder => byFolder.has(folder));
    await scanInParallel(folders, CHAT_CONCURRENCY, valid, async folder => {
      const candidates = byFolder.get(folder)!;
      // 按名称列图，宿主不用为按日期排序逐张 stat。
      const files = await listUserImages(folder, { sortField: 'name', signal: AbortSignal.timeout(SCAN_TIMEOUT) });
      for (const file of files) {
        const path = candidates.get(file);
        if (path) existing.add(path);
      }
    });
  }
  for (let i = 0; i < legacy.length; i += FILE_VERIFY_BATCH) {
    valid();
    const batch = legacy.slice(i, i + FILE_VERIFY_BATCH);
    const response = await post(ctx, '/api/files/verify', { urls: batch });
    if (response.status === 404 || response.status === 405) {
      // 某些旧版宿主没有批量验证接口。
      await scanInParallel(legacy, FILE_CONCURRENCY, valid, async path => {
        const probe = await probeUserImage('/' + path);
        if (probe?.exists !== false) existing.add(path);
      });
      break;
    }
    if (!response.ok) throw new Error('检查旧版图片失败（HTTP ' + response.status + '）');
    const verified = await response.json();
    for (const path of batch) {
      if (typeof verified?.[path] !== 'boolean') throw new Error('酒馆未返回可识别的旧版图片状态');
      if (verified[path]) existing.add(path);
    }
  }
  valid();
  return paths.filter(path => existing.has(path));
}

/** 只认插件自己生成的图片，避免把用户手动放进目录的文件当旧图清掉。 */
const MANAGED_FILE = /^bbi_[a-z0-9_]+-[a-z0-9]+\.(?:png|jpe?g|webp|gif|avif)$/i;

/** 图库里所有受柏宝绘管理的图片（不含画师串预览图）。 */
async function managedImagePaths(valid: () => void): Promise<string[]> {
  const folders = (await listUserImageFolders(AbortSignal.timeout(SCAN_TIMEOUT)))
    .filter(folder => folder.startsWith('柏宝绘_') && folder !== ARTIST_PREVIEW_FOLDER);
  const lists = await scanInParallel(folders, CHAT_CONCURRENCY, valid, folder =>
    listUserImages(folder, { sortField: 'name', signal: AbortSignal.timeout(SCAN_TIMEOUT) }),
  );
  return folders.flatMap((folder, index) => lists[index]
    .filter(file => MANAGED_FILE.test(file))
    .map(file => `user/images/${folder}/${file}`));
}

export type RetentionDiagnosticStatus = 'retained' | 'expired' | 'rollResidual' | 'overLimit' | 'unmatched';
export interface RetentionDiagnosticAssociation {
  chatId: string;
  chatKey: string;
  floor: number;
  swipe: number;
  slot?: number;
}
export interface RetentionDiagnosticItem {
  path: string;
  status: RetentionDiagnosticStatus;
  associations: readonly RetentionDiagnosticAssociation[];
}
export interface RetentionDiagnostic {
  total: number;
  chats: number;
  retained: number;
  expired: number;
  rollResidual: number;
  overLimit: number;
  unmatched: number;
  cleanable: number;
  estimatedBytes: number | null;
  items: RetentionDiagnosticItem[];
}

type Evidence = {
  associations: Map<string, RetentionDiagnosticAssociation[]>;
  roll: Set<string>;
  over: Set<string>;
  protectedSlots: Set<string>;
  detachedRolls: Set<string>;
  ownership: Map<string, boolean>;
};
function makeEvidence(): Evidence {
  return { associations: new Map(), roll: new Set(), over: new Set(),
    protectedSlots: new Set(), detachedRolls: new Set(), ownership: new Map() };
}

function addEvidence(e: Evidence, chat: SavedChat | undefined, messages: readonly STMessage[]): void {
  for (const [floor, message] of messages.entries()) {
    const entries = metadataImageEntries(message);
    for (const path of nativeImageReferences(message)) {
      const assoc = e.associations.get(path) ?? [];
      if (chat) assoc.push({ chatId: chat.id, chatKey: chatKey(chat), floor, swipe: message.swipe_id ?? 0 });
      e.associations.set(path, assoc);
      e.protectedSlots.add(path);
      e.ownership.set(path, false);
    }
    const bySlot = new Map<string, typeof entries>();
    for (const entry of entries) {
      const assoc = e.associations.get(entry.path) ?? [];
      if (chat) assoc.push({ chatId: chat.id, chatKey: chatKey(chat), floor, swipe: entry.swipe, slot: entry.slot });
      e.associations.set(entry.path, assoc);
      const validOwner = !!chat && entry.ownerChat === chatKey(chat) && !isLegacyFloorImage(entry.path);
      e.ownership.set(entry.path, (e.ownership.get(entry.path) ?? true) && validOwner);
      if (chat && entry.ownerChat === chatKey(chat)) {
        for (const path of entry.replacedPaths) {
          if (!isLegacyFloorImage(path) && path !== entry.path) e.detachedRolls.add(path);
        }
      }
      if (entry.slot === undefined) { e.protectedSlots.add(entry.path); continue; }
      if (entry.slot >= MAX_FLOOR_IMAGE_SLOTS) e.over.add(entry.path);
      const key = JSON.stringify([entry.swipe, entry.slot]);
      const group = bySlot.get(key) ?? [];
      group.push(entry);
      bySlot.set(key, group);
    }
    for (const group of bySlot.values()) {
      group.sort((a, b) => b.createdAt - a.createdAt);
      for (const entry of group) {
        // A tie or missing timestamp is not stable evidence of replacement.
        if (entry.createdAt > 0 && group[0].createdAt > entry.createdAt) e.roll.add(entry.path);
        else e.protectedSlots.add(entry.path);
      }
    }
  }
}

function eligiblePaths(plan: ImageReferencePlan, evidence: Evidence): Set<string> {
  return new Set([...expiredImages(plan),
    ...[...evidence.detachedRolls].filter(path => !evidence.associations.has(path) && !plan.keep.has(path) && !isImageMissing(path)),
  ]);
}

/** Read-only; requests image names/HEAD never JPEG/PNG bodies, and exposes no message prose or sidecar prompt. */
export function diagnoseImageRetention(
  policy: ImageRetentionPolicy, galleryPaths?: readonly string[],
): Promise<RetentionDiagnostic> {
  return withCleanupLock(false, async () => {
    const ctx = getContext();
    if (!ctx) throw new Error('酒馆尚未就绪');
    const snapshot = revision;
    const valid = () => {
      assertEnabled();
      if (snapshot !== revision) throw new Error('聊天刚刚发生变化，请重新检查');
    };
    const evidence = makeEvidence();
    const plan = await scanImageReferences(ctx, policy, valid, 'scanning', undefined,
      (id, messages) => addEvidence(evidence, id, messages));
    const gallery = [...new Set((galleryPaths ?? await managedImagePaths(valid)).map(normalizeImagePath))];
    const allowed = eligiblePaths(plan, evidence);
    const items: RetentionDiagnosticItem[] = gallery.map(path => {
      const associations = evidence.associations.get(path) ?? [];
      const status = plan.expire.has(path) && !plan.keep.has(path) ? 'expired'
        : evidence.detachedRolls.has(path) && !evidence.associations.has(path)
          || evidence.roll.has(path) && !evidence.protectedSlots.has(path) ? 'rollResidual'
          : evidence.over.has(path) && associations.length && associations.every(a => a.slot != null && a.slot >= MAX_FLOOR_IMAGE_SLOTS) ? 'overLimit'
            : evidence.associations.has(path) ? 'retained' : 'unmatched';
      return { path, status, associations };
    });
    const attached = new Set(items.flatMap(i => i.associations.map(a => a.chatKey)));
    const candidates = gallery.filter(path => allowed.has(path));
    const sizes = await scanInParallel(candidates, FILE_CONCURRENCY, valid,
      async path => (await probeUserImage('/' + path.split('/').map(encodeURIComponent).join('/'))));
    const known = sizes.every(size => size?.exists === true && size.size !== null);
    const result: RetentionDiagnostic = {
      total: items.length, chats: attached.size, retained: 0, expired: 0,
      rollResidual: 0, overLimit: 0, unmatched: 0, cleanable: candidates.length,
      estimatedBytes: known ? sizes.reduce((n, size) => n + (size?.exists ? size.size ?? 0 : 0), 0) : null, items,
    };
    for (const item of items) result[item.status]++;
    return result;
  });
}

async function withCleanupLock<T>(automatic: boolean, task: () => Promise<T>): Promise<T> {
  if (progress.value) throw new Error('柏宝绘正在清理旧图');
  progress.value = { phase: 'scanning', automatic };
  try {
    if (typeof navigator === 'undefined' || !navigator.locks) return await task();
    return await navigator.locks.request('st-baibai-image-retention', { ifAvailable: true }, async lock => {
      if (!lock) throw new Error('另一个酒馆页面正在检查旧图');
      return task();
    });
  } finally {
    progress.value = undefined;
  }
}

async function deletePaths(paths: readonly string[], valid: () => void): Promise<RetentionResult> {
  const confirmedMissing: string[] = [];
  const result: RetentionResult = { deleted: 0, failed: 0 };
  let processed = 0;
  setProgress('deleting', processed, paths.length);
  await mapLimit(paths, FILE_CONCURRENCY, async path => {
    if (result.interrupted) return;
    try {
      valid();
    } catch (error) {
      result.interrupted = error instanceof Error ? error.message : String(error);
      return;
    }
    try {
      const signal = AbortSignal.timeout(30_000);
      const deleted = isLegacyFloorImage(path) ? await deleteUploadedFile(path, signal) : await deleteImageFileOnly(path, signal);
      confirmedMissing.push(path);
      if (deleted) result.deleted++;
    } catch (error) {
      result.failed++;
      console.warn('[柏宝绘] 删除旧图失败', path, error);
    }
    setProgress('deleting', ++processed, paths.length);
  });
  markImagesMissing(confirmedMissing);
  return result;
}

function sameRules(a: ImageRetentionPolicy, b: ImageRetentionPolicy): boolean {
  return a.keepFloors === b.keepFloors && a.idleDays === b.idleDays
    && a.cleanUnmatched === b.cleanUnmatched;
}

export function retentionResultText(result: RetentionResult): string {
  const parts = [];
  if (result.deleted) parts.push(`已删除 ${result.deleted} 张旧图`);
  if (result.failed) parts.push(`${result.failed} 张删除失败`);
  if (result.reclassified) parts.push(`复核时跳过 ${result.reclassified} 张已不符合规则的图片`);
  if (result.interrupted) parts.push(result.interrupted);
  return parts.length ? parts.join('，') + '。' : '没有符合规则且仍存在的旧图。';
}

/** 一次清理包含检索、确认与删除，生命周期独立于图库和设置页。 */
export function runImageRetention(
  policy: ImageRetentionPolicy,
  confirm: (count: number, summary?: GalleryRetentionSummary) => Promise<boolean>,
  galleryPaths?: readonly string[],
): Promise<RetentionResult | undefined> {
  return withCleanupLock(false, async () => {
    const ctx = getContext();
    if (!ctx) throw new Error('酒馆尚未就绪');
    const previewRevision = revision;
    const evidence = makeEvidence();
    const plan = await scanImageReferences(ctx, policy, assertEnabled, 'scanning', undefined,
      (id, messages) => addEvidence(evidence, id, messages));
    const gallery = galleryPaths && new Set(galleryPaths.map(normalizeImagePath));
    const candidates = [...eligiblePaths(plan, evidence)].filter(path => !gallery || gallery.has(path));
    const paths = await existingImages(ctx, candidates, assertEnabled);
    const summary = galleryPaths && summarizeGallery(plan, galleryPaths);
    setProgress('confirming');
    if (!await confirm(paths.length, summary)) return;

    const confirmedRevision = revision;
    const canDelete = () => assertCanDelete(confirmedRevision);
    canDelete();
    // 只复核已确认路径的聊天引用。文件若已被别处删除，删除接口会返回 404。
    const confirmedContext = getContext();
    if (!confirmedContext) throw new Error('酒馆尚未就绪');
    const verifiedEvidence = makeEvidence();
    const verifiedPlan = paths.length
      ? await scanImageReferences(confirmedContext, policy, canDelete, 'verifying', new Set(paths),
        (id, messages) => addEvidence(verifiedEvidence, id, messages))
      : { keep: new Set<string>(), expire: new Set<string>() };
    const stillEligible = eligiblePaths(verifiedPlan, verifiedEvidence);
    const verified = paths.length
      ? (await existingImages(confirmedContext, paths, canDelete)).filter(path => stillEligible.has(path))
      : [];
    const result = await deletePaths(verified, canDelete);
    if (paths.length > verified.length) result.reclassified = paths.length - verified.length;
    if (!result.failed && !result.interrupted && !result.reclassified && previewRevision === confirmedRevision) {
      lastSweep = { time: Date.now(), revision: confirmedRevision, policy };
    }
    return result;
  });
}

/** An empty [] is also ST's unreadable/missing sentinel; require an actual saved chat header. */
async function readOwnerWithHeader(ctx: STContext, owner: SavedChat, expectedIntegrity?: string): Promise<STMessage[]> {
  const raw = await readJson(ctx, owner.avatar ? '/api/chats/get' : '/api/chats/group/get',
    owner.avatar ? { avatar_url: owner.avatar, file_name: owner.id } : { id: owner.id });
  if (!Array.isArray(raw) || !raw[0]?.chat_metadata || typeof raw[0].chat_metadata !== 'object'
    || (expectedIntegrity && raw[0].chat_metadata.integrity !== expectedIntegrity)
    || raw.some((entry, i) => i > 0 && typeof entry?.mes !== 'string')) {
    throw new Error('无法确认酒馆已保存删楼，图片暂时保留');
  }
  return raw.slice(1);
}

function imageReferencePaths(messages: readonly STMessage[]): Set<string> {
  return new Set(messages.flatMap(m => [...metadataImageEntries(m).map(entry => entry.path), ...nativeImageReferences(m)]));
}

/**
 * A positive reference can only preserve a file. Negative reads here never
 * participate in physical deletion; the fallback reads all lists and chats
 * again, since another client can write without incrementing our revision.
 */
async function protectNearbyReferences(
  ctx: STContext, active: SavedChat, candidates: Set<string>, valid: () => void,
): Promise<void> {
  valid();
  const siblings = active.avatar ? await savedAvatarChats(ctx, active.avatar, true) :
    (ctx.groups?.find(group => String(group.id) === active.groupId)?.chats ?? [])
      .filter(id => typeof id === 'string').map(id => ({ id, groupId: active.groupId }));
  valid();
  const here = chatKey(active);
  const visited = new Set<string>();
  for (const sibling of siblings) {
    if (visited.size >= CHAT_CONCURRENCY || !candidates.size) break;
    const key = chatKey(sibling);
    if (key === here || visited.has(key)) continue;
    valid();
    const messages = await readOwnerWithHeader(ctx, sibling);
    valid();
    visited.add(key);
    for (const path of imageReferencePaths(messages)) candidates.delete(path);
  }
}

export async function collectDeletedFloorImages(
  ctx: STContext, policy: ImageRetentionPolicy, valid: () => void,
  receipts = readDeletionReceipts(),
): Promise<void> {
  const active = currentChat(ctx);
  const integrity = ctx.chatMetadata?.integrity;
  if (!active || typeof integrity !== 'string' || !integrity || !receipts.length) return;
  const key = chatKey(active);
  // An open chat gives unsaved state as a second witness. The integrity slug prevents
  // a same-named but different/re-created chat from authorizing deletion.
  const pool = receipts.filter(row => floorOwnerKey(row) === key && row.integrity === integrity);
  if (!pool.length) return;
  const localPaths = imageReferencePaths(ctx.chat);
  const options = pool.filter(row => !localPaths.has(row.path));
  if (!options.length) return;
  const before = imageReferencePaths(await readOwnerWithHeader(ctx, active, integrity));
  const candidates = new Set(options.map(row => row.path).filter(path => !before.has(path)));
  if (!candidates.size) return;
  if (!ctx.characters || !Array.isArray(ctx.groups)) throw new Error('酒馆的角色和群聊列表尚未就绪');
  await protectNearbyReferences(ctx, active, candidates, valid);
  if (!candidates.size) return;
  const checked = await scanImageReferences(ctx, policy, valid, 'verifying', candidates, undefined, true);
  // Active chat is normally only scanned in memory; double-check its server state too.
  const persisted = imageReferencePaths(await readOwnerWithHeader(ctx, active, integrity));
  const localAfter = imageReferencePaths(ctx.chat);
  const safe = [...candidates].filter(path => !checked.keep.has(path) && !checked.expire.has(path)
    && !persisted.has(path) && !localAfter.has(path));
  valid();
  const result = await deletePaths(safe, valid);
  if (!result.failed && !result.interrupted) forgetDeletionReceipts(new Set(safe));
}

export function bindImageRetention(): void {
  const ctx = getContext();
  if (bound || !ctx) return;
  bound = true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let scheduledAt = 0;

  const schedule = () => {
    if (!settings.enabled || !settings.storage.retention.enabled) {
      clearTimeout(timer);
      timer = undefined;
      return;
    }
    const now = Date.now();
    const interval = lastSweep?.revision === revision ? DAY : AUTOMATIC_INTERVAL;
    const nextSweep = lastSweep && sameRules(settings.storage.retention, lastSweep.policy) ? lastSweep.time + interval : 0;
    const next = Math.max(now + AUTOMATIC_DELAY, nextSweep);
    // 持续聊天时保留已排好的时间，避免每条消息都把清理往后推。
    if (timer !== undefined && scheduledAt <= next) return;
    clearTimeout(timer);
    scheduledAt = next;
    timer = setTimeout(() => {
      timer = undefined;
      if (!settings.enabled || !settings.storage.retention.enabled) return;
      if (progress.value || isGenerating()) {
        schedule();
        return;
      }
      const policy = { ...settings.storage.retention };
      const snapshot = revision;
      const valid = () => {
        assertCanDelete(snapshot);
        const current = settings.storage.retention;
        if (!current.enabled || !sameRules(current, policy)) throw new Error('旧图清理规则已变更或暂停');
      };
      void withCleanupLock(true, async () => {
        const current = getContext();
        if (!current) throw new Error('酒馆尚未就绪');
        // Cheap gate: never fetch archived chats by timer unless the active chat itself
        // offers new, verifiable work. Old galleries are only read when explicitly diagnosed.
        const activeChat = currentChat(current);
        const local = makeEvidence();
        const localPlan: ImageReferencePlan = { keep: new Set(), expire: new Set() };
        if (activeChat) {
          addEvidence(local, activeChat, current.chat);
          planChatRetention(current.chat, policy.keepFloors, isIdle(current.chat, Date.now(), policy.idleDays), localPlan);
        }
        await collectDeletedFloorImages(current, policy, valid);
        const hasNewWork = [...eligiblePaths(localPlan, local)].some(path =>
          local.ownership.get(path) || local.detachedRolls.has(path));
        if (!hasNewWork) {
          lastSweep = { time: Date.now(), revision: snapshot, policy };
          return;
        }
        const evidence = makeEvidence();
        const plan = await scanImageReferences(current, policy, valid, 'scanning', undefined,
          (id, messages) => addEvidence(evidence, id, messages));
        const approved = eligiblePaths(plan, evidence);
        const candidates = [...approved].filter(path => evidence.detachedRolls.has(path) && !evidence.associations.has(path));
        const active = currentChat(current);
        if (active) {
          const owner = chatKey(active);
          const expire = [...approved].filter(path => {
            const links = evidence.associations.get(path);
            return evidence.ownership.get(path) && links?.length && links.every(link => link.chatKey === owner);
          });
          if (expire.length) {
            const present = await existingImages(current, expire, valid);
            if (present.length) {
              // Do not modify historical chats in the background. On the open chat, remove only
              // newly owned links and read them back before touching physical file/sidecar.
              await retireActiveImageRefs(current, owner, new Set(present), valid);
              const changed = await scanImageReferences(current, policy, valid, 'verifying', new Set(present));
              candidates.push(...present.filter(path => !changed.keep.has(path) && !changed.expire.has(path)));
            }
          }
        }
        const result = await deletePaths(await existingImages(current, candidates, valid), valid);
        if (!result.failed && !result.interrupted) {
          lastSweep = { time: Date.now(), revision: snapshot, policy };
        }
      }).catch(error => console.debug('[柏宝绘] 旧图清理稍后重试', error))
        .finally(schedule);
    }, next - now);
  };

  const invalidate = () => {
    revision++;
    schedule();
  };
  const events = ctx.eventTypes;
  for (const event of [
    events.CHAT_CHANGED, events.CHAT_CREATED, events.CHAT_DELETED, events.GROUP_CHAT_CREATED,
    events.GROUP_CHAT_DELETED, events.CHAT_RENAMED, events.MESSAGE_SENT, events.MESSAGE_DELETED,
    events.MESSAGE_EDITED, events.MESSAGE_UPDATED, events.MESSAGE_SWIPED, events.MESSAGE_SWIPE_DELETED, events.MESSAGE_RECEIVED,
  ]) {
    if (event) ctx.eventSource.on(event, invalidate);
  }

  scheduleSweep = schedule;
  onDeletionReceiptChange(invalidate);
  watch(
    () => [settings.enabled, settings.storage.retention.enabled,
      settings.storage.retention.keepFloors, settings.storage.retention.idleDays,
      settings.storage.retention.cleanUnmatched],
    schedule,
  );
  schedule();
}
