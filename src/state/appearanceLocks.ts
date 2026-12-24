import type { CharTagEntry, CharTagField } from './charTags';

export type TagLock = { field: CharTagField | 'raw'; tag: string; mode?: 'setting' | 'absolute' };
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
  // Unversioned pins were always absolute. Never silently relax existing user choices.
  return lockOptions(entry).flatMap<TagLock>(l => {
    const saved = raw.find(r => r?.field === l.field && r.tag === l.tag);
    if (!saved) return [];
    return [saved.mode === 'setting' ? {...l, mode:'setting'} : l];
  });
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
// Only per-frame visibility, never a second appearance library.
export function hiddenTags(raw: unknown): {hidden?: string[]} {
  if (!Array.isArray(raw)) return {};
  const hidden = raw.slice(0,48).filter((t): t is string =>
    typeof t === 'string' && t.length <= 160 && !!t.trim() && !/[<>\r\n]/.test(t)).map(t => t.trim());
  return hidden.length ? {hidden} : {};
}

const wig = /^(?!(?:holding|removing|removed|no|without|carrying|discarded) )(?:[a-z]+ ){0,4}wig$/;
const wornWig = /\b(?:wears|wearing|in) (?:a |an )?[^,.]{0,32}wig\b/i;
const bun = /^(?:hair buns?|double bun|double hair bun|single hair bun|topknot|updo|chignon|messy bun|high bun|low bun|braided bun)$/;
const fullCover = /^(?:hair hidden|hidden hair|covered hair|hair covered|full helmet|full-face helmet|full face helmet|bald cap)$/;
const eyeCover = /^(?:closed eyes|blindfold|eyes covered|covered eyes|opaque goggles|opaque sunglasses|hair over eyes)$/;
const contacts = /^(?:(?:colored|coloured|color) )?contact lenses$/;
const temporaryHair = (s:string) => tagsOf(s).some(t => wig.test(key(t)) || bun.test(key(t)) || fullCover.test(key(t)));

// A temporary hairpiece must not be replayed as a permanent change in later floors.
export function temporaryChange(field: string, value: string, locks: TagLock[]) {
  if (!locks.some(l => l.mode === 'setting')) return false;
  if (field === 'eyes') return tagsOf(value).some(t => contacts.test(key(t)) || eyeCover.test(key(t)));
  if (field === 'hair' || field === 'raw' || field === 'extra' || field === 'nl') {
    return temporaryHair(value) || wornWig.test(value) || /\bhair (?:in|into) (?:a )?bun\b/i.test(value);
  }
  return false;
}

type Subject = {name: string; tag: string; nl: string; hidden?: string[]};
const lengthWords = /\b(?:(?:very|absurdly|extremely|super) )?(?:long|short|medium|(?:shoulder|waist|floor|chin|knee|hip)[ -]length)(?=[ -](?:[a-z]+[ -]){0,3}hair(?:ed)?\b)[ -]/gi;
const colorWords = /\b(?:(?:light|dark|pale) )?(?:black|white|blue|red|grey|gray|green|pink|brown|purple|orange|yellow|gold|silver|blonde?|auburn|platinum blonde|teal|aqua|violet|hazel|amber)(?=[ -](?:[a-z]+[ -]){0,2}(?:hair|eyes)\b)[ -]/gi;

function visibleNl(text: string, omit: TagLock[], active: string[], visible: string[]) {
  if (!text || !omit.length) return lockedNl(text,active);
  let nl = text;
  for (const l of omit) {
    const family = group(l.tag);
    const replacement = family && visible.find(t => group(t) === family);
    if (replacement) {
      nl = lockedNl(nl,[replacement]);
    } else if (family === 'length') {
      nl = nl.replace(lengthWords,'');
    } else if (family === 'color-hair' || family === 'color-eyes') {
      nl = nl.replace(colorWords, (s, start:number, input:string) => {
        const noun = input.slice(start+s.length).match(/\b(hair|eyes)\b/i)?.[1].toLowerCase();
        return 'color-' + noun === family ? '' : s;
      });
    } else {
      const escaped = key(l.tag).replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
      if (escaped) nl = nl.replace(new RegExp('\\b'+escaped+'\\b','gi'),'');
    }
  }
  return lockedNl(nl.replace(/ +/g,' ').trim(),active);
}

// No inference from another subject or from an entire floor. The same decision
// must survive serializing the image and clicking redraw after a scene change.
export function protectCharacter<T extends Subject>(c: T, entries: CharTagEntry[]): T {
  const pins = entries.find(e => e.name === c.name.trim())?.tagLocks;
  if (!pins?.length) return c;
  // Models sometimes put length and color in a single tag ("short black hair").
  const parts = tagsOf(c.tag).flatMap(t => {
    const pair = key(t).match(/^((?:very |absurdly |extremely |super )?(?:long|short)|medium) (.+ hair)$/);
    return pair && group(pair[2]) === 'color-hair' ? [pair[1] + ' hair',pair[2]] : [t];
  });
  const keys = parts.map(key);
  const obscured = new Set(c.hidden?.map(key));
  const hasWig = keys.some(k=>wig.test(k)) || wornWig.test(c.nl);
  const up = (keys.some(k=>bun.test(k)) || /\b(?:in|into) (?:a )?(?:high |low |messy )?bun\b/i.test(c.nl))
    && !keys.some(k=>/^(?:half updo|half-up half-down|half up half down|hair down|half bun)$/.test(k));
  const covered = keys.some(k=>fullCover.test(k));
  const eyesHidden = keys.some(k=>eyeCover.test(k));
  const lenses = keys.some(k=>contacts.test(k));
  const omitted = pins.filter(l => {
    if (l.mode !== 'setting') return false;
    const family = group(l.tag);
    if (obscured.has(key(l.tag))) return true;
    if (family === 'length' && up) return true;
    if ((l.field === 'hair' || family === 'length' || family === 'color-hair') && (covered || hasWig)) return true;
    return family === 'color-eyes' && (eyesHidden || lenses);
  });
  const active = pins.filter(l => !omitted.includes(l)).map(l => l.tag);
  if (!omitted.length) return {...c,tag:lockedTags(parts.join(', '),active),nl:lockedNl(c.nl,active)};
  const hidden = new Set(omitted.map(l=>key(l.tag)));
  const families = new Set(omitted.map(l=>group(l.tag)));
  const visible = parts.filter(t => {
    const family = group(t);
    if (!families.has(family)) return true;
    if (family === 'length' && (up || covered)) return false;
    if (family === 'color-hair' && covered) return false;
    if (family === 'color-eyes' && eyesHidden) return false;
    return !hidden.has(key(t));
  });
  return {...c, tag:lockedTags(visible.join(', '),active) || 'person',
    nl:visibleNl(c.nl,omitted,active,visible)};
}
