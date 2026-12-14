/** Helpers for the built-in ideas: plain string work, no model. */
export const lower = (s) => s.charAt(0).toLowerCase() + s.slice(1);
export const list = (names) => (names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`);
export const sentence = (s) => {
  const t = s.trim().replace(/\s+/g, ' ');
  if (!t) return '';
  return `${t.charAt(0).toUpperCase()}${t.slice(1)}${/[.!?…]$/.test(t) ? '' : '.'}`;
};

/** A different starting point each time, so asking again gives new ideas. */
export function shuffled(items, random = Math.random) {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}
