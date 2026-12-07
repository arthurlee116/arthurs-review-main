import { categoryIds, categoryLabel, type CategoryId } from "@/lib/content/categories";
import { MAX_SEARCH_CODE_POINTS, MAX_SEARCH_TOKENS } from "@/lib/search-limits";
import { normalizeSynonymKey, synonymMembersWithin, synonymsOf } from "./synonyms";

// How a page of results was found. Each tier runs only when the one before it
// matched nothing:
//   exact      every term, each contiguous Han run as an exact phrase
//   all-words  every word (Han runs segmented by ICU), in any order and position
//   partial    any one word; ranked by how many and how strongly they match
export type SearchMatchTier = "exact" | "all-words" | "partial";

export type SearchTierPlan = {
  tier: SearchMatchTier;
  expression: string;
  highlightTerms: string[];
};

export type SearchFilters = {
  categories: CategoryId[];
  tags: string[];
};

export type ParsedSearchQuery = {
  /** The trimmed, length-bounded input as the user typed it. */
  query: string;
  /** The query without filter tokens, for title matching and highlighting. */
  text: string;
  terms: SearchTerm[];
  filters: SearchFilters;
};

type SearchTerm = { text: string; han: boolean };

const HAN_RUN = /^\p{Script=Han}+$/u;
const FILTER_TOKEN = /^(tag|tags|标签|cat|category|分类)[:：](.+)$/iu;
const MAX_ALTERNATES = 8;

// Function words that carry no topic on their own. Only dropped in the
// all-words and partial tiers; the exact tier keeps the phrase intact.
const HAN_STOPWORDS = new Set(
  "的 了 是 在 和 与 及 或 也 都 就 而 之 吗 呢 吧 啊 着 过 这 那 这个 那个 一个 一些 为 为了 对 把 被 让 给 从 到 向 会 能 要 我 你 他 她 它 我们 你们 他们 有 没 没有 什么 怎么 怎样 如何 为什么 哪 哪些 吗 关于 一种".split(" "),
);
const WORD_STOPWORDS = new Set(
  "a an the of to in on at by for with from as is are was were be been it its this that these those and or but not no do does did how what why which who".split(" "),
);

let segmenter: Intl.Segmenter | null = null;
// ICU's dictionary only knows common words; a rare name or phrase comes back
// as single characters (独有新词 → 独/有/新/词). Matching those characters
// independently finds nearly every article, so glue consecutive single
// characters back into one phrase.
function segmentHan(text: string) {
  segmenter ??= new Intl.Segmenter("zh", { granularity: "word" });
  const words: string[] = [];
  let run = "";
  for (const part of segmenter.segment(text)) {
    if (!part.isWordLike) continue;
    if (Array.from(part.segment).length === 1) {
      run += part.segment;
      continue;
    }
    if (run) words.push(run);
    run = "";
    words.push(part.segment);
  }
  if (run) words.push(run);
  return words;
}

export function normalizeSearchQuery(raw: string) {
  return Array.from(raw.normalize("NFKC").trim()).slice(0, MAX_SEARCH_CODE_POINTS).join("");
}

function resolveCategory(value: string): CategoryId | null {
  const wanted = value.toLowerCase();
  return (
    categoryIds.find(
      (id) => id === wanted || categoryLabel(id, "zh") === value || categoryLabel(id, "en").toLowerCase() === wanted,
    ) ?? null
  );
}

// FTS5 treats everything between double quotes as one phrase; strip the few
// characters that could break out of it or that unicode61 would drop anyway.
function cleanPhraseText(text: string) {
  return text.replace(/["*^(){}[\]~|]/g, " ").replace(/\s+/g, " ").trim();
}

/** Han characters become one token each; other text is left for unicode61. */
function phraseTokens(text: string) {
  return cleanPhraseText(text)
    .replace(/(\p{Script=Han})/gu, " $1 ")
    .split(/\s+/)
    .filter((token) => /[\p{L}\p{N}]/u.test(token));
}

function phrase(text: string, prefix = false) {
  const tokens = phraseTokens(text);
  if (tokens.length === 0) return null;
  return `"${tokens.join(" ")}"${prefix ? "*" : ""}`;
}

// Prefix-match single Latin words of 3+ characters, so "glob" finds
// "globalization". Shorter prefixes ("ai*") match far too much.
function wantsPrefix(text: string) {
  return !HAN_RUN.test(text) && /^[\p{L}\p{N}]{3,}$/u.test(text);
}

function anyOf(phrases: Array<string | null>) {
  const unique = [...new Set(phrases.filter((value): value is string => Boolean(value)))].slice(0, MAX_ALTERNATES);
  if (unique.length === 0) return null;
  return unique.length === 1 ? unique[0]! : `(${unique.join(" OR ")})`;
}

export function parseSearchQuery(raw: string): ParsedSearchQuery {
  const query = normalizeSearchQuery(raw);
  const filters: SearchFilters = { categories: [], tags: [] };
  const textParts: string[] = [];

  for (const token of query.split(/\s+/).filter(Boolean)) {
    const filter = token.match(FILTER_TOKEN);
    if (filter) {
      const [, name, value] = filter;
      if (/^(tag|tags|标签)$/iu.test(name!)) {
        filters.tags.push(value!);
        continue;
      }
      const category = resolveCategory(value!);
      if (category) {
        filters.categories.push(category);
        continue;
      }
      // An unknown category is more likely a typo than an intent to see
      // nothing, so search for its value as text instead.
      textParts.push(value!);
      continue;
    }
    textParts.push(token);
  }

  const text = textParts.join(" ");
  const terms: SearchTerm[] = [];
  let tokenCount = 0;
  for (const part of text.match(/\p{Script=Han}+|[^\p{Script=Han}\s]+/gu) ?? []) {
    if (tokenCount >= MAX_SEARCH_TOKENS) break;
    const han = HAN_RUN.test(part);
    if (han) {
      const characters = Array.from(part).slice(0, MAX_SEARCH_TOKENS - tokenCount);
      terms.push({ text: characters.join(""), han });
      tokenCount += characters.length;
      continue;
    }
    const cleaned = cleanPhraseText(part);
    if (!cleaned || !/[\p{L}\p{N}]/u.test(cleaned)) continue;
    terms.push({ text: cleaned, han });
    tokenCount += 1;
  }

  return { query, text, terms, filters };
}

/** Alternates for a contiguous Han run: the run itself plus synonym swaps inside it. */
function hanAlternates(text: string) {
  const alternates = [text];
  for (const member of synonymMembersWithin(text)) {
    // Single characters ("神") are only swapped when they are the whole run;
    // replacing them inside longer words ("精神") produces nonsense.
    if (Array.from(member).length < 2 && normalizeSynonymKey(text) !== member) continue;
    const at = normalizeSynonymKey(text).indexOf(member);
    if (at < 0) continue;
    const head = text.slice(0, at);
    const tail = text.slice(at + member.length);
    for (const synonym of synonymsOf(member)) alternates.push(`${head}${synonym}${tail}`);
  }
  return [...new Set(alternates)];
}

function strictClause(term: SearchTerm) {
  if (term.han) return { clause: anyOf(hanAlternates(term.text).map((value) => phrase(value))), alternates: hanAlternates(term.text) };
  const alternates = [term.text, ...synonymsOf(term.text)];
  return {
    clause: anyOf(alternates.map((value, index) => phrase(value, index === 0 && wantsPrefix(value)))),
    alternates,
  };
}

function wordUnits(terms: SearchTerm[]) {
  const units: string[] = [];
  for (const term of terms) {
    if (!term.han) {
      if (!WORD_STOPWORDS.has(term.text.toLowerCase())) units.push(term.text);
      continue;
    }
    const words = segmentHan(term.text).filter((word) => !HAN_STOPWORDS.has(word));
    units.push(...(words.length ? words : [term.text]));
  }
  return [...new Set(units)];
}

function wordClause(unit: string) {
  const alternates = [unit, ...synonymsOf(unit)];
  return { clause: anyOf(alternates.map((value, index) => phrase(value, index === 0 && wantsPrefix(value)))), alternates };
}

/** The strict (exact tier) FTS5 expression, or "" when the query has no searchable text. */
export function buildFtsQuery(raw: string) {
  return planSearchTiers(parseSearchQuery(raw))[0]?.expression ?? "";
}

export function planSearchTiers(parsed: ParsedSearchQuery): SearchTierPlan[] {
  if (parsed.terms.length === 0) return [];
  const plans: SearchTierPlan[] = [];

  const strict = parsed.terms.map(strictClause).filter((entry) => entry.clause);
  if (strict.length === 0) return [];
  let strictExpression = strict.map((entry) => entry.clause).join(" AND ");
  const strictHighlights = strict.flatMap((entry) => entry.alternates);
  // A multi-word synonym typed in full ("why nations fail") also matches its
  // other spellings as a whole.
  const wholeSynonyms = synonymsOf(parsed.text);
  if (wholeSynonyms.length && parsed.terms.length > 1) {
    const whole = anyOf(wholeSynonyms.map((value) => phrase(value)));
    if (whole) strictExpression = `(${strictExpression}) OR ${whole}`;
    strictHighlights.push(...wholeSynonyms);
  }
  plans.push({ tier: "exact", expression: strictExpression, highlightTerms: strictHighlights });

  const units = wordUnits(parsed.terms);
  const unitClauses = units.map(wordClause).filter((entry) => entry.clause);
  const wordsExpression = unitClauses.map((entry) => entry.clause).join(" AND ");
  if (unitClauses.length > 0 && wordsExpression !== strictExpression) {
    plans.push({ tier: "all-words", expression: wordsExpression, highlightTerms: unitClauses.flatMap((entry) => entry.alternates) });
  }

  // Single Han characters match almost every article, so the partial tier
  // never relies on them.
  const partialClauses = unitClauses.filter((_, index) => Array.from(units[index]!).length > 1 || !HAN_RUN.test(units[index]!));
  if (partialClauses.length > 1) {
    plans.push({
      tier: "partial",
      expression: partialClauses.map((entry) => entry.clause).join(" OR "),
      highlightTerms: partialClauses.flatMap((entry) => entry.alternates),
    });
  }

  return plans;
}
