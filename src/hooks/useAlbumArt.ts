import { useEffect, useRef, useState } from 'react';
import type { AotyAlbumEntry } from '../types/aoty';
import { resolveAlbumArt, albumArtKey } from '../utils/albumArt';

const API_KEY = import.meta.env.VITE_LASTFM_API_KEY || '';

/**
 * Resolves cover art for AOTY entries that don't already specify one, via
 * public APIs (iTunes Search, then Last.fm if a Pro key is set). Returns a
 * map of "artist::title" -> art url for whatever it manages to resolve;
 * entries that already set `art`, or that no source recognizes, are simply absent from the map and the
 * caller's own fallback (a plain placeholder) applies.
 */
export function useAlbumArt(entries: AotyAlbumEntry[]): Record<string, string> {
  const [resolved, setResolved] = useState<Record<string, string>>({});
  const attempted = useRef(new Set<string>());

  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  useEffect(() => {
    // `attempted` outlives re-runs of this effect, so a per-run "cancelled"
    // flag would drop results for lookups the next run then skips (this hit
    // every entry under React StrictMode). Only ignore results once unmounted.
    entries
      // undefined = not looked up yet; null = deliberately no cover.
      .filter((entry) => entry.art === undefined || entry.art === '')
      .forEach((entry) => {
        const key = albumArtKey(entry);
        if (attempted.current.has(key)) return;
        attempted.current.add(key);

        resolveAlbumArt(API_KEY, entry.artist, entry.title).then((url) => {
          if (!mounted.current || !url) return;
          setResolved((prev) => ({ ...prev, [key]: url }));
        });
      });
  }, [entries]);

  return resolved;
}
