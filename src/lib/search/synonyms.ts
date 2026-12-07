// Hand-kept synonym groups. A query word that matches any member (case-insensitive)
// also searches for every other member of its group. This covers most of what the
// retired embedding model ever helped with on this blog: the same idea written in
// Chinese and English, or under two common names.
//
// Keep groups tight. A group that is too broad ("国家" ↔ "政府") quietly turns
// precise searches into noisy ones, and bm25 cannot tell the difference.
export const SYNONYM_GROUPS: readonly (readonly string[])[] = [
  ["AI", "人工智能", "artificial intelligence"],
  ["大模型", "LLM", "大语言模型", "language model"],
  ["AI 安全", "AI safety", "AI security"],
  ["马克思", "Marx"],
  ["马克思主义", "Marxism"],
  ["共产主义", "communism"],
  ["社会主义", "socialism"],
  ["资本主义", "capitalism"],
  ["国际歌", "Internationale"],
  ["柯察金", "保尔", "Korchagin"],
  ["刻板印象", "stereotype", "stereotypes"],
  ["全球化", "globalization", "globalisation"],
  ["青少年", "未成年人", "teenager", "teenagers", "teen"],
  ["反战", "anti-war"],
  ["战争", "war"],
  ["道德", "morality"],
  ["理性", "reason", "rationality"],
  ["浪漫主义", "romanticism"],
  ["阿Q", "精神胜利法"],
  ["潜规则", "unwritten rules"],
  ["丛林法则", "law of the jungle"],
  ["家庭", "family"],
  ["制度", "institution", "institutions"],
  ["国家为什么会失败", "Why Nations Fail"],
  ["阿西莫格鲁", "Acemoglu"],
  ["流感", "flu", "influenza"],
  ["西班牙", "Spain", "España"],
  ["加利西亚", "Galicia"],
  ["圣地亚哥", "Santiago", "Santiago de Compostela"],
  ["拉科鲁尼亚", "A Coruña", "Coruña"],
  ["赫拉克勒斯灯塔", "Torre de Hercules", "Tower of Hercules"],
  ["灯塔", "lighthouse"],
  ["巴塞罗那", "Barcelona"],
  ["加泰罗尼亚", "Catalunya", "Catalonia", "Cataluña"],
  ["抗议", "protest", "protesters"],
  ["音乐", "music"],
  ["上帝", "神", "God"],
];

function key(value: string) {
  return value.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();
}

const groupsByMember = new Map<string, readonly string[]>();
for (const group of SYNONYM_GROUPS) {
  for (const member of group) {
    const existing = groupsByMember.get(key(member)) ?? [];
    groupsByMember.set(key(member), [...new Set([...existing, ...group])]);
  }
}

/** Other spellings of `term`, not including `term` itself. */
export function synonymsOf(term: string): string[] {
  const own = key(term);
  return (groupsByMember.get(own) ?? []).filter((member) => key(member) !== own);
}

/** Every synonym member that occurs inside `text`, longest first. */
export function synonymMembersWithin(text: string): string[] {
  const haystack = key(text);
  return [...groupsByMember.keys()]
    .filter((member) => member.length > 0 && haystack.includes(member))
    .sort((a, b) => b.length - a.length);
}

export function normalizeSynonymKey(value: string) {
  return key(value);
}
