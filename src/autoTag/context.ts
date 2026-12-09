import { getContext } from '@/st/context';
import { normalizeDrawingWorldSelection, type DrawingWorldSelection } from './worldSelection';

export function buildWorldInfoSystem(worldInfo: string): string {
  return `【世界设定(显式选中的世界书条目，只读参考)】
务必与以下设定保持一致,不得编造与其矛盾的内容;但设定本身不是本轮发生的事,不要写进输出。

${worldInfo.trim()}`;
}

/** Drawing-only allowlist. Read by filename/UID, never evaluate ST activations or write world settings. */
type WorldRow = {
  uid?: unknown; comment?: unknown; name?: unknown; remark?: unknown;
  key?: unknown; keysecondary?: unknown; content?: unknown;
};

export interface DrawingWorldEntry { uid: string; label: string; identity: string }
interface LoadedDrawingWorldEntry extends DrawingWorldEntry { content: string }

async function requestDrawingWorld(path: string, data: object): Promise<unknown> {
  const st = getContext();
  if (!st) throw new Error('酒馆世界书接口不可用');
  const response = await fetch('/api/worldinfo/' + path, {
    method: 'POST', headers: st.getRequestHeaders(), body: JSON.stringify(data),
  });
  if (!response.ok) throw new Error('无法读取世界书目录或条目');
  return response.json();
}
export async function listDrawingWorldBooks(): Promise<{ name: string; isPrimary: boolean }[]> {
  const ctx = getContext();
  const helper = (globalThis as { TavernHelper?: { getCharWorldbookNames?: (x: string) => {primary?: unknown} } }).TavernHelper;
  const character = ctx?.characterId === undefined ? null : ctx.characters?.[Number(ctx.characterId)];
  const data = character?.data as { extensions?: { world?: unknown } } | undefined;
  let primary = data?.extensions?.world;
  try { primary = helper?.getCharWorldbookNames?.('current')?.primary ?? primary; } catch { /* use native card metadata */ }
  const result = await requestDrawingWorld('list', {});
  if (!Array.isArray(result)) throw new Error('酒馆世界书目录格式不受支持');
  return [...new Set<string>(result.flatMap(row => typeof row?.file_id === 'string' ? [row.file_id] : []))]
    .map(name => ({ name, isPrimary: name === primary }));
}
export async function worldBookEntryIdentity(entry: WorldRow): Promise<string> {
  if (!globalThis.crypto?.subtle) throw new Error('世界书白名单需要 HTTPS 或本机安全环境');
  const material = new TextEncoder().encode(JSON.stringify([
    entry.comment ?? null, entry.name ?? null, entry.remark ?? null, entry.key ?? null,
    entry.keysecondary ?? null, entry.content ?? null,
  ]));
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', material)), byte => byte.toString(16).padStart(2, '0')).join('');
}
async function readDrawingWorldBook(book: string): Promise<Array<[string, WorldRow]>> {
  const raw = await requestDrawingWorld('get', { name: book }) as { entries?: unknown } | null;
  if (!raw?.entries || typeof raw.entries !== 'object') throw new Error('世界书条目格式不受支持');
  const unique = new Map<string, WorldRow>();
  const conflicting = new Set<string>();
  for (const [key, row] of Object.entries(raw.entries)) {
    if (!row || typeof row !== 'object') continue;
    const entry = row as WorldRow;
    const uid = String(entry.uid ?? key);
    if (!/^\d+$/.test(uid)) continue;
    if (unique.has(uid)) conflicting.add(uid);
    unique.set(uid, entry);
  }
  return [...unique].filter(([uid]) => !conflicting.has(uid));
}
async function drawingRow(uid: string, entry: WorldRow): Promise<LoadedDrawingWorldEntry> {
  const labels = [entry.name, entry.comment, entry.remark].filter((x): x is string => typeof x === 'string' && Boolean(x.trim()));
  if (Array.isArray(entry.key)) labels.push(...entry.key.filter((x): x is string => typeof x === 'string'));
  return {
    uid, label: [...new Set(labels)].join(' · ') || `条目 ${uid}`,
    identity: await worldBookEntryIdentity(entry), content: typeof entry.content === 'string' ? entry.content : '',
  };
}
export async function loadDrawingWorldBookEntries(book: string): Promise<DrawingWorldEntry[]> {
  return Promise.all((await readDrawingWorldBook(book)).map(async ([uid, entry]) => {
    const { label, identity } = await drawingRow(uid, entry);
    return { uid, label, identity };
  }));
}
export function setWorldBookSelection(selection: DrawingWorldSelection | undefined, book: string, entries: DrawingWorldEntry[], selected: boolean): DrawingWorldSelection {
  const next = new Map(Object.entries(normalizeDrawingWorldSelection(selection)));
  const picked = new Map(Object.entries(next.get(book) ?? {}));
  for (const { uid, identity } of entries) {
    if (selected) picked.set(uid, identity);
    else picked.delete(uid);
  }
  if (picked.size) next.set(book, Object.fromEntries(picked));
  else next.delete(book);
  return normalizeDrawingWorldSelection(Object.fromEntries(next));
}
export async function fetchDrawingWorldInfo(enabled: boolean, raw: unknown): Promise<string> {
  if (!enabled) return '';
  const selected = Object.entries(normalizeDrawingWorldSelection(raw));
  if (!selected.length) return '';
  const available = new Set((await listDrawingWorldBooks()).map(({name}) => name));
  const sections: string[] = [];
  for (const [book, ids] of selected) {
    if (!available.has(book)) continue;
    const rows = await readDrawingWorldBook(book);
    const approved = await Promise.all(rows.filter(([uid]) => Object.hasOwn(ids, uid)).map(([uid, row]) => drawingRow(uid, row)));
    const text = approved.filter(({uid, identity}) => ids[uid] === identity).map(({content}) => content.trim()).filter(Boolean);
    if (text.length) sections.push(`【${book}】\n${text.join('\n\n')}`);
  }
  return sections.join('\n\n');
}
