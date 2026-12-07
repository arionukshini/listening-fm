import type { MusicProvider } from '../types/music';
import { LastFmProvider } from './LastFmProvider';
import { ListenBrainzProvider } from './ListenBrainzProvider';
import { StatsFmProvider } from './StatsFmProvider';

export type ProviderName = 'statsfm' | 'listenbrainz' | 'lastfm';

/**
 * Picks the listening-data source from VITE_MUSIC_PROVIDER.
 * Last.fm's read API needs the key owner to have Last.fm Pro since
 * Dec 1, 2026, so the default is now stats.fm (free, no key).
 */
export function getProviderName(): ProviderName {
  const raw = (import.meta.env.VITE_MUSIC_PROVIDER || 'statsfm').toLowerCase();
  return raw === 'listenbrainz' || raw === 'lastfm' ? raw : 'statsfm';
}

export function createProvider(): MusicProvider {
  const env = import.meta.env;
  switch (getProviderName()) {
    case 'lastfm':
      return new LastFmProvider(env.VITE_LASTFM_USERNAME || '', env.VITE_LASTFM_API_KEY || '');
    case 'listenbrainz':
      return new ListenBrainzProvider(env.VITE_LISTENBRAINZ_USERNAME || '');
    default:
      return new StatsFmProvider(env.VITE_STATSFM_USERNAME || '');
  }
}
