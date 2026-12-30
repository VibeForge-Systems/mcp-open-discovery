import axios, { type AxiosInstance } from 'axios';

import type {
  MarketplaceListing,
  MarketplaceListingsResponse,
  MarketplacePlugin,
  PluginUpdateAvailability,
} from '../../types';
import { createLogger } from '../../utils';

const logger = createLogger('MARKETPLACE_CLIENT');

/**
 * THE CATALOGUE IS GET /api/listings, AND OD READS ALL OF IT.
 *
 * This client used to call GET /api/plugins/available — a route mcp-od-marketplace has never
 * served. Discovery against a real marketplace got a 404 and an empty catalogue, and because the
 * path appeared in exactly one place and no test pinned it, nobody noticed. The package-first
 * listing route is the canonical one; OD moves to it rather than the marketplace growing a legacy
 * alias beside it.
 *
 * Three properties of that route decide how this file reads it:
 *
 *   - It PAGINATES, and clamps limit to 100. Reading only the first page would make every package
 *     past it invisible, and checkForUpdates would answer "no update available" for all of them —
 *     the worst failure available, because nothing errors. So every page is read, at the maximum.
 *   - Its default sort is {updatedAt: -1}: mutable and not unique, so a family touched between two
 *     page requests is skipped or seen twice. sort=package is a total order on a unique index.
 *   - A family's latestVersion and its capability rollup both count DRAFTS. Only the latest
 *     PUBLISHED release describes something installable, so that is all this maps.
 */

/** The server's own clamp. Asking for less multiplies requests against its rate limiter. */
const PAGE_SIZE = 100;
/** A hard stop on a runaway or dishonest page count: 100 pages of 100 is 10,000 families. */
const MAX_PAGES = 100;

/** What reading the catalogue may cost, whatever the marketplace at the other end does. */
export interface CatalogueLimits {
  /** Largest single page. */
  maxPageBytes: number;
  /** Largest sum of all pages. */
  maxTotalBytes: number;
  /** Longest one page may take. */
  pageTimeoutMs: number;
  /** Longest the whole catalogue may take. */
  totalTimeoutMs: number;
}

const DEFAULT_CATALOGUE_LIMITS: CatalogueLimits = {
  maxPageBytes: 8 * 1024 * 1024,
  maxTotalBytes: 64 * 1024 * 1024,
  pageTimeoutMs: 30_000,
  totalTimeoutMs: 120_000,
};

export interface MarketplaceClientConfig {
  baseUrl: string;
  token: string | null;
  limits?: Partial<CatalogueLimits>;
}

/** A JSON body, or null when it is not JSON. */
function parseJson(body: Buffer): unknown {
  try {
    return JSON.parse(body.toString('utf8'));
  } catch {
    return null;
  }
}

/**
 * Drops trailing slashes. A backward scan, not /\/+$/: that pattern backtracks quadratically on a
 * long run of slashes that does not end the string, and this class is exported, so the value may
 * come from a caller's untrusted input rather than this server's own MARKETPLACE_URL.
 */
function normalizeBaseUrl(baseUrl: string): string {
  let end = baseUrl.length;
  while (end > 0 && baseUrl.charCodeAt(end - 1) === 0x2f /* / */) {
    end -= 1;
  }
  return baseUrl.slice(0, end);
}

function compareSemver(left: string, right: string): number {
  const leftParts = left.split(/[-.]/).map((part) => Number.parseInt(part, 10) || 0);
  const rightParts = right.split(/[-.]/).map((part) => Number.parseInt(part, 10) || 0);
  const length = Math.max(leftParts.length, rightParts.length);
  for (let index = 0; index < length; index += 1) {
    const delta = (leftParts[index] ?? 0) - (rightParts[index] ?? 0);
    if (delta !== 0) {
      return delta;
    }
  }
  return 0;
}

/** OD's TrustedKeyType. Anything else a catalogue sends is reported as null, not passed through. */
function normalizeSignedBy(value: unknown): MarketplacePlugin['signedBy'] {
  return value === 'vibeforge' || value === 'enterprise' ? value : null;
}

function count(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

export class MarketplaceClient {
  private readonly http: AxiosInstance;
  private readonly baseUrl: string;
  private readonly limits: CatalogueLimits;

  constructor(config: MarketplaceClientConfig) {
    this.baseUrl = normalizeBaseUrl(config.baseUrl);
    this.limits = { ...DEFAULT_CATALOGUE_LIMITS, ...config.limits };
    this.http = axios.create({
      baseURL: this.baseUrl,
      responseType: 'arraybuffer',
      timeout: this.limits.pageTimeoutMs,
      maxContentLength: this.limits.maxPageBytes,
      // MARKETPLACE_URL names the marketplace. An answer that points somewhere else is not it, and
      // following one would let the marketplace choose what this server connects to.
      maxRedirects: 0,
      ...(config.token ? { headers: { Authorization: `Bearer ${config.token}` } } : {}),
    });
  }

  /** One page of the catalogue as bytes, or an error that says which bound or answer stopped it. */
  private async readPage(page: number, deadline: AbortSignal): Promise<Buffer> {
    try {
      const response = await this.http.get<Buffer>('/api/listings', {
        params: { page, limit: PAGE_SIZE, sort: 'package' },
        signal: deadline,
      });
      return response.data;
    } catch (error) {
      if (deadline.aborted) {
        throw new Error(
          `Marketplace at ${this.baseUrl} did not finish sending its catalogue within ${this.limits.totalTimeoutMs} ms`,
          { cause: error },
        );
      }
      const status = axios.isAxiosError(error) ? (error.response?.status ?? 0) : 0;
      if (status >= 300 && status < 400) {
        throw new Error(
          `Marketplace at ${this.baseUrl} answered with a redirect, which is not followed. Set MARKETPLACE_URL to ` +
            'the address it redirects to.',
          { cause: error },
        );
      }
      throw error;
    }
  }

  async listAvailable(): Promise<MarketplacePlugin[]> {
    const plugins: MarketplacePlugin[] = [];
    const deadline = AbortSignal.timeout(this.limits.totalTimeoutMs);
    let totalBytes = 0;
    // Explicit exits rather than a do/while: the page count is only known after each response, so
    // it lives inside the loop, and the two ways to stop — last page read, or the cap reached with
    // more still reported — are separate, visible branches.
    for (let page = 1; ; page += 1) {
      const content = await this.readPage(page, deadline);
      totalBytes += content.byteLength;
      if (totalBytes > this.limits.maxTotalBytes) {
        throw new Error(
          `Marketplace at ${this.baseUrl} sent a catalogue larger than ${this.limits.maxTotalBytes} bytes; stopped reading it`,
        );
      }
      const body = parseJson(content) as Partial<MarketplaceListingsResponse> | null;
      // A 200 is not proof of a catalogue. An SPA fallback answers every unmatched path with
      // index.html and status 200, so `body.listings ?? []` would read a whole website as "no
      // packages" — the same silence that made the /api/plugins/available 404 survive for months.
      // Anything that is not a listings object is refused out loud, on every page.
      if (!body || typeof body !== 'object' || Array.isArray(body) || !Array.isArray(body.listings)) {
        throw new Error(
          `Marketplace at ${this.baseUrl} did not return a listings catalogue from /api/listings (page ${page})`,
        );
      }
      for (const listing of body.listings) {
        const mapped = this.mapListing(listing);
        if (mapped) {
          plugins.push(mapped);
        }
      }
      const pages = Math.max(1, Number(body.pagination?.pages) || 1);
      if (page >= pages) {
        break;
      }
      if (page >= MAX_PAGES) {
        // Said out loud, because a silent stop here is indistinguishable from a small catalogue.
        logger.warn('Stopped reading the marketplace catalogue at the page cap; later packages were not listed', {
          pagesRead: MAX_PAGES,
          pagesReported: pages,
        });
        break;
      }
    }
    return plugins;
  }

  /**
   * One catalogue entry as an installable plugin, or null when it has no published release to install.
   *
   * Not the same as "nothing about it is installable": an entry whose downloadUrl is absent or refused
   * is still returned, with downloadUrl null, because it remains visible in the catalogue and
   * checkForUpdates still reports it.
   *
   * version and latestVersion both come from latestPublishedVersion. latestVersion on the family is
   * the highest semver across every release regardless of status, so a 2.0.0 draft beside a 1.4.0
   * published release would make checkForUpdates advertise a version with no artifact behind it.
   * capabilities come from the published release for the same reason: the family rollup reduces over
   * drafts and deleted releases too.
   *
   * name is the author's manifest name. packageName is the marketplace's sanitized key, which is not
   * an identity on every valid name ('foo--bar' becomes 'foo-bar'), and OD stores manifest.name
   * verbatim — matching on packageName would silently never find the update. packageName is used
   * only when a marketplace sends no pluginName at all. Do NOT reimplement the marketplace's
   * sanitizer here to bridge the gap: it is lossy, and two names can collide on one key.
   */
  mapListing(listing: MarketplaceListing): MarketplacePlugin | null {
    const release = listing.latestPublishedRelease;
    const version = listing.latestPublishedVersion;
    if (!release || !version) {
      return null;
    }
    // The pointer is not self-updating: archiving a release leaves latestPublishedRelease naming it,
    // now with a status that is no longer 'published'. Trusting the pointer alone offers an install
    // whose artifact the marketplace has withdrawn. A catalogue that sends no status at all is older
    // than the field and is taken at its word.
    if (typeof release.status === 'string' && release.status !== 'published') {
      return null;
    }
    const capabilities = release.capabilities ?? null;
    return {
      id: String(listing.id),
      name: listing.pluginName || listing.packageName,
      version,
      latestVersion: version,
      description: listing.description ?? '',
      author: listing.ownerUsername ?? null,
      category: listing.category ?? '',
      tags: Array.isArray(listing.tags) ? listing.tags : [],
      downloads: count(listing.stats?.downloads),
      stars: count(listing.stats?.stars),
      isPublic: listing.isPublic !== false,
      capabilities: {
        tools: count(capabilities?.tools),
        resources: count(capabilities?.resources),
        prompts: count(capabilities?.prompts),
      },
      downloadUrl: this.absolutize(listing.downloadUrl),
      signedBy: normalizeSignedBy(listing.signedBy),
      publishedAt: release.publishedAt ?? null,
      updatedAt: listing.updatedAt ?? '',
    };
  }

  /**
   * A catalogue-supplied download path resolved against the configured base — path prefix KEPT —
   * or null when it would leave that base.
   *
   * The marketplace emits root-relative paths. Resolving "/api/…" against the base's origin would
   * drop a mount prefix like /store, while axios's own baseURL join keeps it for the list request:
   * a path-mounted marketplace would enumerate its whole catalogue and then 404 on every download.
   * So the leading slash is stripped and the path resolved RELATIVE to the base.
   *
   * The same-prefix gate is what makes that safe to hand to install(), which fetches whatever URL it
   * is given. An absolute URL, a protocol-relative one, or a ../ that climbs out of the base all
   * resolve outside it and are refused — a catalogue response cannot point an install at another host.
   */
  absolutize(downloadPath: string | null | undefined): string | null {
    if (typeof downloadPath !== 'string' || downloadPath.length === 0) {
      return null;
    }
    try {
      const base = new URL(`${this.baseUrl}/`);
      const resolved = new URL(downloadPath.replace(/^\/+/, ''), base);
      if (!resolved.href.startsWith(base.href)) {
        logger.warn('Refusing a marketplace download URL outside the configured base', {
          downloadPath,
          base: base.href,
        });
        return null;
      }
      return resolved.href;
    } catch {
      return null;
    }
  }

  async checkForUpdates(
    installedPlugins: Array<{ name: string; version: string }>,
  ): Promise<PluginUpdateAvailability[]> {
    const available = await this.listAvailable();
    const byName = new Map(available.map((plugin) => [plugin.name, plugin]));

    return installedPlugins.map((installed) => {
      const match = byName.get(installed.name);
      const latestVersion = match?.latestVersion ?? installed.version;
      return {
        plugin_name: installed.name,
        installed_version: installed.version,
        latest_version: latestVersion,
        update_available: match ? compareSemver(latestVersion, installed.version) > 0 : false,
        download_url: match?.downloadUrl ?? null,
      };
    });
  }
}
