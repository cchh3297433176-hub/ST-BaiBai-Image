export type DrawingWorldSelection = Record<string, Record<string, string>>;
export function normalizeDrawingWorldSelection(raw: unknown): DrawingWorldSelection {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Array<[string, Record<string, string>]> = [];
  for (const [book, entries] of Object.entries(raw)) {
    if (!book || !entries || typeof entries !== 'object' || Array.isArray(entries)) continue;
    const list = Object.entries(entries).filter((x): x is [string, string] =>
      /^\d+$/.test(x[0]) && typeof x[1] === 'string' && /^[0-9a-f]{64}$/.test(x[1]));
    if (list.length) out.push([book, Object.fromEntries(list)]);
  }
  return Object.fromEntries(out);
}
