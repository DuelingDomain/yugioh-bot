/** Email checks for the sign-in waitlist card: a shape check that matches the server, and a domain typo suggestion. */

const LOCAL_ATOM = "[a-z0-9!#$%&'*+/=?^_`{|}~-]+";
const LOCAL_PART = new RegExp(`^${LOCAL_ATOM}(?:\\.${LOCAL_ATOM})*$`);
const HOST_LABEL = "[\\p{L}\\p{N}](?:[\\p{L}\\p{N}-]{0,61}[\\p{L}\\p{N}])?";
const DOMAIN = new RegExp(`^${HOST_LABEL}(?:\\.${HOST_LABEL})*\\.(?:\\p{L}{2,63}|xn--[a-z0-9-]{1,59})$`, "u");

/** The same rules `POST /api/waitlist` applies (it stays the authority), so a bad email is caught before a request. */
export function isCorrectEmail(value: string): boolean {
  const email = value.trim().toLowerCase();
  const at = email.lastIndexOf("@");
  if (email.length > 254 || at < 1) return false;
  return LOCAL_PART.test(email.slice(0, at)) && DOMAIN.test(email.slice(at + 1));
}

/** Common providers, as [name, ending]. aol.com and live.com are left out: too short, too many real neighbours. */
const COMMON: [string, string][] = [
  ["gmail", "com"], ["googlemail", "com"], ["hotmail", "com"], ["outlook", "com"],
  ["yahoo", "com"], ["icloud", "com"], ["proton", "me"], ["protonmail", "com"],
];
/** Mistyped endings of those providers. A real country ending (hotmail.ca, outlook.cz) is never touched. */
const TYPO_ENDINGS: Record<string, string[]> = {
  com: ["con", "cmo", "co", "om", "comm", "cm", "ocm", "vom", "xom", "cim", "cpm"],
  me: ["m"],
};
/** Real domains that sit close to a common one. */
const REAL_NEAR_MISSES = new Set(["mail.com", "email.com", "ymail.com", "cloud.com", "photon.com", "protonmail.ch"]);

/** Edit distance where swapping two neighbouring letters counts as one change (gmial -> gmail). */
function distance(a: string, b: string): number {
  const d: number[][] = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array<number>(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
    }
  }
  return d[a.length][b.length];
}

/**
 * A corrected address when the domain is a near miss of a common provider (gmial.com, gmail.con, hotmial.com), else null.
 * The name may differ by one change (two for the long names), and the ending must be right or a known mistyped ending.
 */
export function suggestEmail(value: string): string | null {
  const email = value.trim();
  const at = email.lastIndexOf("@");
  if (at < 1) return null;
  const domain = email.slice(at + 1).toLowerCase();
  const dot = domain.indexOf(".");
  if (dot < 1 || REAL_NEAR_MISSES.has(domain)) return null;
  const name = domain.slice(0, dot);
  const ending = domain.slice(dot + 1);
  let best: string | null = null;
  let bestDistance = Infinity;
  for (const [candidate, candidateEnding] of COMMON) {
    if (name === candidate && ending === candidateEnding) return null;
    if (ending !== candidateEnding && !TYPO_ENDINGS[candidateEnding]?.includes(ending)) continue;
    const away = distance(name, candidate);
    if (away <= (candidate.length + candidateEnding.length >= 12 ? 2 : 1) && away < bestDistance) { best = `${candidate}.${candidateEnding}`; bestDistance = away; }
  }
  return best ? `${email.slice(0, at)}@${best}` : null;
}
