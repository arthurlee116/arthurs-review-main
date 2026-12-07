import { SYNONYM_GROUPS } from "./synonyms";

// "Did you mean" for Latin-script typos. Han input comes through an IME, which
// already picks real words, so Han terms never get suggestions.
//
// The vocabulary is built from raw article text, not from fts5vocab: the index
// stores porter stems ("philosophi"), which would make ugly suggestions.

export type VocabularySource = () => Iterable<string>;

type Vocabulary = Map<string, number>;

const WORD = /[\p{Script=Latin}\p{N}][\p{Script=Latin}\p{N}'’-]*[\p{Script=Latin}\p{N}]/gu;

export function buildVocabulary(documents: Iterable<string>): Vocabulary {
  const frequency: Vocabulary = new Map();
  const add = (text: string) => {
    for (const word of new Set((text.match(WORD) ?? []).map((value) => value.toLowerCase()))) {
      if (word.length >= 3) frequency.set(word, (frequency.get(word) ?? 0) + 1);
    }
  };
  for (const document of documents) add(document);
  for (const group of SYNONYM_GROUPS) add(group.join(" "));
  return frequency;
}

/** Optimal string alignment distance (Levenshtein plus adjacent transpositions), capped. */
export function editDistance(a: string, b: string, limit: number) {
  if (Math.abs(a.length - b.length) > limit) return limit + 1;
  const rows = Array.from({ length: a.length + 1 }, (_, i) => {
    const row = Array.from<number>({ length: b.length + 1 }).fill(0);
    row[0] = i;
    return row;
  });
  for (let j = 0; j <= b.length; j += 1) rows[0]![j] = j;
  for (let i = 1; i <= a.length; i += 1) {
    let best = Infinity;
    for (let j = 1; j <= b.length; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let value = Math.min(rows[i - 1]![j]! + 1, rows[i]![j - 1]! + 1, rows[i - 1]![j - 1]! + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) value = Math.min(value, rows[i - 2]![j - 2]! + 1);
      rows[i]![j] = value;
      best = Math.min(best, value);
    }
    if (best > limit) return limit + 1;
  }
  return rows[a.length]![b.length]!;
}

export function suggestWord(word: string, vocabulary: Vocabulary): string | null {
  const wanted = word.toLowerCase();
  if (wanted.length < 4 || !/^[\p{Script=Latin}\p{N}'’-]+$/u.test(wanted) || vocabulary.has(wanted)) return null;
  const limit = wanted.length <= 6 ? 1 : 2;
  let best: { word: string; distance: number; frequency: number } | null = null;
  for (const [candidate, frequency] of vocabulary) {
    const distance = editDistance(wanted, candidate, limit);
    if (distance > limit) continue;
    if (!best || distance < best.distance || (distance === best.distance && frequency > best.frequency)) {
      best = { word: candidate, distance, frequency };
    }
  }
  return best?.word ?? null;
}

/** Replace each misspelled Latin word in `query`; null when nothing changes. */
export function suggestQuery(query: string, vocabulary: Vocabulary): string | null {
  let changed = false;
  const suggested = query.replace(/[\p{Script=Latin}\p{N}'’-]+/gu, (word) => {
    const replacement = suggestWord(word, vocabulary);
    if (!replacement) return word;
    changed = true;
    return replacement;
  });
  return changed ? suggested : null;
}

let cached: { key: string; vocabulary: Vocabulary } | null = null;

/** Vocabulary cached until `key` (derived from the published corpus) changes. */
export function cachedVocabulary(key: string, source: VocabularySource) {
  if (cached?.key !== key) cached = { key, vocabulary: buildVocabulary(source()) };
  return cached.vocabulary;
}
