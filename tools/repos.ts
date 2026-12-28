// The GitHub repository of an app: archived, gone, and what its owner writes in it. Read with one GraphQL query per 25
// repositories, so the whole catalog costs a handful of requests.
import type { Recipe } from "./recipe.ts";

export interface Repo {
  /** Archived by its owner: read-only, no releases any more. The date when GitHub gives it. */
  archived: boolean;
  archivedAt?: string;
  description: string;
  readme: string;
  /** Published releases, newest first, without drafts and pre-releases. */
  releases: { at: string; text: string }[];
}

/** owner/name of the app's own repository: where its versions come from, or a homepage that is one. */
export function repoOf(r: Pick<Recipe, "install" | "homepage">): string | null {
  const vf = r.install.version_from;
  if (typeof vf === "object" && vf.type === "github") return vf.repo;
  return /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+?)\/?(?:[?#].*)?$/.exec(r.homepage)?.[1] ?? null;
}

const day = (v: unknown): string | undefined => (typeof v === "string" && /^\d{4}-\d{2}-\d{2}T/.test(v) ? v.slice(0, 10) : undefined);
const str = (v: unknown): string => (typeof v === "string" ? v : "");

/**
 * The repositories by the name asked for: null for one that does not exist (any more). One that could not be read is not
 * in the result, so a failure never looks like a repository that is gone. A renamed repository is followed by GitHub.
 */
export async function readRepos(names: string[], token: string, fetchFn: typeof fetch = fetch): Promise<Map<string, Repo | null>> {
  const out = new Map<string, Repo | null>();
  for (let i = 0; i < names.length; i += 25) {
    const part = names.slice(i, i + 25);
    const query = part.map((n, k) => {
      const [owner, name] = n.split("/");
      return `r${k}: repository(owner: ${JSON.stringify(owner)}, name: ${JSON.stringify(name)}) { isArchived archivedAt description readme: object(expression: "HEAD:README.md") { ... on Blob { text } } releases(first: 15, orderBy: {field: CREATED_AT, direction: DESC}) { nodes { publishedAt isPrerelease isDraft description } } }`;
    });
    let doc: any;
    try {
      const res = await fetchFn("https://api.github.com/graphql", { method: "POST", headers: { Authorization: `Bearer ${token}`, "User-Agent": "oar-catalog" }, body: JSON.stringify({ query: `{ ${query.join("\n")} }` }), signal: AbortSignal.timeout(60_000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      doc = await res.json();
    } catch (e) {
      console.log(`::warning::GitHub: ${part.length} repositories could not be read (${(e as Error).message})`);
      continue;
    }
    part.forEach((n, k) => {
      const r = doc?.data?.[`r${k}`];
      if (r) {
        const archivedAt = day(r.archivedAt);
        out.set(n, {
          archived: r.isArchived === true,
          ...(archivedAt && { archivedAt }),
          description: str(r.description),
          readme: str(r.readme?.text),
          releases: (r.releases?.nodes ?? []).filter((x: any) => !x.isDraft && !x.isPrerelease && day(x.publishedAt)).map((x: any) => ({ at: day(x.publishedAt)!, text: str(x.description) })),
        });
      } else if ((doc?.errors ?? []).some((e: any) => e.type === "NOT_FOUND" && e.path?.[0] === `r${k}`)) out.set(n, null);
    });
  }
  return out;
}

/** The dates (YYYY-MM-DD) of the last 100 published releases, without drafts and pre-releases, of the repositories that could be read. */
export async function readReleaseDates(names: string[], token: string, fetchFn: typeof fetch = fetch): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  for (let i = 0; i < names.length; i += 25) {
    const part = names.slice(i, i + 25);
    const query = part.map((n, k) => {
      const [owner, name] = n.split("/");
      return `r${k}: repository(owner: ${JSON.stringify(owner)}, name: ${JSON.stringify(name)}) { releases(first: 100, orderBy: {field: CREATED_AT, direction: DESC}) { nodes { publishedAt isPrerelease isDraft } } }`;
    });
    try {
      const res = await fetchFn("https://api.github.com/graphql", { method: "POST", headers: { Authorization: `Bearer ${token}`, "User-Agent": "oar-catalog" }, body: JSON.stringify({ query: `{ ${query.join("\n")} }` }), signal: AbortSignal.timeout(60_000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const doc: any = await res.json();
      part.forEach((n, k) => {
        const nodes = doc?.data?.[`r${k}`]?.releases?.nodes;
        if (Array.isArray(nodes)) out.set(n, nodes.filter((x) => !x.isDraft && !x.isPrerelease).map((x) => day(x.publishedAt)).filter((x) => x !== undefined));
      });
    } catch (e) {
      console.log(`::warning::GitHub: the releases of ${part.length} repositories could not be read (${(e as Error).message})`);
    }
  }
  return out;
}
