import type { MusicProvider, NowPlayingState, Track } from '../types/music';

/**
 * stats.fm — free, public, no API key. Reads a public stats.fm profile
 * (sign in at stats.fm with Spotify, keep the profile public).
 * Docs/types: https://www.npmjs.com/package/@statsfm/statsfm.js
 *
 * Limits: stats.fm learns your plays from Spotify, so Spotify local files
 * don't show up, and recent plays can lag a few minutes behind.
 */
const API_ROOT = 'https://api.stats.fm/api/v1';

interface StatsFmTrack {
  id: number;
  name: string;
  artists: { id: number; name: string }[];
  albums: { id: number; name: string; image?: string }[];
  externalIds?: { spotify?: string[] };
}

interface StatsFmCurrent {
  item: { isPlaying: boolean; date?: string; track: StatsFmTrack } | null;
}

interface StatsFmRecent {
  items: { endTime: string; track: StatsFmTrack }[];
}

function toTrack(t: StatsFmTrack, playedAt: number | undefined, isNowPlaying: boolean): Track {
  const spotifyId = t.externalIds?.spotify?.[0];
  return {
    id: `${t.id}-${playedAt ?? 'now'}`,
    name: t.name,
    artist: t.artists.map((a) => a.name).join(', '),
    album: t.albums[0]?.name,
    artworkUrl: t.albums[0]?.image || undefined,
    playedAt,
    isNowPlaying,
    url: spotifyId ? `https://open.spotify.com/track/${spotifyId}` : `https://stats.fm/track/${t.id}`,
  };
}

export class StatsFmProvider implements MusicProvider {
  constructor(
    private readonly username: string,
    private readonly limit: number = 11,
  ) {}

  async getNowPlaying(): Promise<NowPlayingState> {
    if (!this.username) {
      return { status: 'error', current: null, recent: [], error: 'missing-config' };
    }

    const user = encodeURIComponent(this.username);
    let currentRes: Response;
    let recentRes: Response;
    try {
      [currentRes, recentRes] = await Promise.all([
        fetch(`${API_ROOT}/users/${user}/streams/current`),
        fetch(`${API_ROOT}/users/${user}/streams/recent?limit=${this.limit}`),
      ]);
    } catch {
      return { status: 'error', current: null, recent: [], error: 'network' };
    }

    if (!recentRes.ok) {
      return { status: 'error', current: null, recent: [], error: `http-${recentRes.status}` };
    }

    const recentData = (await recentRes.json()) as StatsFmRecent;
    // "current" can 4xx for private profiles even when recent works; treat as not playing.
    const currentData: StatsFmCurrent = currentRes.ok ? await currentRes.json() : { item: null };

    // stats.fm ignores `limit` and returns ~50 streams, so cap it here.
    const recent = (recentData.items ?? [])
      .slice(0, this.limit)
      .map((i) => toTrack(i.track, Date.parse(i.endTime), false));

    const live = currentData.item;
    if (live?.isPlaying && live.track) {
      const nowTrack = toTrack(live.track, undefined, true);
      // Don't list the playing song twice if stats.fm already logged it.
      const rest = recent.filter((r, i) => !(i === 0 && r.name === nowTrack.name));
      return { status: 'ready', current: nowTrack, recent: rest.slice(0, this.limit - 1) };
    }

    if (recent.length === 0) return { status: 'ready', current: null, recent: [] };
    const [first, ...rest] = recent;
    return { status: 'ready', current: first, recent: rest };
  }
}
