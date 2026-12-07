#!/usr/bin/env node
/**
 * Updates src/data/aoty.json from env vars (LIST, TITLE, ARTIST, SCORE,
 * URL, ART, YEAR). For bulk updates, set ALBUMS to one pipe-separated entry
 * per line: list | title | artist | score | url | art. Built to be called from the "Update Albums"
 * GitHub Actions workflow (workflow_dispatch form), but runs the same way
 * locally — e.g. for a one-off fix without going through the Actions UI:
 *
 *   LIST=top5 TITLE="..." ARTIST="..." SCORE=90 node scripts/update-aoty.mjs
 *   LIST=remove TITLE="..." ARTIST="..." node scripts/update-aoty.mjs
 *
 * LIST is "recent", "top5", or "remove" (drops that album from both panels).
 *
 * Cover art: ART may be a direct image URL, or a SoundCloud page URL (its
 * cover is looked up through SoundCloud's public oEmbed). Left blank, the
 * cover is looked up by artist + title via stats.fm (Spotify's catalog),
 * then Apple's iTunes Search — both free, no key. Every entry still missing
 * art is retried on each run, and found covers are saved into aoty.json.
 * Nothing here ever talks to AOTY itself.
 *
 * Set SKIP_ART_LOOKUP=1 to skip all network lookups.
 */
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const DATA_PATH = fileURLToPath(new URL('../src/data/aoty.json', import.meta.url));

const RECENT_CAP = 3;
const TOP_CAP = 5;

function fail(message) {
  console.error(`update-aoty: ${message}`);
  process.exit(1);
}

const listInput = (process.env.LIST || '').trim();
const title = (process.env.TITLE || '').trim();
const artist = (process.env.ARTIST || '').trim();
const scoreRaw = process.env.SCORE;
const url = (process.env.URL || '').trim();
const art = (process.env.ART || '').trim();
const yearRaw = (process.env.YEAR || '').trim();
const albumsInput = (process.env.ALBUMS || '').trim();
const skipLookup = process.env.SKIP_ART_LOOKUP === '1';

const LIST_MAP = { recent: 'recentlyReviewed', top5: 'topOfYear', remove: 'remove' };

function parseList(value, context = 'LIST') {
  const list = LIST_MAP[value];
  if (!list) fail(`${context} must be "recent", "top5" or "remove" (got "${value}").`);
  return list;
}

function parseScore(value, context = 'SCORE') {
  const score = Number(value);
  if (value === undefined || String(value).trim() === '' || !Number.isFinite(score) || score < 0 || score > 100) {
    fail(`${context} must be a number 0-100 (got "${value ?? ''}").`);
  }
  return score;
}

function makeEntry({ list, title: entryTitle, artist: entryArtist, score: entryScore, url: entryUrl, art: entryArt }) {
  if (!entryTitle) fail('TITLE is required.');
  if (!entryArtist) fail('ARTIST is required.');
  if (list === 'remove') return { title: entryTitle, artist: entryArtist };

  const entry = { title: entryTitle, artist: entryArtist, score: parseScore(entryScore) };
  if (entryUrl) entry.url = entryUrl;
  if (entryArt) entry.art = entryArt;
  return entry;
}

function parseUpdates() {
  if (!albumsInput) {
    // Nothing filled in at all: just retry covers for existing entries.
    // (LIST alone doesn't count: the form always sends its default.)
    if (!title && !artist) return [];
    const list = parseList(listInput || 'recent');
    return [{ list, entry: makeEntry({ list, title, artist, score: scoreRaw, url, art }) }];
  }

  const updates = albumsInput
    .split(/\r?\n/)
    .map((line, index) => ({ line: line.trim(), lineNumber: index + 1 }))
    .filter(({ line }) => line && !line.startsWith('#'))
    .map(({ line, lineNumber }) => {
      const parts = line.split('|').map((part) => part.trim());
      const [entryList = ''] = parts;
      const min = entryList === 'remove' ? 3 : 4;
      if (parts.length < min || parts.length > 6) {
        fail(`ALBUMS line ${lineNumber} must be: list | title | artist | score | url | art`);
      }

      const [, entryTitle, entryArtist, entryScore, entryUrl = '', entryArt = ''] = parts;
      const list = parseList(entryList, `ALBUMS line ${lineNumber}`);
      return {
        list,
        entry: makeEntry({ list, title: entryTitle, artist: entryArtist, score: entryScore, url: entryUrl, art: entryArt }),
      };
    });

  if (updates.length === 0) fail('ALBUMS did not contain any entries.');
  return updates;
}

// ---------- cover art lookups (free, no keys) ----------

const simplify = (s) =>
  s.toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]/g, '');
const stripEdition = (s) => s.replace(/\s*[([][^)\]]*[)\]]\s*$/, '').trim();

async function getJson(href) {
  try {
    const res = await fetch(href, { headers: { 'User-Agent': 'listening-fm-update-albums' } });
    if (!res.ok) return undefined;
    return await res.json();
  } catch {
    return undefined;
  }
}

const isSoundCloud = (value) => /^https?:\/\/(m\.|www\.)?soundcloud\.com\//i.test(value);

async function soundCloudCover(pageUrl) {
  const data = await getJson(`https://soundcloud.com/oembed?format=json&url=${encodeURIComponent(pageUrl)}`);
  // Thumbnails come as -t500x500; -original is the full-size upload.
  return data?.thumbnail_url?.replace(/-t\d+x\d+\./, '-t500x500.');
}

const statsFmAlbumCache = new Map();
async function statsFmAlbums(artistName) {
  const key = simplify(artistName);
  if (!statsFmAlbumCache.has(key)) {
    statsFmAlbumCache.set(
      key,
      (async () => {
        const API = 'https://api.stats.fm/api/v1';
        const found = await getJson(`${API}/search?query=${encodeURIComponent(artistName)}&type=artist&limit=5`);
        const match = found?.items?.artists?.find((a) => simplify(a.name) === key);
        if (!match) return [];
        const albums = await getJson(`${API}/artists/${match.id}/albums?limit=500`);
        return albums?.items ?? [];
      })(),
    );
  }
  return statsFmAlbumCache.get(key);
}

async function statsFmCover(artistName, albumTitle) {
  const want = simplify(albumTitle);
  if (!want) return undefined;
  const albums = await statsFmAlbums(artistName);
  const hit =
    albums.find((a) => a.image && simplify(a.name) === want) ??
    albums.find((a) => a.image && simplify(a.name).startsWith(want));
  return hit?.image;
}

async function itunesCover(artistName, albumTitle) {
  const params = new URLSearchParams({ term: `${artistName} ${albumTitle}`, entity: 'album', limit: '10' });
  const data = await getJson(`https://itunes.apple.com/search?${params}`);
  const wantArtist = simplify(artistName);
  const wantAlbum = simplify(albumTitle);
  const byArtist = (data?.results ?? []).filter((r) => {
    const a = simplify(r.artistName);
    return a.includes(wantArtist) || wantArtist.includes(a);
  });
  const best =
    byArtist.find((r) => simplify(r.collectionName) === wantAlbum) ??
    byArtist.find((r) => simplify(r.collectionName).startsWith(wantAlbum));
  return best?.artworkUrl100?.replace(/\/\d+x\d+bb\./, '/600x600bb.');
}

/** Returns { art, source } or undefined. */
async function findCover(entry) {
  if (entry.art && isSoundCloud(entry.art)) {
    const sc = await soundCloudCover(entry.art);
    return sc ? { art: sc, source: 'SoundCloud' } : undefined;
  }
  for (const t of [...new Set([entry.title, stripEdition(entry.title)])].filter(Boolean)) {
    const sf = await statsFmCover(entry.artist, t);
    if (sf) return { art: sf, source: 'stats.fm (Spotify)' };
    const it = await itunesCover(entry.artist, t);
    if (it) return { art: it, source: 'iTunes' };
  }
  return undefined;
}

// ---------- apply ----------

const data = JSON.parse(readFileSync(DATA_PATH, 'utf-8'));

const key = (e) => `${simplify(e.artist)}::${simplify(e.title)}`;
const updates = parseUpdates();
const changes = [];

function applyUpdate(list, entry) {
  const entryKey = key(entry);

  if (list === 'remove') {
    const before = data.recentlyReviewed.length + data.topOfYear.length;
    data.recentlyReviewed = data.recentlyReviewed.filter((e) => key(e) !== entryKey);
    data.topOfYear = data.topOfYear.filter((e) => key(e) !== entryKey);
    const removed = before - data.recentlyReviewed.length - data.topOfYear.length;
    changes.push(removed ? `Removed **${entry.title}** by ${entry.artist}` : `⚠️ Nothing to remove for **${entry.title}** by ${entry.artist}`);
    return;
  }

  // Re-submitting (e.g. a new score) keeps the earlier spelling, link and cover
  // unless new ones are given.
  const previous = [...data.recentlyReviewed, ...data.topOfYear].find((e) => key(e) === entryKey);
  if (previous) {
    entry.title = previous.title;
    entry.artist = previous.artist;
    if (!entry.url && previous.url) entry.url = previous.url;
    if (!entry.art && previous.art) entry.art = previous.art;
  }

  if (list === 'recentlyReviewed') {
    // Newest first; re-submitting an existing title/artist moves it to the
    // front instead of creating a duplicate row. In a batch, the first recent
    // line is the newest, so each recent line goes in after the previous one.
    const rest = data.recentlyReviewed.filter((e) => key(e) !== entryKey);
    const at = Math.min(recentInsertAt, rest.length);
    data.recentlyReviewed = [...rest.slice(0, at), entry, ...rest.slice(at)];
    recentInsertAt = at + 1;
    changes.push(`${previous ? 'Updated' : 'Added'} **${entry.title}** by ${entry.artist} (${entry.score}) in Recently Reviewed`);
  } else {
    // Ranked by score; re-submitting an existing title/artist updates its
    // score instead of creating a duplicate row.
    data.topOfYear = [...data.topOfYear.filter((e) => key(e) !== entryKey), entry]
      .sort((a, b) => b.score - a.score)
      .slice(0, TOP_CAP);
    const kept = data.topOfYear.some((e) => key(e) === entryKey);
    changes.push(
      kept
        ? `${previous ? 'Updated' : 'Added'} **${entry.title}** by ${entry.artist} (${entry.score}) in Top ${TOP_CAP}`
        : `⚠️ **${entry.title}** (${entry.score}) scored too low for the Top ${TOP_CAP}, so it wasn't added`,
    );
  }
}

// Lines apply in the order written (so "remove" after "recent" wins).
let recentInsertAt = 0;
for (const update of updates) {
  applyUpdate(update.list, update.entry);
}
data.recentlyReviewed = data.recentlyReviewed.slice(0, RECENT_CAP);

if (yearRaw) {
  const year = Number(yearRaw);
  if (Number.isInteger(year) && year > 1900) {
    data.year = year;
    changes.push(`Set year to ${year}`);
  } else {
    fail(`YEAR must be a year like 2026 (got "${yearRaw}").`);
  }
}

// Resolve covers for every entry that has none yet (or a SoundCloud page link).
const coverNotes = new Map();
if (!skipLookup) {
  for (const entry of [...data.recentlyReviewed, ...data.topOfYear]) {
    const needsLookup = !entry.art || isSoundCloud(entry.art);
    if (!needsLookup) {
      coverNotes.set(key(entry), 'set');
      continue;
    }
    const found = await findCover(entry);
    if (found) {
      entry.art = found.art;
      coverNotes.set(key(entry), found.source);
    } else {
      if (entry.art && isSoundCloud(entry.art)) delete entry.art;
      coverNotes.set(key(entry), 'missing');
    }
  }
}

writeFileSync(DATA_PATH, JSON.stringify(data, null, 2) + '\n');

// ---------- report ----------

const coverLabel = (e) => {
  const note = coverNotes.get(key(e)) ?? (e.art ? 'set' : 'missing');
  if (note === 'missing') return '❌ none found: add an image or SoundCloud link in `art`';
  if (note === 'set') return '✅ kept';
  return `✅ ${note}`;
};
const thumb = (e) => (e.art ? `<img src="${e.art}" width="48" height="48">` : '');
const table = (rows, ranked) =>
  [
    `| ${ranked ? '# | ' : ''}Cover | Album | Artist | Score | Cover source |`,
    `|${ranked ? '---|' : ''}---|---|---|---|---|`,
    ...rows.map(
      (e, i) =>
        `| ${ranked ? `${i + 1} | ` : ''}${thumb(e)} | ${e.url ? `[${e.title}](${e.url})` : e.title} | ${e.artist} | ${e.score} | ${coverLabel(e)} |`,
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
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
