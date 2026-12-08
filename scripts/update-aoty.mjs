#!/usr/bin/env node
/**
 * Updates src/data/aoty.json. Called by the "Update Albums" workflow, and
 * runs the same way locally:
 *
 *   LIST=top5 TITLE="..." ARTIST="..." SCORE=90 node scripts/update-aoty.mjs
 *   LIST=remove TITLE="..." ARTIST="..." node scripts/update-aoty.mjs
 *   YEAR=2027 node scripts/update-aoty.mjs
 *
 * Inputs (env vars):
 *   LIST    recent | top5 | remove (remove takes the album off both panels)
 *   TITLE, ARTIST, SCORE (0-100), URL (AOTY link, optional)
 *   ART     blank = find the cover automatically; an image URL; a SoundCloud
 *           page URL (uses that release's cover); "auto" = look it up again;
 *           "none" = show no cover
 *   YEAR    year for the Top 5. A different year saves the current Top 5
 *           under "archive" and starts that year's list (restoring it if
 *           that year was saved before). Applied before the album changes.
 *   ALBUMS  bulk mode, one per line: list | title | artist | score | url | art
 *           (remove | title | artist). Lines apply in the order written; the
 *           first recent line ends up newest.
 *
 * Covers are looked up by artist + title in stats.fm (Spotify's catalog),
 * then Apple's iTunes Search: both free, no key. Entries still missing a
 * cover are retried on every run. Nothing here ever talks to AOTY.
 * SKIP_ART_LOOKUP=1 skips all network lookups.
 */
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const DATA_PATH = fileURLToPath(new URL('../src/data/aoty.json', import.meta.url));
const RECENT_CAP = 3;
const TOP_CAP = 5;

const env = (name) => (process.env[name] || '').trim();
const skipLookup = env('SKIP_ART_LOOKUP') === '1';

function writeSummary(text) {
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${text}\n`);
}

class InputError extends Error {}
const fail = (message) => {
  throw new InputError(message);
};

// ---------- input parsing ----------

// Normalizes for comparing names: case, accents, punctuation and curly quotes don't matter.
const simplify = (s) =>
  s.toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]/g, '');
const key = (e) => `${simplify(e.artist)}::${simplify(e.title)}`;
const isHttpUrl = (s) => /^https?:\/\/\S+$/i.test(s);
const isSoundCloud = (s) => /^https?:\/\/(m\.|www\.|on\.)?soundcloud\.(com|app\.goo\.gl)\//i.test(s);

const LISTS = { recent: 'recentlyReviewed', top5: 'topOfYear', remove: 'remove' };

function parseList(value, where) {
  const list = LISTS[value.toLowerCase()];
  if (!list) fail(`${where}: list must be recent, top5 or remove (got "${value}").`);
  return list;
}

function parseScore(value, where) {
  const score = Number(value);
  if (value === '' || !Number.isFinite(score) || score < 0 || score > 100) {
    fail(`${where}: score must be a number from 0 to 100 (got "${value}").`);
  }
  return Math.round(score * 10) / 10;
}

function parseEntry({ list, title, artist, score, url, art }, where) {
  if (!title) fail(`${where}: album title is missing.`);
  if (!artist) fail(`${where}: artist is missing.`);
  if (list === 'remove') return { title, artist };

  const entry = { title, artist, score: parseScore(score, where) };
  if (url) {
    if (!isHttpUrl(url)) fail(`${where}: url must be a full link starting with https:// (got "${url}").`);
    entry.url = url;
  }
  if (art) {
    const lower = art.toLowerCase();
    if (lower === 'auto') entry.artMode = 'auto';
    else if (lower === 'none') entry.artMode = 'none';
    else if (isHttpUrl(art)) entry.art = art;
    else fail(`${where}: art must be a link, "auto" or "none" (got "${art}").`);
  }
  return entry;
}

function parseUpdates() {
  const albums = env('ALBUMS');
  if (!albums) {
    const title = env('TITLE');
    const artist = env('ARTIST');
    // The form always sends a list, so it only counts with a title or artist.
    if (!title && !artist) return [];
    const list = parseList(env('LIST') || 'recent', 'Form');
    return [
      {
        list,
        entry: parseEntry(
          { list, title, artist, score: env('SCORE'), url: env('URL'), art: env('ART') },
          'Form',
        ),
      },
    ];
  }

  const updates = albums
    .split(/\r?\n/)
    .map((line, i) => ({ line: line.trim(), where: `Bulk line ${i + 1}` }))
    .filter(({ line }) => line && !line.startsWith('#'))
    .map(({ line, where }) => {
      const parts = line.split('|').map((p) => p.trim());
      const list = parseList(parts[0] ?? '', where);
      const min = list === 'remove' ? 3 : 4;
      if (parts.length < min || parts.length > 6) {
        fail(`${where}: use "list | title | artist | score | url | art" (got "${line}").`);
      }
      const [, title, artist, score = '', url = '', art = ''] = parts;
      return { list, entry: parseEntry({ list, title, artist, score, url, art }, where) };
    });

  if (updates.length === 0) fail('Bulk albums field has no album lines.');
  return updates;
}

function parseYear() {
  const raw = env('YEAR');
  if (!raw) return undefined;
  const year = Number(raw);
  const max = new Date().getFullYear() + 1;
  if (!Number.isInteger(year) || year < 1950 || year > max) {
    fail(`Year must be a year from 1950 to ${max} (got "${raw}").`);
  }
  return year;
}

// ---------- cover lookups (free, no keys) ----------

async function getJson(href) {
  try {
    const res = await fetch(href, {
      headers: { 'User-Agent': 'listening-fm-update-albums' },
      signal: AbortSignal.timeout(15000),
    });
    return res.ok ? await res.json() : undefined;
  } catch {
    return undefined;
  }
}

const stripEdition = (s) => s.replace(/\s*[([][^)\]]*[)\]]\s*$/, '').trim();

/** Exact match first; prefix match only for longer titles, so "U" can't match "Utopia". */
function pickByTitle(items, nameOf, title) {
  const want = simplify(title);
  if (!want) return undefined;
  return (
    items.find((i) => simplify(nameOf(i)) === want) ??
    (want.length >= 4 ? items.find((i) => simplify(nameOf(i)).startsWith(want)) : undefined)
  );
}

async function soundCloudCover(pageUrl) {
  const data = await getJson(`https://soundcloud.com/oembed?format=json&url=${encodeURIComponent(pageUrl)}`);
  return data?.thumbnail_url?.replace(/-t\d+x\d+\./, '-t500x500.');
}

const statsFmAlbumCache = new Map();
function statsFmAlbums(artist) {
  const k = simplify(artist);
  if (!statsFmAlbumCache.has(k)) {
    statsFmAlbumCache.set(
      k,
      (async () => {
        const api = 'https://api.stats.fm/api/v1';
        const found = await getJson(`${api}/search?query=${encodeURIComponent(artist)}&type=artist&limit=10`);
        const match = found?.items?.artists?.find((a) => simplify(a.name) === k);
        if (!match) return [];
        const albums = await getJson(`${api}/artists/${match.id}/albums?limit=500`);
        return (albums?.items ?? []).filter((a) => a.image);
      })(),
    );
  }
  return statsFmAlbumCache.get(k);
}

async function statsFmCover(artist, title) {
  return pickByTitle(await statsFmAlbums(artist), (a) => a.name, title)?.image;
}

async function itunesCover(artist, title) {
  const params = new URLSearchParams({ term: `${artist} ${title}`, entity: 'album', limit: '25' });
  const data = await getJson(`https://itunes.apple.com/search?${params}`);
  const wantArtist = simplify(artist);
  // Match the artist exactly, or as one of the names on a collab ("Future & Metro Boomin").
  const byArtist = (data?.results ?? []).filter(
    (r) =>
      simplify(r.artistName) === wantArtist ||
      r.artistName.split(/\s*(?:,|&|\bx\b|\band\b|\bfeat\.?)\s*/i).some((p) => simplify(p) === wantArtist),
  );
  return pickByTitle(byArtist, (r) => r.collectionName, title)?.artworkUrl100?.replace(
    /\/\d+x\d+bb\./,
    '/600x600bb.',
  );
}

/** Returns { art, source } or undefined. */
async function findCover(entry) {
  if (entry.art && isSoundCloud(entry.art)) {
    const art = await soundCloudCover(entry.art);
    return art ? { art, source: 'SoundCloud' } : undefined;
  }
  const titles = [...new Set([entry.title, stripEdition(entry.title)])].filter(Boolean);
  for (const t of titles) {
    const sf = await statsFmCover(entry.artist, t);
    if (sf) return { art: sf, source: 'Spotify (stats.fm)' };
  }
  for (const t of titles) {
    const it = await itunesCover(entry.artist, t);
    if (it) return { art: it, source: 'iTunes' };
  }
  return undefined;
}

// ---------- main ----------

async function main() {
  const data = JSON.parse(readFileSync(DATA_PATH, 'utf-8'));
  data.recentlyReviewed ??= [];
  data.topOfYear ??= [];

  const year = parseYear();
  const updates = parseUpdates();
  const changes = [];
  const coverNotes = new Map();

  // Year first, so "year 2027 + a top5 album" lands in 2027's list.
  if (year !== undefined && year !== data.year) {
    data.archive ??= {};
    if (data.topOfYear.length) data.archive[data.year] = data.topOfYear;
    data.topOfYear = data.archive[year] ?? [];
    delete data.archive[year];
    if (Object.keys(data.archive).length === 0) delete data.archive;
    changes.push(
      `Top 5 is now for **${year}**` +
        (data.topOfYear.length ? ' (restored its saved list)' : ' (fresh list)') +
        `; ${data.year}'s list is saved in \`archive\``,
    );
    data.year = year;
  } else if (year !== undefined) {
    changes.push(`Year is already ${year}, nothing changed`);
  }

  let recentInsertAt = 0;
  for (const { list, entry } of updates) {
    const k = key(entry);
    const label = `**${entry.title}** by ${entry.artist}`;

    if (list === 'remove') {
      const before = data.recentlyReviewed.length + data.topOfYear.length;
      data.recentlyReviewed = data.recentlyReviewed.filter((e) => key(e) !== k);
      data.topOfYear = data.topOfYear.filter((e) => key(e) !== k);
      const removed = before - data.recentlyReviewed.length - data.topOfYear.length;
      changes.push(removed ? `Removed ${label}` : `⚠️ ${label} wasn't on either panel, nothing removed`);
      continue;
    }

    // Re-submitting keeps the saved spelling, link and cover unless new ones are given.
    const previous = [...data.recentlyReviewed, ...data.topOfYear].find((e) => key(e) === k);
    const { artMode, ...fields } = entry;
    const next = { ...fields };
    if (previous) {
      next.title = previous.title;
      next.artist = previous.artist;
      if (!next.url && previous.url) next.url = previous.url;
      if (!next.art && !artMode && previous.art !== undefined) next.art = previous.art;
    }
    if (artMode === 'none') next.art = null;
    if (artMode === 'auto') coverNotes.set(k, 'refind');
    const savedLabel = `**${next.title}** by ${next.artist}`;
    // Put fields in a tidy order.
    const tidy = { title: next.title, artist: next.artist, score: next.score };
    if (next.url) tidy.url = next.url;
    if (next.art !== undefined) tidy.art = next.art;

    if (list === 'recentlyReviewed') {
      const rest = data.recentlyReviewed.filter((e) => key(e) !== k);
      const at = Math.min(recentInsertAt, rest.length);
      data.recentlyReviewed = [...rest.slice(0, at), tidy, ...rest.slice(at)];
      recentInsertAt = at + 1;
      changes.push(`${previous ? 'Updated' : 'Added'} ${savedLabel} (${tidy.score}) in Recently Reviewed`);
    } else {
      const ranked = [...data.topOfYear.filter((e) => key(e) !== k), tidy].sort((a, b) => b.score - a.score);
      data.topOfYear = ranked.slice(0, TOP_CAP);
      const rank = data.topOfYear.findIndex((e) => key(e) === k);
      const bumped = ranked.slice(TOP_CAP).filter((e) => key(e) !== k);
      if (rank === -1) {
        changes.push(`⚠️ ${savedLabel} (${tidy.score}) scored too low for the Top ${TOP_CAP}, so it wasn't added`);
      } else {
        changes.push(`${previous ? 'Updated' : 'Added'} ${savedLabel} (${tidy.score}) at #${rank + 1} in Top ${TOP_CAP}`);
        for (const b of bumped) changes.push(`${b.title} by ${b.artist} dropped out of the Top ${TOP_CAP}`);
      }
    }
  }
  data.recentlyReviewed = data.recentlyReviewed.slice(0, RECENT_CAP);

  // Covers: fill in anything missing, SoundCloud links, and "auto" requests.
  if (!skipLookup) {
    for (const entry of [...data.recentlyReviewed, ...data.topOfYear]) {
      const k = key(entry);
      const wanted = coverNotes.get(k) === 'refind' || entry.art === undefined || isSoundCloud(entry.art ?? '');
      if (entry.art === null || !wanted) continue;
      if (coverNotes.get(k) === 'refind') delete entry.art;
      const found = await findCover(entry);
      if (found) {
        entry.art = found.art;
        coverNotes.set(k, found.source);
      } else {
        if (entry.art && isSoundCloud(entry.art)) delete entry.art;
        coverNotes.set(k, 'missing');
      }
    }
  }

  writeFileSync(DATA_PATH, JSON.stringify(data, null, 2) + '\n');

  // ---------- report ----------
  const coverLabel = (e) => {
    if (e.art === null) return '➖ none (set to "none")';
    const note = coverNotes.get(key(e));
    if (!e.art) return '❌ not found: put an image or SoundCloud link in art';
    return note && note !== 'refind' && note !== 'missing' ? `✅ ${note}` : '✅ saved';
  };
  const thumb = (e) => (e.art ? `<img src="${e.art}" width="48" height="48">` : '');
  const name = (e) => (e.url ? `[${e.title}](${e.url})` : e.title);
  const table = (rows, ranked) =>
    rows.length === 0
      ? '_Empty._'
      : [
          `| ${ranked ? '# | ' : ''}Cover | Album | Artist | Score | Cover |`,
          `|${ranked ? '---|' : ''}---|---|---|---|---|`,
          ...rows.map(
            (e, i) =>
              `| ${ranked ? `${i + 1} | ` : ''}${thumb(e)} | ${name(e)} | ${e.artist} | ${e.score} | ${coverLabel(e)} |`,
          ),
        ].join('\n');

  const summary = [
    '## Update Albums',
    '',
    changes.length ? changes.map((c) => `- ${c}`).join('\n') : '- No album changes, only retried missing covers.',
    '',
    '### Recently Reviewed',
    table(data.recentlyReviewed, false),
    '',
    `### Top Albums of ${data.year}`,
    table(data.topOfYear, true),
    '',
  ].join('\n');

  console.log(summary.replace(/<img[^>]*>/g, ''));
  writeSummary(summary);
}

main().catch((err) => {
  const message = err instanceof InputError ? err.message : `Unexpected error: ${err?.stack || err}`;
  console.error(`::error::${message.split('\n')[0]}`);
  if (!(err instanceof InputError)) console.error(message);
  writeSummary(`## ❌ Update Albums failed\n\n${message.split('\n')[0]}\n\nNothing was changed. Fix the field above and run it again.`);
  process.exit(1);
});
