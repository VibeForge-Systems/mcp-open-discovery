export interface MarketplacePluginCapabilities {
  tools: number;
  resources: number;
  prompts: number;
}

/**
 * What a package's author says it needs. Only the keys the manifest states are present, so absent
 * and false stay different claims. The marketplace signature covers dist/ and not the manifest, so
 * this is the author's word and is never verified: show it as declared.
 */
export interface DeclaredPermissions {
  network?: boolean;
  fsRead?: boolean;
  exec?: boolean;
}

export interface MarketplacePlugin {
  id: string;
  name: string;
  version: string;
  latestVersion: string;
  description: string;
  author: string | null;
  category: string;
  tags: string[];
  downloads: number;
  stars: number;
  isPublic: boolean;
  capabilities: MarketplacePluginCapabilities;
  downloadUrl: string | null;
  signedBy: 'vibeforge' | 'enterprise' | null;
  /** Null when the author declared none, or the catalogue does not report them. */
  declaredPermissions: DeclaredPermissions | null;
  publishedAt: string | null;
  updatedAt: string;
}

/**
 * One entry of GET /api/listings on an mcp-od-marketplace server — the fields OD reads. The server
 * response is untrusted input, so everything a marketplace might reasonably omit is optional here.
 */
export interface MarketplaceListing {
  id: string;
  packageName: string;
  /** The author's manifest name. packageName is a sanitized key and is not the same thing. */
  pluginName?: string | null;
  displayName?: string;
  description?: string;
  category?: string | null;
  tags?: string[];
  isPublic?: boolean;
  latestPublishedVersion: string | null;
  ownerUsername?: string | null;
  downloadUrl?: string | null;
  signedBy?: string | null;
  stats?: { downloads?: number; stars?: number };
  latestPublishedRelease: {
    version?: string;
    /** The marketplace's release status. Absent on older catalogues; only 'published' is installable. */
    status?: string;
    publishedAt?: string | null;
    capabilities?: { tools?: number; prompts?: number; resources?: number } | null;
    declaredPermissions?: unknown;
  } | null;
  updatedAt?: string;
}

export interface MarketplaceListingsResponse {
  listings: MarketplaceListing[];
  pagination: { current: number; pages: number; total: number; limit: number };
}

export interface MarketplaceSearchResult {
  query: string;
  /** Packages that match, before `limit` is applied. */
  total: number;
  /** Packages in the catalogue, so no match in a full catalogue is not read as an empty one. */
  catalogueSize: number;
  plugins: MarketplacePlugin[];
}

export interface MarketplaceTokenRecord {
  id: number;
  token_hash: string;
  marketplace_url: string;
  scope: 'read';
  expires_at: string | null;
  created_at: string;
  last_used_at: string | null;
  is_active: 0 | 1;
}

export interface PluginUpdateAvailability {
  plugin_name: string;
  installed_version: string;
  latest_version: string;
  update_available: boolean;
  download_url: string | null;
}
