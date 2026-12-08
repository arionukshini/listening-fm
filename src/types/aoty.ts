/**
 * Hand-maintained data from Album of the Year. There's no public AOTY API,
 * and automated scraping is a non-starter here — albumoftheyear.org's
 * robots.txt explicitly disallows AI/data-collection crawlers site-wide.
 * So this stays manual: edit src/data/aoty.json whenever you want to
 * update it, no build step required.
 */
export interface AotyAlbumEntry {
  title: string;
  artist: string;
  /** AOTY score, 0–100. */
  score: number;
  /**
   * Album cover URL. Missing: the page tries to look it up, else shows a
   * plain placeholder. null: deliberately no cover (art "none" in Update Albums).
   */
  art?: string | null;
  /** Direct AOTY album page or deep link to a review/rating. */
  url?: string;
}

export interface AotyData {
  /** The year topOfYear is ranked for, e.g. 2026. Shown in the panel heading. */
  year: number;
  recentlyReviewed: AotyAlbumEntry[];
  topOfYear: AotyAlbumEntry[];
  /** Earlier years' Top 5 lists, saved when the year is changed. Not shown on the page. */
  archive?: Record<string, AotyAlbumEntry[]>;
}
