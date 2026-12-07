import type { MusicProvider, NowPlayingState, Track } from '../types/music';

/**
 * ListenBrainz — free, open, no API key needed to read listens.
 * https://listenbrainz.readthedocs.io/en/latest/users/api/
 * Covers come from the Cover Art Archive when ListenBrainz has matched the
 * listen to a MusicBrainz release.
 */
const API_ROOT = 'https://api.listenbrainz.org/1';

interface LbListen {
  listened_at?: number;
  track_metadata: {
    track_name: string;
    artist_name: string;
    release_name?: string;
    additional_info?: { release_mbid?: string; recording_mbid?: string; origin_url?: string };
    mbid_mapping?: { caa_id?: number; caa_release_mbid?: string; release_mbid?: string };
  };
}

interface LbResponse {
  payload?: { listens: LbListen[] };
}

function coverUrl(l: LbListen): string | undefined {
  const m = l.track_metadata.mbid_mapping;
  if (m?.caa_id && m.caa_release_mbid) {
    return `https://coverartarchive.org/release/${m.caa_release_mbid}/${m.caa_id}-500.jpg`;
  }
  const mbid = m?.release_mbid || l.track_metadata.additional_info?.release_mbid;
  return mbid ? `https://coverartarchive.org/release/${mbid}/front-500` : undefined;
}

function toTrack(l: LbListen, isNowPlaying: boolean, index: number): Track {
  const md = l.track_metadata;
  return {
    id: `${md.track_name}-${l.listened_at ?? `now-${index}`}`,
    name: md.track_name,
    artist: md.artist_name,
    album: md.release_name || undefined,
    artworkUrl: coverUrl(l),
    playedAt: l.listened_at ? l.listened_at * 1000 : undefined,
    isNowPlaying,
    url: md.additional_info?.origin_url,
  };
}

export class ListenBrainzProvider implements MusicProvider {
  constructor(
    private readonly username: string,
    private readonly limit: number = 11,
  ) {}

  async getNowPlaying(): Promise<NowPlayingState> {
    if (!this.username) {
      return { status: 'error', current: null, recent: [], error: 'missing-config' };
    }

    const user = encodeURIComponent(this.username);
    let nowRes: Response;
    let listensRes: Response;
    try {
      [nowRes, listensRes] = await Promise.all([
        fetch(`${API_ROOT}/user/${user}/playing-now`),
        fetch(`${API_ROOT}/user/${user}/listens?count=${this.limit}`),
      ]);
    } catch {
      return { status: 'error', current: null, recent: [], error: 'network' };
    }

    if (!listensRes.ok) {
      return { status: 'error', current: null, recent: [], error: `http-${listensRes.status}` };
    }

    const listens = ((await listensRes.json()) as LbResponse).payload?.listens ?? [];
    const playing = nowRes.ok ? ((await nowRes.json()) as LbResponse).payload?.listens ?? [] : [];

    const recent = listens.slice(0, this.limit).map((l, i) => toTrack(l, false, i));

    if (playing[0]) {
      const nowTrack = toTrack(playing[0], true, 0);
      // playing-now listens are usually unmatched (no cover); borrow it from history if we can.
      if (!nowTrack.artworkUrl) {
        nowTrack.artworkUrl = recent.find(
          (r) => r.name === nowTrack.name && r.artist === nowTrack.artist && r.artworkUrl,
        )?.artworkUrl;
      }
      return { status: 'ready', current: nowTrack, recent: recent.slice(0, this.limit - 1) };
    }

    if (recent.length === 0) return { status: 'ready', current: null, recent: [] };
    const [first, ...rest] = recent;
    return { status: 'ready', current: first, recent: rest };
  }
}
