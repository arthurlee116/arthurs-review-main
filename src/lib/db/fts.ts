// Insert spaces between consecutive CJK characters so the unicode61 tokenizer
// treats each as a separate token (unicode61 groups contiguous CJK into one token).
// Used both when populating article_search during migrations and when syncing at runtime.
export function tokenizeForFts(text: string): string {
  return text
    .replace(/([\p{Script=Han}])/gu, " $1 ")
    .replace(/\s+/g, " ")
    .trim();
}

// The live article_search definition. Every rebuild (migrations 002, 003, 012,
// 014) builds a shadow table from this, so changing it needs a new migration
// that calls rebuildArticleSearchWithShadow.
//   porter              English stemming: search / searching / searched
//   remove_diacritics 2 Coruña matches coruna
// Han text is pre-split into single characters by tokenizeForFts; porter leaves
// those tokens alone.
export const ARTICLE_SEARCH_COLUMNS = [
  "title_zh",
  "title_en",
  "excerpt_zh",
  "excerpt_en",
  "body_zh",
  "body_en",
  "category",
  "tags",
] as const;

export function articleSearchTableDdl(tableName: string) {
  return `create virtual table ${tableName} using fts5(
  ${ARTICLE_SEARCH_COLUMNS.join(",\n  ")},
  tokenize = 'porter unicode61 remove_diacritics 2'
);`;
}

// bm25() column weights, in ARTICLE_SEARCH_COLUMNS order. A title hit is worth
// ten body hits; tags outrank the excerpt because they are chosen deliberately.
export const ARTICLE_SEARCH_BM25_WEIGHTS = {
  title_zh: 10,
  title_en: 10,
  excerpt_zh: 3,
  excerpt_en: 3,
  body_zh: 1,
  body_en: 1,
  category: 2,
  tags: 6,
} satisfies Record<(typeof ARTICLE_SEARCH_COLUMNS)[number], number>;

export const ARTICLE_SEARCH_BM25 = `bm25(article_search, ${ARTICLE_SEARCH_COLUMNS.map((column) => ARTICLE_SEARCH_BM25_WEIGHTS[column]).join(", ")})`;
