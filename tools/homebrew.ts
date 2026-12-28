// What Homebrew's public cask data says about an app that stopped. Homebrew marks a cask deprecated and later disabled,
// each with a date and a reason. Some reasons are about the app (its vendor stopped it), others only about Homebrew's own
// rules for casks (Gatekeeper, a download Homebrew cannot reach, its acceptance criteria). Only the first kind counts here.
//
// It is a sign and never a reason by itself: a person checks it with the vendor (docs/app-policy.md). One of several signs
// (tools/signals.ts). Used by tools/discontinued.ts (every day, for the whole catalog), tools/precheck.ts and tools/draft.ts (an app request) and
// tools/verify.ts (a recipe in a pull request).
export const CASKS = "https://formulae.brew.sh/api/cask.json";
/** Fewer casks than this is not the whole list (it held almost 8000 in December 2026). */
const MIN_CASKS = 1000;

/** Homebrew's reasons that say the app itself stopped, and what each means. Every other reason is Homebrew's own. */
export const STOPPED: Readonly<Record<string, string>> = {
  discontinued: "discontinued by its vendor",
  unmaintained: "not maintained by its vendor any more",
  no_longer_available: "no longer available from its vendor",
  moved_to_mas: "now only in the Mac App Store",
};
export const isStopped = (reason: unknown): reason is string => typeof reason === "string" && Object.hasOwn(STOPPED, reason);

/** The fields of a cask that are read here; the data is not ours, so each is checked before use. */
export interface CaskMark {
  token: string;
  old_tokens?: unknown;
  version?: unknown;
  deprecated?: unknown;
  deprecation_date?: unknown;
  deprecation_reason?: unknown;
  deprecation_replacement_cask?: unknown;
  disabled?: unknown;
  disable_date?: unknown;
  disable_reason?: unknown;
  disable_replacement_cask?: unknown;
}

export interface Stop {
  cask: string;
  /** A key of STOPPED. */
  reason: string;
  /** YYYY-MM-DD, when Homebrew first marked it for such a reason. */
  since?: string;
  /** Homebrew no longer installs it, not only warns. */
  disabled: boolean;
  /** The cask Homebrew names in its place. */
  replacement?: string;
}

const TOKEN_RE = /^[a-z0-9][a-z0-9@._+-]{0,63}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** The mark that says the app stopped, or null when Homebrew has none or marked the cask for a reason of its own. */
export function stopMark(c: CaskMark): Stop | null {
  const marks = [
    ...(c.disabled === true ? [{ reason: c.disable_reason, date: c.disable_date, replacement: c.disable_replacement_cask }] : []),
    ...(c.deprecated === true || c.disabled === true ? [{ reason: c.deprecation_reason, date: c.deprecation_date, replacement: c.deprecation_replacement_cask }] : []),
  ].filter((m) => isStopped(m.reason));
  if (!marks.length) return null;
  const since = marks.map((m) => m.date).filter((d): d is string => typeof d === "string" && DATE_RE.test(d)).sort()[0];
  const replacement = marks.map((m) => m.replacement).find((r): r is string => typeof r === "string" && TOKEN_RE.test(r));
  return { cask: c.token, reason: marks[0]!.reason as string, ...(since && { since }), disabled: c.disabled === true, ...(replacement && { replacement }) };
}

/** Homebrew's own reason for a mark that does not say the app stopped, as one short line; null without such a mark. */
export function otherMark(c: CaskMark): string | null {
  if ((c.deprecated !== true && c.disabled !== true) || stopMark(c)) return null;
  const reason = c.disabled === true ? c.disable_reason : c.deprecation_reason;
  return typeof reason === "string" ? reason.replace(/[^\w ,.'-]/g, " ").slice(0, 120) : "no reason given";
}

/** "Homebrew marks its cask `arc` as discontinued by its vendor since 2026-12-22", for a sentence or a list. */
export function stopText(s: Stop): string {
  return `Homebrew marks its cask \`${s.cask}\` as ${STOPPED[s.reason]}${s.since ? ` since ${s.since}` : ""}${s.replacement ? `, replaced by \`${s.replacement}\`` : ""}`;
}

async function get(url: string): Promise<Response> {
  let why = "";
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(60_000) });
      if (res.ok || res.status === 404) return res;
      why = `HTTP ${res.status}`;
    } catch (e) {
      why = (e as Error).message;
    }
    if (attempt < 3) await new Promise((r) => setTimeout(r, attempt * 5_000));
  }
  throw new Error(`cannot read ${url}: ${why}`);
}

/** Every cask. Throws when the list cannot be read or is too short to be all of them. */
export async function readCasks(): Promise<CaskMark[]> {
  const res = await get(CASKS);
  const list = res.ok ? ((await res.json()) as unknown) : null;
  if (!Array.isArray(list) || list.length < MIN_CASKS) throw new Error(`${CASKS} does not hold the list of casks`);
  return list as CaskMark[];
}

/** One cask, or null when Homebrew has none with this name. */
export async function readCask(token: string): Promise<CaskMark | null> {
  const res = await get(`https://formulae.brew.sh/api/cask/${encodeURIComponent(token)}.json`);
  return res.ok ? ((await res.json()) as CaskMark) : null;
}
