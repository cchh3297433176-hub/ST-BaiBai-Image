import type { CharTagEntry, CharTagField } from './charTags';

export type TagLock = { field: CharTagField | 'raw'; tag: string };
type Looks = Pick<CharTagEntry, 'fields' | 'raw' | 'nl'>;
export const tagsOf = (s: string) => s.split(/[,，]/).map(t => t.trim()).filter(Boolean);
const key = (s: string) => s.toLowerCase().replace(/^[{[(]+|[}\])]+$/g, '').replace(/^(?:[\d.]+::)|::$/g,'').replace(/[_\s]+/g,' ').trim();
const hairLength = /^(?:(?:very |absurdly |extremely |super )?(?:long|short)|medium|shoulder length|waist length|floor length|chin length|knee length|hip length) hair$/;
const color = /^(?:light |dark |pale )?(?:black|white|blue|red|grey|gray|green|pink|brown|purple|orange|yellow|gold|silver|blonde?|auburn|platinum blonde|teal|aqua|violet|hazel|amber) (hair|eyes)$/;
function group(s: string) {
  const k = key(s);
  if (hairLength.test(k) || k === 'bald') return 'length';
  const c = k.match(color);
  if (c) return 'color-' + c[1];
  if (/^(?:flat chest|(?:small|medium|large|huge|gigantic) breasts)$/.test(k)) return 'bust';
  return '';
}
export function lockOptions(value: Looks): TagLock[] {
  const fields = Object.entries(value.fields).filter(([, v]) => v.trim());
  return (fields.length ? fields : [['raw', value.raw]]).flatMap(([field, s]) =>
    [...new Set(tagsOf(s))].map(tag => ({field: field as TagLock['field'], tag})));
}
export function validLocks(entry: Looks, raw: unknown): TagLock[] {
  if (!Array.isArray(raw) || !raw.length) return [];
  return lockOptions(entry).filter(l => raw.some(r => r?.field === l.field && r.tag === l.tag));
}
export function lockedTags(text: string, required: string[], all = required): string {
  if (!all.length) return text;
  const keep = new Set(all.map(key));
  const groups = new Set(all.map(group).filter(Boolean));
  const parts = tagsOf(text).filter(t => keep.has(key(t)) || !groups.has(group(t)));
  for (const tag of required) if (!parts.some(t => key(t) === key(tag))) parts.push(tag);
  return parts.join(', ');
}
function lockedNl(text: string, tags: string[]) {
  if (!text || !tags.length) return text;
  const byGroup = new Map(tags.map(t => [group(t),key(t)]));
  if (byGroup.has('length')) {
    text = text.replace(/\b(?:very |absurdly |extremely |super )?(?:long|short|medium|shoulder[- ]length|waist[- ]length)(?= (?:[a-z]+ ){1,2}hair\b)/gi,
      byGroup.get('length')!.replace(/ hair$/, ''));
  }
  return text.replace(/\b(?:(?:very |absurdly |extremely |super |light |dark |pale )?[a-z]+(?:[- ]length)?) (?:hair|eyes)\b/gi,
    s => byGroup.get(group(s)) && group(s) ? byGroup.get(group(s))! : s);
}
export function protectLooks<T extends Looks>(v: T, locks: TagLock[] = []): T {
  if (!locks.length) return v;
  const all = locks.map(l => l.tag);
  const fields = {...v.fields};
  const isRaw = locks.some(l => l.field === 'raw');
  // A new structured draft may replace a legacy raw string. Keep its unlocked edits.
  const fallback = Object.values(fields).filter(Boolean).join(', ');
  for (const f of Object.keys(fields) as CharTagField[]) {
    fields[f] = isRaw ? '' : lockedTags(fields[f], locks.filter(l => l.field === f).map(l => l.tag), all);
  }
  return {...v, fields, raw: lockedTags(isRaw && fallback ? fallback : v.raw, isRaw ? all : [], all), nl: lockedNl(v.nl, all)};
}
// Match named blocks only. Never add an off-camera player's appearance to the base prompt.
export function protectCharacter<T extends {name: string; tag: string; nl: string}>(c: T, entries: CharTagEntry[]): T {
  const tags = entries.find(e => e.name === c.name.trim())?.tagLocks?.map(l => l.tag);
  return tags?.length ? {...c, tag: lockedTags(c.tag, tags), nl: lockedNl(c.nl, tags)} : c;
}
