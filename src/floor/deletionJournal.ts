// Receipts belong to this browser/origin. If storage is unavailable, preserve files.
import { ownedImagePath } from './retentionPolicy';

export type FloorImageOwner = { id: string; avatar?: string; groupId?: string };
export type DeletionReceipt = FloorImageOwner & {
  path: string;
  generationId: string;
  integrity: string;
  state: 'attached' | 'neverAttached';
};
const KEY = 'st-baibai-image.floor-receipts.v1';
const LIMIT = 1200;
let listener: (() => void) | undefined;
export function onDeletionReceiptChange(callback: () => void): void { listener = callback; }
export const floorOwnerKey = ({ id, avatar, groupId }: FloorImageOwner) =>
  JSON.stringify([avatar ? 'character' : 'group', avatar ?? groupId, id]);

function valid(value: Partial<DeletionReceipt> | null): value is DeletionReceipt {
  return !!value && typeof value.id === 'string' && !!value.id
    && (typeof value.avatar === 'string' && !!value.avatar || typeof value.groupId === 'string' && !!value.groupId)
    && typeof value.integrity === 'string' && !!value.integrity
    && typeof value.generationId === 'string' && /^[a-z0-9]+$/i.test(value.generationId)
    && typeof value.path === 'string' && value.path.startsWith('user/images/')
    && ownedImagePath(value.path) === value.path
    && value.path.slice(value.path.lastIndexOf('/') + 1).includes('-' + value.generationId + '.')
    && (value.state === 'attached' || value.state === 'neverAttached');
}
export function readDeletionReceipts(): DeletionReceipt[] {
  try {
    const list = JSON.parse(globalThis.localStorage?.getItem(KEY) ?? '[]');
    return Array.isArray(list) ? list.slice(-LIMIT).filter(valid) : [];
  } catch { return []; }
}
export function saveDeletionReceipt(receipt: DeletionReceipt): void {
  if (!valid(receipt)) return;
  try {
    const remaining = readDeletionReceipts().filter(row => row.path !== receipt.path);
    globalThis.localStorage?.setItem(KEY, JSON.stringify([...remaining, receipt].slice(-LIMIT)));
  } catch { /* metadata failure must not fail a valid image save */ }
  listener?.();
}
export function forgetDeletionReceipts(paths: ReadonlySet<string>): void {
  if (!paths.size) return;
  try {
    globalThis.localStorage?.setItem(KEY, JSON.stringify(readDeletionReceipts().filter(row => !paths.has(row.path))));
  } catch { /* safe retry on next sweep */ }
}
