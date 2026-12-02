import fs from 'node:fs';
import path from 'node:path';
import { Octokit, RequestError } from 'octokit';

/**
 * Disk-backed cache for GitHub repo lookups.
 *
 * Entries (data + ETag) persist in `.cache/github.json` between builds. Later
 * builds send `If-None-Match`, and a 304 doesn't count against the rate
 * limit. Requests are also deduped in memory within a single build.
 */

export interface Repo {
  fullName: string;
  htmlUrl: string;
  description: string | null;
  stars: number;
  watchers: number;
}

interface CacheEntry {
  etag?: string;
  data: Repo;
}

const CACHE_FILE = path.join(process.cwd(), '.cache', 'github.json');

const octokit = new Octokit({ auth: import.meta.env.GITHUB_TOKEN });
const inflight = new Map<string, Promise<Repo>>();

let disk: Record<string, CacheEntry> = {};
try {
  disk = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8'));
} catch {
  // no cache yet (or it's corrupt), start fresh
}

function persist() {
  fs.mkdirSync(path.dirname(CACHE_FILE), { recursive: true });
  fs.writeFileSync(CACHE_FILE, JSON.stringify(disk, null, 2));
}

async function fetchRepo(fullName: string): Promise<Repo> {
  const [owner, repo] = fullName.split('/');
  const cached = disk[fullName];

  try {
    const res = await octokit.rest.repos.get({
      owner,
      repo,
      headers: cached?.etag ? { 'if-none-match': cached.etag } : {},
    });

    const data: Repo = {
      fullName: res.data.full_name,
      htmlUrl: res.data.html_url,
      description: res.data.description,
      stars: res.data.stargazers_count,
      watchers: res.data.watchers_count,
    };
    disk[fullName] = { etag: res.headers.etag, data };
    persist();
    return data;
  } catch (err) {
    if (cached) {
      if (!(err instanceof RequestError && err.status === 304)) {
        // offline or rate-limited: serve the stale copy
        console.warn(`[github] failed to refresh ${fullName}, using cached copy: ${err}`);
      }
      return cached.data;
    }
    throw err;
  }
}

export function getRepo(fullName: string): Promise<Repo> {
  let p = inflight.get(fullName);
  if (!p) {
    p = fetchRepo(fullName);
    inflight.set(fullName, p);
  }
  return p;
}
