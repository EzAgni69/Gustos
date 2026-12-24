/**
 * Gusto API Gateway — POS software updates
 *
 *   GET /api/v1/pos/update?current=1.0.0   (X-POS-API-Key; x-outlet-id or ?outletId=)
 *
 * Each restaurant's POS launcher asks this when it starts and every 30 minutes.
 * The answer names the version it should be running and where to download it;
 * the launcher downloads it from GitHub Releases, checks the SHA-256 given
 * here, and installs it the next time the POS starts (or when a manager taps
 * "Install now"). Data (`data/`) and the branch's `.env` are never touched.
 *
 * Releases are GitHub releases tagged `pos-v<version>` with the assets
 * `gusto-pos-update-<version>.tar.gz` and `….tar.gz.sha256`
 * (built by .github/workflows/pos-release.yml).
 *
 * Rollout controls (Railway variables, no redeploy of the POS needed):
 *   POS_UPDATE_PAUSED=true      stop offering updates
 *   POS_UPDATE_VERSION=1.2.0    every POS runs exactly this version, also to
 *                               roll back to an older one
 *   POS_UPDATE_REPO=owner/repo  where releases are published (default below)
 *   GITHUB_TOKEN                optional, raises GitHub's API rate limit
 *   POS_UPDATE_GITHUB_API       GitHub API base URL (tests point it at a stand-in)
 */

import type { FastifyInstance } from "fastify";
import { success } from "../utils/response.js";
import { authenticatePos, header } from "../utils/pos-auth.js";

const DEFAULT_REPO = "EzAgni69/Gustos";
const TAG_PREFIX = "pos-v";
const CACHE_MS = 5 * 60_000;

export interface PosRelease {
  version: string;
  url: string;
  sha256: string;
  size: number;
  notes: string;
  publishedAt: string;
}

const VERSION_RE = /^\d+\.\d+\.\d+$/;

/** Numeric x.y.z comparison: negative when a < b. */
export function compareVersions(a: string, b: string): number {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

/**
 * Decide what a POS on `current` should do, given the published releases.
 * Pure, so the rollout rules can be tested without GitHub.
 */
export function chooseTarget(
  releases: PosRelease[],
  current: string | undefined,
  opts: { paused?: boolean; pinned?: string }
): { target: PosRelease | null; install: boolean; reason: string } {
  if (opts.paused) return { target: null, install: false, reason: "Updates are paused" };

  let target: PosRelease | null = null;
  if (opts.pinned) {
    target = releases.find((r) => r.version === opts.pinned) ?? null;
    if (!target) return { target: null, install: false, reason: `Pinned version ${opts.pinned} is not published` };
  } else {
    target = [...releases].sort((a, b) => compareVersions(b.version, a.version))[0] ?? null;
    if (!target) return { target: null, install: false, reason: "No POS release has been published yet" };
  }

  if (!current || !VERSION_RE.test(current)) {
    return { target, install: true, reason: "Current version unknown" };
  }
  if (target.version === current) return { target, install: false, reason: "Up to date" };
  if (!opts.pinned && compareVersions(target.version, current) < 0) {
    // Never downgrade unless an exact version is pinned
    return { target, install: false, reason: "This POS is newer than the latest release" };
  }
  return { target, install: true, reason: opts.pinned ? `Pinned to ${opts.pinned}` : `Version ${target.version} is available` };
}

// ─── GitHub release lookup (cached) ───

interface GithubAsset {
  name: string;
  size: number;
  browser_download_url: string;
}
interface GithubRelease {
  tag_name: string;
  draft: boolean;
  prerelease: boolean;
  body: string | null;
  published_at: string | null;
  assets: GithubAsset[];
}

/** After a failed look-up GitHub is left alone for this long. */
const RETRY_MS = 60_000;

let cache: { at: number; releases: PosRelease[] } | null = null;
let failedAt = 0;
let looking: Promise<PosRelease[]> | null = null;
const shaCache = new Map<string, string>();

async function githubJson<T>(url: string): Promise<T> {
  const headers: Record<string, string> = { Accept: "application/vnd.github+json", "User-Agent": "gusto-pos-update" };
  if (process.env.GITHUB_TOKEN) headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new Error(`GitHub answered ${res.status}`);
  return (await res.json()) as T;
}

async function readSha256(asset: GithubAsset): Promise<string | null> {
  const cached = shaCache.get(asset.browser_download_url);
  if (cached) return cached;
  const res = await fetch(asset.browser_download_url, { signal: AbortSignal.timeout(10_000) });
  if (!res.ok) return null;
  const hash = (await res.text()).trim().split(/\s+/)[0]?.toLowerCase() ?? "";
  if (!/^[0-9a-f]{64}$/.test(hash)) return null;
  shaCache.set(asset.browser_download_url, hash);
  return hash;
}

/** Every till asks at opening time: one look-up serves them all, and a slow GitHub never keeps them waiting twice. */
export async function loadReleases(): Promise<PosRelease[]> {
  if (cache && Date.now() - cache.at < CACHE_MS) return cache.releases;
  if (Date.now() - failedAt >= RETRY_MS) {
    looking ??= fetchReleases()
      .catch((err) => {
        failedAt = Date.now();
        throw err;
      })
      .finally(() => { looking = null; });
  }
  if (cache) {
    looking?.catch(() => undefined);
    return cache.releases; // the last good list, while a new one is on its way
  }
  if (!looking) throw new Error("GitHub did not answer a moment ago");
  return looking;
}

async function fetchReleases(): Promise<PosRelease[]> {
  const repo = process.env.POS_UPDATE_REPO || DEFAULT_REPO;
  const apiBase = (process.env.POS_UPDATE_GITHUB_API || "https://api.github.com").replace(/\/+$/, "");
  const list = await githubJson<GithubRelease[]>(`${apiBase}/repos/${repo}/releases?per_page=50`);
  const releases: PosRelease[] = [];
  for (const r of list) {
    if (r.draft || r.prerelease || !r.tag_name.startsWith(TAG_PREFIX)) continue;
    const version = r.tag_name.slice(TAG_PREFIX.length);
    if (!VERSION_RE.test(version)) continue;
    const bundle = r.assets.find((a) => a.name === `gusto-pos-update-${version}.tar.gz`);
    const shaAsset = r.assets.find((a) => a.name === `gusto-pos-update-${version}.tar.gz.sha256`);
    if (!bundle || !shaAsset) continue;
    const sha256 = await readSha256(shaAsset);
    if (!sha256) continue;
    releases.push({
      version,
      url: bundle.browser_download_url,
      sha256,
      size: bundle.size,
      notes: (r.body ?? "").slice(0, 2000),
      publishedAt: r.published_at ?? "",
    });
  }
  cache = { at: Date.now(), releases };
  return releases;
}

export async function posUpdateRoutes(fastify: FastifyInstance) {
  fastify.get("/api/v1/pos/update", async (request, reply) => {
    const { current, outletId } = request.query as { current?: string; outletId?: string };
    const ctx = await authenticatePos(request, reply, outletId ?? header(request, "x-outlet-id"));
    if (!ctx) return reply;

    let releases: PosRelease[];
    try {
      releases = await loadReleases();
    } catch (err) {
      request.log.warn({ err }, "[PosUpdate] Could not read releases");
      return reply.status(503).send({ success: false, message: "Release list is unavailable right now" });
    }

    const decision = chooseTarget(releases, current, {
      paused: process.env.POS_UPDATE_PAUSED === "true",
      pinned: process.env.POS_UPDATE_VERSION?.trim() || undefined,
    });
    request.log.info(
      { outletId: ctx.outletId, current, target: decision.target?.version, install: decision.install },
      "[PosUpdate] Check"
    );

    return reply.send(
      success({
        current: current ?? null,
        install: decision.install,
        reason: decision.reason,
        release: decision.target,
      })
    );
  });
}
