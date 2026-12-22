import axios, { type AxiosInstance } from 'axios';

import type {
  DeclaredPermissions,
  MarketplaceListing,
  MarketplaceListingsResponse,
  MarketplacePlugin,
  MarketplaceSearchResult,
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

export interface MarketplaceClientConfig {
  baseUrl: string;
  token: string | null;
}

function normalizeBaseUrl(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, '');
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

const PERMISSION_KEYS = ['network', 'fsRead', 'exec'] as const;

/** Only the three known keys, and only the boolean ones the catalogue sent; null when there are none. */
function normalizePermissions(value: unknown): DeclaredPermissions | null {
  if (!value || typeof value !== 'object') {
    return null;
  }
  const declared: DeclaredPermissions = {};
  for (const key of PERMISSION_KEYS) {
    const flag = (value as Record<string, unknown>)[key];
    if (typeof flag === 'boolean') {
      declared[key] = flag;
    }
  }
  return Object.keys(declared).length > 0 ? declared : null;
}

/**
 * How well one package answers a query, 0 for not at all.
 *
 * Any term may match, and more matching terms rank higher: an agent searches with a phrase such as
 * "monitor network devices", and requiring every word would answer nothing. A name outranks a tag,
 * a tag outranks the category, author or description.
 */
function scorePlugin(plugin: MarketplacePlugin, terms: string[]): number {
  const name = plugin.name.toLowerCase();
  const tags = plugin.tags.map((tag) => String(tag).toLowerCase());
  const prose = [plugin.description, plugin.category, plugin.author ?? ''].join(' ').toLowerCase();
  let score = 0;
  for (const term of terms) {
    if (name === term) score += 100;
    else if (name.includes(term)) score += 20;
    else if (tags.some((tag) => tag.includes(term))) score += 8;
    else if (prose.includes(term)) score += 3;
  }
  return score;
}

function count(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

export class MarketplaceClient {
  private readonly http: AxiosInstance;
  private readonly baseUrl: string;

  constructor(config: MarketplaceClientConfig) {
    this.baseUrl = normalizeBaseUrl(config.baseUrl);
    this.http = axios.create({
      baseURL: this.baseUrl,
      ...(config.token ? { headers: { Authorization: `Bearer ${config.token}` } } : {}),
    });
  }

  async listAvailable(): Promise<MarketplacePlugin[]> {
    const plugins: MarketplacePlugin[] = [];
    // Explicit exits rather than a do/while: the page count is only known after each response, so
    // it lives inside the loop, and the two ways to stop — last page read, or the cap reached with
    // more still reported — are separate, visible branches.
    for (let page = 1; ; page += 1) {
      const response = await this.http.get<Partial<MarketplaceListingsResponse>>('/api/listings', {
        params: { page, limit: PAGE_SIZE, sort: 'package' },
      });
      const body = response.data;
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
   * The packages that match `query`, best match first.
   *
   * Matched here over the whole catalogue rather than with the route's own `search` parameter. That
   * one matches whole words, so "prom" would not find prometheus, and a marketplace that ignored it
   * would answer every package as a match. The cost is the full read listAvailable already makes.
   */
  async search(query: string, limit: number): Promise<MarketplaceSearchResult> {
    const terms = [...new Set(query.toLowerCase().split(/\s+/).filter(Boolean))];
    const catalogue = await this.listAvailable();
    const matches = catalogue
      .map((plugin) => ({ plugin, score: scorePlugin(plugin, terms) }))
      .filter((entry) => entry.score > 0)
      .sort((left, right) => right.score - left.score || left.plugin.name.localeCompare(right.plugin.name));
    return {
      query,
      total: matches.length,
      catalogueSize: catalogue.length,
      plugins: matches.slice(0, limit).map((entry) => entry.plugin),
    };
  }

  /**
   * The one release `name` and `version` name, or a refusal that says what to do instead.
   *
   * The version is required and must be the one on offer. The caller read a signer and permissions
   * for ONE release; if the catalogue moved on since, installing whatever is newest would install
   * something nobody looked at.
   */
  async resolveRelease(name: string, version: string): Promise<MarketplacePlugin & { downloadUrl: string }> {
    const named = (await this.listAvailable()).filter((plugin) => plugin.name === name);
    if (named.length > 1) {
      throw new Error(`The marketplace lists ${named.length} packages named "${name}". Install by URL instead.`);
    }
    const [plugin] = named;
    if (!plugin) {
      throw new Error(
        `The marketplace lists no package named "${name}". Names match exactly; mcp_od_registry_search finds them.`,
      );
    }
    if (plugin.version !== version) {
      throw new Error(
        `The marketplace offers ${name}@${plugin.version}, not ${version}. Review that release before installing it.`,
      );
    }
    if (!plugin.downloadUrl) {
      throw new Error(`The marketplace lists ${name}@${version} without a download this server can use.`);
    }
    return { ...plugin, downloadUrl: plugin.downloadUrl };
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
      declaredPermissions: normalizePermissions(release.declaredPermissions),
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

  async downloadPlugin(downloadUrl: string): Promise<Buffer> {
    const response = await this.http.get<ArrayBuffer>(downloadUrl, { responseType: 'arraybuffer' });
    return Buffer.from(response.data);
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
