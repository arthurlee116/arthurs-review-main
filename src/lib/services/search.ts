import { articleDisplay, plainExcerpt } from "@/lib/i18n/article";
import type { Locale } from "@/lib/i18n/locale";
import { getDb } from "@/lib/db/connection";
import { ARTICLE_SEARCH_BM25, tokenizeForFts } from "@/lib/db/fts";
import { categoryLabel } from "@/lib/content/categories";
import { readMarkdownBody } from "@/lib/content/markdown";
import { pageWindow } from "@/lib/pagination";
import { MAX_SEARCH_CODE_POINTS, MAX_SEARCH_TOKENS } from "@/lib/search-limits";
import {
  parseSearchQuery,
  planSearchTiers,
  type ParsedSearchQuery,
  type SearchFilters,
  type SearchMatchTier,
} from "@/lib/search/query";
import { cachedVocabulary, suggestQuery } from "@/lib/search/suggest";
import { synonymsOf } from "@/lib/search/synonyms";
import { articleSelectColumns, mapArticleRows } from "./articles";
import type { Article, ArticleRow } from "./articles";

export const SEARCH_PAGE_SIZE = 10;
export { MAX_SEARCH_CODE_POINTS, MAX_SEARCH_TOKENS };
export { buildFtsQuery, normalizeSearchQuery } from "@/lib/search/query";

const EXCERPT_LENGTH = 240;
const EXCERPT_LEAD = 50;
// Up to this fraction of extra weight for a brand-new article, fading over a
// year. Enough to break near-ties toward newer writing, never enough to lift a
// weak match over a strong one.
const RECENCY_BOOST = 0.1;
const RECENCY_HALF_LIFE_DAYS = 365;

export type SearchHighlightPart = {
  text: string;
  highlighted: boolean;
};

export type SearchArticleResult = {
  article: Article;
  excerptParts: SearchHighlightPart[];
};

export type SearchArticleResultsPage = {
  query: string;
  page: number;
  pageSize: number;
  total: number;
  totalPages: number;
  hasPreviousPage: boolean;
  hasNextPage: boolean;
  results: SearchArticleResult[];
  /** Which tier produced the results; null when nothing (or only filters) matched. */
  match: SearchMatchTier | null;
  /** A corrected query that has results, offered when this one has none. */
  suggestion: string | null;
};

type RankedRow = {
  id: number;
  title_zh: string;
  title_en: string | null;
  published_at: string;
  score: number;
};

type RankedCandidate = { id: number; titleHit: boolean; score: number; publishedAt: string };

/** Insert or update an article's full text into the FTS5 index. */
export function syncArticleToFts(article: Article): void {
  const db = getDb();
  const bodyZh = readMarkdownBody(article.bodyZhPath);
  const tags = article.tags.map((t) => t.name).join(" ");

  db.prepare(
    `INSERT OR REPLACE INTO article_search(rowid, title_zh, title_en, excerpt_zh, excerpt_en, body_zh, body_en, category, tags)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    article.id,
    tokenizeForFts(article.titleZh),
    tokenizeForFts(article.titleEn ?? ""),
    tokenizeForFts(article.excerptZh),
    tokenizeForFts(article.excerptEn ?? ""),
    tokenizeForFts(bodyZh),
    tokenizeForFts(article.bodyEnPath ? readMarkdownBody(article.bodyEnPath) : ""),
    tokenizeForFts(`${categoryLabel(article.category)} ${categoryLabel(article.category, "en")}`),
    tokenizeForFts(tags),
  );
}

/** Remove an article from the FTS5 index. */
export function deleteArticleFromFts(id: number): void {
  getDb().prepare("DELETE FROM article_search WHERE rowid = ?").run(id);
}

function emptySearchPage(query: string, pageSize: number, suggestion: string | null = null): SearchArticleResultsPage {
  return {
    query,
    page: 1,
    pageSize,
    total: 0,
    totalPages: 0,
    hasPreviousPage: false,
    hasNextPage: false,
    results: [],
    match: null,
    suggestion,
  };
}

function filterSql(filters: SearchFilters) {
  const clauses: string[] = [];
  const params: string[] = [];
  if (filters.categories.length) {
    clauses.push(`r.category in (${filters.categories.map(() => "?").join(", ")})`);
    params.push(...filters.categories);
  }
  for (const tag of filters.tags) {
    clauses.push(
      `exists (select 1 from article_revision_tags as rt join tags as t on t.id = rt.tag_id
               where rt.revision_id = r.id and t.name = ? collate nocase)`,
    );
    params.push(tag);
  }
  return { sql: clauses.map((clause) => ` and ${clause}`).join(""), params };
}

function rankedRows(expression: string | null, filters: SearchFilters) {
  const filter = filterSql(filters);
  if (expression === null) {
    return getDb()
      .prepare(
        `select a.id, r.title_zh, r.title_en, coalesce(a.published_at, a.updated_at) as published_at, 0 as score
         from articles as a
         join article_revisions as r on r.id = a.published_revision_id
         where 1 = 1${filter.sql}`,
      )
      .all(...filter.params) as RankedRow[];
  }
  return getDb()
    .prepare(
      `select a.id, r.title_zh, r.title_en, coalesce(a.published_at, a.updated_at) as published_at,
              ${ARTICLE_SEARCH_BM25} as score
       from article_search
       join articles as a on a.id = article_search.rowid
       join article_revisions as r on r.id = a.published_revision_id
       where article_search match ?${filter.sql}`,
    )
    .all(expression, ...filter.params) as RankedRow[];
}

function recencyFactor(publishedAt: string, now: number) {
  const ageDays = Math.max(0, (now - Date.parse(publishedAt)) / 86_400_000);
  return 1 + RECENCY_BOOST * Math.pow(0.5, ageDays / RECENCY_HALF_LIFE_DAYS);
}

// bm25() is negative: lower is better. Articles whose title contains the whole
// query come first, then the weighted score nudged by recency.
function rankCandidates(rows: RankedRow[], parsed: ParsedSearchQuery): RankedCandidate[] {
  const now = Date.now();
  const text = parsed.text.replace(/\s+/g, " ").trim();
  const needles = text ? [text, ...synonymsOf(text)].map((value) => value.toLowerCase()) : [];
  return rows
    .map((row) => ({
      id: row.id,
      titleHit: [row.title_zh, row.title_en ?? ""].some((title) =>
        needles.some((needle) => title.toLowerCase().includes(needle)),
      ),
      score: row.score * recencyFactor(row.published_at, now),
      publishedAt: row.published_at,
    }))
    .sort(
      (a, b) =>
        Number(b.titleHit) - Number(a.titleHit) ||
        a.score - b.score ||
        b.publishedAt.localeCompare(a.publishedAt) ||
        b.id - a.id,
    );
}

function loadPublishedArticles(ids: readonly number[]) {
  if (ids.length === 0) return [];
  const rows = getDb()
    .prepare(
      `select ${articleSelectColumns("a", "r")}
       from articles as a
       join article_revisions as r on r.id = a.published_revision_id
       where a.id in (${ids.map(() => "?").join(", ")})`,
    )
    .all(...ids) as ArticleRow[];
  const byId = new Map(mapArticleRows(rows).map((article) => [article.id, article]));
  return ids.map((id) => byId.get(id)).filter((article): article is Article => Boolean(article));
}

function corpusKey() {
  const row = getDb()
    .prepare(
      `select count(*) as count, coalesce(max(updated_at), '') as updated, coalesce(sum(published_revision_id), 0) as revisions
       from articles where published_revision_id is not null`,
    )
    .get() as { count: number; updated: string; revisions: number };
  return `${row.count}:${row.updated}:${row.revisions}`;
}

function* corpusText() {
  const rows = getDb()
    .prepare(
      `select r.title_zh, r.title_en, r.excerpt_zh, r.excerpt_en, r.body_zh_path, r.body_en_path,
              (select group_concat(t.name, ' ') from article_revision_tags as rt join tags as t on t.id = rt.tag_id
               where rt.revision_id = r.id) as tags
       from articles as a join article_revisions as r on r.id = a.published_revision_id`,
    )
    .all() as Array<Record<string, string | null>>;
  for (const row of rows) {
    yield [row.title_zh, row.title_en, row.excerpt_zh, row.excerpt_en, row.tags].filter(Boolean).join(" ");
    for (const bodyPath of [row.body_zh_path, row.body_en_path]) {
      if (!bodyPath) continue;
      try {
        yield readMarkdownBody(bodyPath);
      } catch {
        // A missing body only costs suggestions, never the search itself.
      }
    }
  }
}

function filterTokens(parsed: ParsedSearchQuery) {
  return [...parsed.filters.categories.map((category) => `cat:${category}`), ...parsed.filters.tags.map((tag) => `tag:${tag}`)];
}

function findSuggestion(parsed: ParsedSearchQuery) {
  if (!parsed.text) return null;
  const corrected = suggestQuery(parsed.text, cachedVocabulary(corpusKey(), corpusText));
  if (!corrected) return null;
  const suggestion = [...filterTokens(parsed), corrected].join(" ");
  const reparsed = parseSearchQuery(suggestion);
  const hasResults = planSearchTiers(reparsed).some((plan) => rankedRows(plan.expression, reparsed.filters).length > 0);
  return hasResults ? suggestion : null;
}

export function searchArticleResults(
  query: string,
  options: { page?: number; pageSize?: number; locale?: Locale } = {},
): SearchArticleResultsPage {
  const parsed = parseSearchQuery(query);
  const pageSize = Math.max(1, Math.floor(options.pageSize ?? SEARCH_PAGE_SIZE));
  const hasFilters = parsed.filters.categories.length > 0 || parsed.filters.tags.length > 0;
  if (parsed.terms.length === 0 && !hasFilters) return emptySearchPage(parsed.query, pageSize);

  let ranked: RankedCandidate[] = [];
  let match: SearchMatchTier | null = null;
  let highlightTerms: string[] = [];
  if (parsed.terms.length === 0) {
    ranked = rankCandidates(rankedRows(null, parsed.filters), parsed);
  } else {
    // Exact matches first, then articles that only have every word somewhere
    // (another order, split across sentences). Any-word matches are a last
    // resort, shown only when neither finds anything.
    const plans = planSearchTiers(parsed);
    const exact = plans.find((plan) => plan.tier === "exact");
    const allWords = plans.find((plan) => plan.tier === "all-words");
    const partial = plans.find((plan) => plan.tier === "partial");
    const seen = new Set<number>();
    for (const plan of [exact, allWords]) {
      if (!plan) continue;
      const rows = rankedRows(plan.expression, parsed.filters).filter((row) => !seen.has(row.id));
      if (rows.length === 0) continue;
      rows.forEach((row) => seen.add(row.id));
      ranked.push(...rankCandidates(rows, parsed));
      match ??= plan.tier;
      highlightTerms.push(...plan.highlightTerms);
    }
    if (ranked.length === 0 && partial) {
      ranked = rankCandidates(rankedRows(partial.expression, parsed.filters), parsed);
      if (ranked.length > 0) {
        match = "partial";
        highlightTerms = partial.highlightTerms;
      }
    }
  }

  if (ranked.length === 0) return emptySearchPage(parsed.query, pageSize, findSuggestion(parsed));

  const window = pageWindow(ranked.length, options.page, pageSize);
  const { offset, ...pageInfo } = window;
  const articles = loadPublishedArticles(ranked.slice(offset, offset + window.pageSize).map((candidate) => candidate.id));
  const locale = options.locale ?? "zh";
  return {
    query: parsed.query,
    ...pageInfo,
    results: articles.map((article) => ({ article, excerptParts: localizedExcerpt(article, highlightTerms, locale) })),
    match,
    suggestion: null,
  };
}

function escapeRegExp(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// Porter stemming lets "searching" match "searched"; highlight the shared stem
// and whatever word continues it, so the excerpt shows why it matched.
function highlightPattern(term: string) {
  const trimmed = term.trim();
  if (/^[\p{Script=Latin}]{5,}$/u.test(trimmed)) {
    const stem = trimmed.replace(/(?:ing|ed|es|s|ly|ation|ations)$/iu, "");
    if (stem.length >= 4) return `${escapeRegExp(stem)}[\\p{L}\\p{N}]*`;
  }
  return escapeRegExp(trimmed).replace(/\s+/g, "\\s*");
}

// Pick the 240-character window holding the most distinct matched terms
// (then the most matches), instead of whichever match happens to come first.
function densestWindowStart(text: string, pattern: RegExp, termPatterns: RegExp[]) {
  const matches = [...text.matchAll(pattern)].map((found) => ({
    index: found.index,
    term: termPatterns.findIndex((termPattern) => termPattern.test(found[0])),
  }));
  if (matches.length === 0) return 0;
  let best = { start: matches[0]!.index, distinct: 0, count: 0 };
  for (let i = 0; i < matches.length; i += 1) {
    const start = matches[i]!.index;
    const inside = matches.filter((match) => match.index >= start && match.index < start + EXCERPT_LENGTH - EXCERPT_LEAD);
    const distinct = new Set(inside.map((match) => match.term)).size;
    if (distinct > best.distinct || (distinct === best.distinct && inside.length > best.count)) {
      best = { start, distinct, count: inside.length };
    }
  }
  return Math.max(0, best.start - EXCERPT_LEAD);
}

export function localizedExcerpt(article: Article, terms: readonly string[], locale: Locale): SearchHighlightPart[] {
  const display = articleDisplay(article, locale);
  const bodyPath = display.locale === "en" ? article.bodyEnPath : article.bodyZhPath;
  const body = display.body || (bodyPath ? readMarkdownBody(bodyPath) : "");
  const text = plainExcerpt(`${display.excerpt} ${body}`, Number.MAX_SAFE_INTEGER);
  const unique = [...new Set(terms.map((term) => term.trim()).filter(Boolean))].sort((a, b) => b.length - a.length);
  const sources = unique.map(highlightPattern);
  const pattern = sources.length ? new RegExp(`(${sources.join("|")})`, "giu") : null;

  const start = pattern ? densestWindowStart(text, pattern, sources.map((source) => new RegExp(`^(?:${source})$`, "iu"))) : 0;
  const excerpt = `${start ? "…" : ""}${text.slice(start, start + EXCERPT_LENGTH)}${text.length > start + EXCERPT_LENGTH ? "…" : ""}`;
  if (!pattern) return [{ text: excerpt, highlighted: false }];
  // split() with one capture group puts the matches at odd indexes.
  return excerpt
    .split(pattern)
    .map((part, index) => ({ text: part, highlighted: index % 2 === 1 }))
    .filter((part) => part.text.length > 0);
}
