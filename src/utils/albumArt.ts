import { pickBestImage } from './lastfmImages';

const LASTFM_API_ROOT = 'https://ws.audioscrobbler.com/2.0/';
const ITUNES_SEARCH = 'https://itunes.apple.com/search';

interface AlbumGetInfoResponse {
  album?: { image?: { size: string; '#text': string }[] };
  error?: number;
}

interface ItunesSearchResponse {
  results?: { artistName: string; collectionName: string; artworkUrl100?: string }[];
}

function simplify(s: string): string {
  return s
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]/g, '');
}

const STATSFM_API = 'https://api.stats.fm/api/v1';

interface StatsFmAlbum {
  name: string;
  image?: string;
}

// One album-list request per artist, shared by every entry for that artist.
const statsFmAlbumsByArtist = new Map<string, Promise<StatsFmAlbum[]>>();

function statsFmAlbums(artist: string): Promise<StatsFmAlbum[]> {
  const key = simplify(artist);
  let pending = statsFmAlbumsByArtist.get(key);
  if (!pending) {
    pending = (async () => {
      try {
        const search = await fetch(
          `${STATSFM_API}/search?query=${encodeURIComponent(artist)}&type=artist&limit=5`,
        );
        if (!search.ok) return [];
        const found = (await search.json()) as { items?: { artists?: { id: number; name: string }[] } };
        const match = found.items?.artists?.find((a) => simplify(a.name) === key);
        if (!match) return [];
        const res = await fetch(`${STATSFM_API}/artists/${match.id}/albums?limit=500`);
        if (!res.ok) return [];
        return ((await res.json()) as { items?: StatsFmAlbum[] }).items ?? [];
      } catch {
        return [];
      }
    })();
    statsFmAlbumsByArtist.set(key, pending);
  }
  return pending;
}

/**
 * stats.fm mirrors Spotify's catalog (free, no key), so it knows newer and
 * underground releases that iTunes often doesn't.
 */
async function lookupStatsFm(artist: string, album: string): Promise<string | undefined> {
  const albums = await statsFmAlbums(artist);
  const want = simplify(album);
  if (!want) return undefined;
  // Prefix matches only for longer titles, so "U" can't match "Utopia".
  const hit =
    albums.find((a) => a.image && simplify(a.name) === want) ??
    (want.length >= 4 ? albums.find((a) => a.image && simplify(a.name).startsWith(want)) : undefined);
  return hit?.image;
}

/** Apple's free iTunes Search API: no key, allows browser requests. */
async function lookupItunes(artist: string, album: string): Promise<string | undefined> {
  const params = new URLSearchParams({
    term: `${artist} ${album}`,
    entity: 'album',
    limit: '10',
  });
  try {
    const res = await fetch(`${ITUNES_SEARCH}?${params.toString()}`);
    if (!res.ok) return undefined;
    const data = (await res.json()) as ItunesSearchResponse;
    const wantArtist = simplify(artist);
    const wantAlbum = simplify(album);
    const results = data.results ?? [];
    // Prefer a result whose artist matches; then whose title also matches.
    const byArtist = results.filter((r) => {
      const a = simplify(r.artistName);
      return a.includes(wantArtist) || wantArtist.includes(a);
    });
    // Exact title first; prefix only for longer titles, so "c" can't match "Cold".
    const best =
      byArtist.find((r) => simplify(r.collectionName) === wantAlbum) ??
      (wantAlbum.length >= 4
        ? byArtist.find((r) => simplify(r.collectionName).startsWith(wantAlbum))
        : undefined);
    // artworkUrl100 can be upscaled by editing the size segment.
    return best?.artworkUrl100?.replace(/\/\d+x\d+bb\./, '/600x600bb.');
  } catch {
    return undefined;
  }
}

/** Last.fm album.getinfo — only works if the key owner has Last.fm Pro (since Dec 2026). */
async function lookupLastFm(
  apiKey: string,
  artist: string,
  album: string,
): Promise<string | undefined> {
  // Without Pro this only produces 403s, so skip it unless Last.fm is the chosen source.
  if (!apiKey || import.meta.env.VITE_MUSIC_PROVIDER !== 'lastfm') return undefined;
  const params = new URLSearchParams({
    method: 'album.getinfo',
    api_key: apiKey,
    artist,
    album,
    format: 'json',
  });

  try {
    const res = await fetch(`${LASTFM_API_ROOT}?${params.toString()}`);
    if (!res.ok) return undefined;
    const data = (await res.json()) as AlbumGetInfoResponse;
    if (data.error) return undefined;
    return pickBestImage(data.album?.image);
  } catch {
    return undefined;
  }
}

/** Strips a trailing parenthetical like "(2024 reissue)" or "(Digital Deluxe)". */
function stripEdition(title: string): string {
  return title.replace(/\s*[([][^)\]]*[)\]]\s*$/, '').trim();
}

async function lookupAny(
  apiKey: string,
  artist: string,
  album: string,
): Promise<string | undefined> {
  return (
    (await lookupStatsFm(artist, album)) ??
    (await lookupItunes(artist, album)) ??
    (await lookupLastFm(apiKey, artist, album))
  );
}

/**
 * Resolves cover art for an artist/album pair via public APIs (stats.fm,
 * iTunes Search, then Last.fm if a Pro key is configured) — not AOTY scraping. AOTY entries
 * are often a specific reissue/deluxe edition, so this retries once with any
 * trailing "(...)" edition suffix stripped before giving up.
 */
export async function resolveAlbumArt(
  apiKey: string,
  artist: string,
  album: string,
): Promise<string | undefined> {
  if (!artist || !album) return undefined;

  const direct = await lookupAny(apiKey, artist, album);
  if (direct) return direct;

  const stripped = stripEdition(album);
  if (stripped && stripped !== album) {
    return lookupAny(apiKey, artist, stripped);
  }

  return undefined;
}

export function albumArtKey(entry: { artist: string; title: string }): string {
  return `${entry.artist}::${entry.title}`;
}
