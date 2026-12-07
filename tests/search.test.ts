import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { articleInput } from "@/test/factories";
import { searchArticleResults } from "@/lib/services/search";

function searchArticles(query: string) {
  return searchArticleResults(query, { pageSize: 50 }).results.map((result) => result.article);
}

let tmpDir: string;

beforeEach(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "arthurs-review-search-"));
  process.env.DATA_DIR = tmpDir;
  process.env.SITE_URL = "http://localhost:3000";
  process.env.ADMIN_PASSWORD_HASH = "scrypt$16384$8$1$c2FsdA==$aGFzaA==";
  process.env.SESSION_SECRET = "0123456789abcdefghijklmnopqrstuvwxyzABCDEF";
  const { closeDb } = await import("@/lib/db/connection");
  closeDb();
});

afterEach(async () => {
  const { closeDb } = await import("@/lib/db/connection");
  closeDb();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("keyword search", () => {
  it("builds contiguous Chinese text as strict FTS phrases", async () => {
    const { buildFtsQuery } = await import("@/lib/services/search");

    expect(buildFtsQuery("城市的旁观者")).toBe('"城 市 的 旁 观 者"');
    expect(buildFtsQuery("城市 旁观者")).toBe('"城 市" AND "旁 观 者"');
    expect(buildFtsQuery("理性 道德")).toBe('("理 性" OR "reason" OR "rationality") AND ("道 德" OR "morality")');
    // Synonym groups add alternates, swapped inside the Han run.
    expect(buildFtsQuery("资本主义的坏处")).toBe('("资 本 主 义 的 坏 处" OR "capitalism 的 坏 处")');
    expect(buildFtsQuery("AI")).toBe('("AI" OR "人 工 智 能" OR "artificial intelligence")');
    // Latin words of 3+ characters are prefix matches; shorter ones are exact.
    expect(buildFtsQuery("glob ox")).toBe('"glob"* AND "ox"');
  });

  it("bounds raw Unicode input and FTS prefix tokens on the server", async () => {
    const { MAX_SEARCH_CODE_POINTS, MAX_SEARCH_TOKENS, buildFtsQuery, normalizeSearchQuery } = await import("@/lib/services/search");
    const raw = `${"😀".repeat(MAX_SEARCH_CODE_POINTS + 5)} ignored`;
    const normalized = normalizeSearchQuery(raw);

    expect(Array.from(normalized)).toHaveLength(MAX_SEARCH_CODE_POINTS);
    const fts = buildFtsQuery(Array.from({ length: MAX_SEARCH_TOKENS + 8 }, (_, index) => `t${index}`).join(" "));
    const clauses = fts.split(" AND ");
    expect(clauses).toHaveLength(MAX_SEARCH_TOKENS);
    expect(clauses.every((clause) => /^"t\d+"\*?$/.test(clause))).toBe(true);
    expect(fts).not.toContain(`t${MAX_SEARCH_TOKENS}`);
  });

  it("finds published articles by body text and ignores drafts", async () => {
    const { migrate } = await import("@/lib/db/migrate");
    const { createArticle, publishArticle } = await import("@/lib/services/articles");
    migrate();

    const published = createArticle(
      articleInput({
        titleZh: "城市旁观者",
        slug: "city-bystander",
        category: "society",
        excerptZh: "城市如何塑造沉默",
        seoDescription: "城市分析",
        bodyZh: "地铁、租房和旁观者心态",
      }),
    );
    createArticle(
      articleInput({
        titleZh: "草稿文章",
        slug: "draft-only",
        category: "society",
        excerptZh: "旁观者",
        seoDescription: "草稿",
        bodyZh: "旁观者",
      }),
    );

    publishArticle(published.id);

    const results = searchArticles("旁观者");
    expect(results.map((article) => article.slug)).toEqual(["city-bystander"]);
  });

  it("indexes both languages for bilingual public search", async () => {
    const { migrate } = await import("@/lib/db/migrate");
    const { getDb } = await import("@/lib/db/connection");
    const { createArticle, publishArticle } = await import("@/lib/services/articles");
    migrate();

    publishArticle(
      createArticle(
        articleInput({
          titleZh: "只搜索中文文稿",
          titleEn: "UnindexedEnglish Title",
          slug: "chinese-search-corpus-only",
          excerptZh: "英文原稿不属于搜索范围",
          excerptEn: "UnindexedEnglish excerpt.",
          bodyZh: "中文正文仍然可以正常搜索。",
          bodyEn: "UnindexedEnglish manuscript body.",
        }),
      ).id,
    );

    expect(searchArticles("UnindexedEnglish").map((article) => article.slug)).toEqual(["chinese-search-corpus-only"]);
    expect(searchArticles("中文正文").map((article) => article.slug)).toEqual(["chinese-search-corpus-only"]);
    expect(getDb().prepare("select title_en, excerpt_en, body_en from article_search").get()).toEqual({
      title_en: "UnindexedEnglish Title",
      excerpt_en: "UnindexedEnglish excerpt.",
      body_en: "UnindexedEnglish manuscript body.",
    });
  });

  it("keeps the FTS index when migrate runs again", async () => {
    const { migrate } = await import("@/lib/db/migrate");
    const { createArticle, publishArticle } = await import("@/lib/services/articles");
    migrate();

    const published = createArticle(
      articleInput({
        titleZh: "迁移后的搜索",
        slug: "search-after-migrate",
        category: "society",
        excerptZh: "索引不应该被清空",
        seoDescription: "迁移搜索",
        bodyZh: "二次迁移之后仍然能搜到这篇文章",
      }),
    );
    publishArticle(published.id);

    migrate();

    const results = searchArticles("二次迁移");
    expect(results.map((article) => article.slug)).toEqual(["search-after-migrate"]);
  });

  it("migrates the old contentless FTS table and rebuilds published article rows", async () => {
    const { migrate } = await import("@/lib/db/migrate");
    const { getDb } = await import("@/lib/db/connection");
    const { createArticle, publishArticle } = await import("@/lib/services/articles");
    migrate();

    const published = createArticle(
      articleInput({
        titleZh: "旧索引迁移",
        slug: "old-fts-migration",
        category: "society",
        excerptZh: "旧表需要重建",
        seoDescription: "旧索引迁移",
        bodyZh: "contentless 表迁移后仍然能搜到",
      }),
    );
    publishArticle(published.id);

    getDb().exec(`
      drop table article_search;
      create virtual table article_search using fts5(
        title_zh,
        title_en,
        excerpt_zh,
        excerpt_en,
        body_zh,
        body_en,
        category,
        tags,
        content='',
        tokenize='unicode61'
      );
    `);
    const { rebuildArticleSearchWithShadow } = await import("@/lib/db/migrate");
    getDb().transaction(() => rebuildArticleSearchWithShadow(getDb())).immediate();

    const results = searchArticles("contentless");
    expect(results.map((article) => article.slug)).toEqual(["old-fts-migration"]);
  });

  it("returns highlighted snippet parts for public search results", async () => {
    const { migrate } = await import("@/lib/db/migrate");
    const { createArticle, publishArticle } = await import("@/lib/services/articles");
    const { searchArticleResults } = await import("@/lib/services/search");
    migrate();

    const published = createArticle(
      articleInput({
        titleZh: "城市旁观者",
        slug: "highlighted-bystander",
        category: "society",
        excerptZh: "城市如何塑造沉默",
        seoDescription: "城市分析",
        bodyZh: "地铁、租房和旁观者心态，让人学会保持距离。",
      }),
    );
    publishArticle(published.id);

    const page = searchArticleResults("旁观者");
    expect(page.total).toBe(1);
    expect(page.page).toBe(1);
    expect(page.totalPages).toBe(1);
    expect(page.results[0].article.slug).toBe("highlighted-bystander");
    expect(page.results[0].excerptParts).toContainEqual({ text: "旁观者", highlighted: true });
    expect(page.results[0].excerptParts.map((part) => part.text).join("")).toContain("旁观者");
  });

  it("does not match scattered Chinese characters from a phrase", async () => {
    const { migrate } = await import("@/lib/db/migrate");
    const { createArticle, publishArticle } = await import("@/lib/services/articles");
    const { searchArticleResults } = await import("@/lib/services/search");
    migrate();

    publishArticle(
      createArticle(
        articleInput({
          titleZh: "资本主义问题",
          slug: "capitalism-harms",
          bodyZh: "资本主义的坏处包括系统性的剥削。",
        }),
      ).id,
    );
    publishArticle(
      createArticle(
        articleInput({
          titleZh: "分散字符陷阱",
          slug: "scattered-character-trap",
          bodyZh: "自己的资产阶级幻觉，认为可以靠改良主义，坏处很多，根本没有出路。",
        }),
      ).id,
    );

    const page = searchArticleResults("资本主义的坏处");

    expect(page.results.map((result) => result.article.slug)).toEqual(["capitalism-harms"]);
    expect(page.results[0]?.excerptParts.filter((part) => part.highlighted).map((part) => part.text)).toEqual([
      "资本主义的坏处",
    ]);
  });

  it("paginates public search results with stable ordering", async () => {
    const { migrate } = await import("@/lib/db/migrate");
    const { createArticle, publishArticle } = await import("@/lib/services/articles");
    const { searchArticleResults } = await import("@/lib/services/search");
    migrate();

    for (let index = 1; index <= 12; index += 1) {
      const article = createArticle(
        articleInput({
          titleZh: `共同词文章 ${index}`,
          slug: `shared-term-${index}`,
          category: "society",
          excerptZh: `共同词摘要 ${index}`,
          seoDescription: `共同词 SEO ${index}`,
          bodyZh: `共同词正文 ${index}`,
        }),
      );
      publishArticle(article.id);
    }

    const page = searchArticleResults("共同词", { page: 2, pageSize: 5 });
    expect(page.total).toBe(12);
    expect(page.page).toBe(2);
    expect(page.pageSize).toBe(5);
    expect(page.totalPages).toBe(3);
    expect(page.hasPreviousPage).toBe(true);
    expect(page.hasNextPage).toBe(true);
    expect(page.results.map((result) => result.article.slug)).toEqual([
      "shared-term-7",
      "shared-term-6",
      "shared-term-5",
      "shared-term-4",
      "shared-term-3",
    ]);
  });

  it("clamps invalid and out-of-range public search pages", async () => {
    const { migrate } = await import("@/lib/db/migrate");
    const { createArticle, publishArticle } = await import("@/lib/services/articles");
    const { searchArticleResults } = await import("@/lib/services/search");
    migrate();

    const article = createArticle(
      articleInput({
        titleZh: "只有一页",
        slug: "single-search-page",
        category: "society",
        excerptZh: "唯一结果",
        seoDescription: "唯一结果",
        bodyZh: "唯一结果",
      }),
    );
    publishArticle(article.id);

    expect(searchArticleResults("唯一结果", { page: -3 }).page).toBe(1);
    expect(searchArticleResults("唯一结果", { page: 99 }).page).toBe(1);
    expect(searchArticleResults("   ", { page: 5 })).toMatchObject({
      page: 1,
      total: 0,
      totalPages: 0,
      results: [],
      hasPreviousPage: false,
      hasNextPage: false,
    });
    expect(searchArticleResults("!!!", { page: 5 })).toMatchObject({
      page: 1,
      total: 0,
      totalPages: 0,
      results: [],
      hasPreviousPage: false,
      hasNextPage: false,
    });
  });

  it("batch-loads tags once for a page of search results", async () => {
    const { migrate } = await import("@/lib/db/migrate");
    const { getDb } = await import("@/lib/db/connection");
    const { createArticle, publishArticle } = await import("@/lib/services/articles");
    const { searchArticleResults } = await import("@/lib/services/search");
    migrate();
    for (let index = 1; index <= 4; index += 1) {
      publishArticle(createArticle(articleInput({ titleZh: `批量标签 ${index}`, slug: `batch-tags-${index}`, bodyZh: "批量标签关键词" })).id);
    }
    const prepare = vi.spyOn(getDb(), "prepare");

    expect(searchArticleResults("批量标签关键词").results).toHaveLength(4);

    const tagQueries = prepare.mock.calls.filter(([sql]) => String(sql).includes("join article_revision_tags"));
    expect(tagQueries).toHaveLength(1);
    prepare.mockRestore();
  });
});

describe("ranked keyword search", () => {
  async function publish(overrides: Parameters<typeof articleInput>[0]) {
    const { createArticle, publishArticle } = await import("@/lib/services/articles");
    return publishArticle(createArticle(articleInput(overrides)).id);
  }

  beforeEach(async () => {
    const { migrate } = await import("@/lib/db/migrate");
    migrate();
  });

  it("ranks a title hit above repeated body mentions", async () => {
    await publish({ titleZh: "随笔", slug: "body-only", bodyZh: "灯塔 灯塔 灯塔 灯塔 灯塔，海边的灯塔。" });
    await publish({ titleZh: "灯塔", slug: "title-hit", bodyZh: "一首短诗。" });

    expect(searchArticles("灯塔").map((article) => article.slug)).toEqual(["title-hit", "body-only"]);
  });

  it("falls back to every word in any order, then to any word", async () => {
    const { searchArticleResults } = await import("@/lib/services/search");
    await publish({ titleZh: "机器学习的边界", slug: "ml", bodyZh: "机器学习能做什么。" });
    await publish({ titleZh: "海边", slug: "sea", bodyZh: "看海的一天。" });

    await publish({ titleZh: "学习机器", slug: "exact-phrase", bodyZh: "一个词。" });
    const reordered = searchArticleResults("学习机器");
    expect(reordered.match).toBe("exact");
    expect(reordered.results.map((result) => result.article.slug)).toEqual(["exact-phrase", "ml"]);
    expect(reordered.results[1]!.excerptParts.filter((part) => part.highlighted).map((part) => part.text)).toEqual(
      expect.arrayContaining(["机器", "学习"]),
    );

    const partial = searchArticleResults("机器学习 火星殖民");
    expect(partial.match).toBe("partial");
    expect(partial.results.map((result) => result.article.slug).sort()).toEqual(["exact-phrase", "ml"]);
    expect(searchArticleResults("火星殖民")).toMatchObject({ total: 0, match: null });

    expect(searchArticleResults("机器学习").match).toBe("exact");
  });

  it("matches synonyms across Chinese and English", async () => {
    await publish({ titleZh: "人工智能的限制", slug: "zh-ai", bodyZh: "人工智能并不神秘。" });
    await publish({ titleZh: "在AI下人类的未来", slug: "mixed-ai", bodyZh: "AI 会改变工作。" });

    expect(searchArticles("AI").map((article) => article.slug).sort()).toEqual(["mixed-ai", "zh-ai"]);
    expect(searchArticles("人工智能").map((article) => article.slug).sort()).toEqual(["mixed-ai", "zh-ai"]);
    expect(searchArticles("人工智能下人类").map((article) => article.slug)).toEqual(["mixed-ai"]);
  });

  it("accepts several synonym-expanded terms and boosts titles matched through a synonym", async () => {
    await publish({ titleZh: "道德与理性", slug: "morality", bodyZh: "道德和理性的关系。" });
    await publish({ titleZh: "杂谈", slug: "chatter", bodyZh: "理性 道德 理性 道德 理性 道德，morality and reason." });

    // The exact phrase hit comes first; the title with the words reordered follows.
    expect(searchArticles("理性道德").map((article) => article.slug)).toEqual(["chatter", "morality"]);
    expect(searchArticles("morality").map((article) => article.slug)).toEqual(["morality", "chatter"]);
  });

  it("stems English words and ignores diacritics", async () => {
    await publish({
      titleZh: "加利西亚",
      titleEn: "Walking in A Coruña",
      slug: "coruna",
      excerptEn: "Notes from the coast.",
      bodyEn: "We searched the old town for the lighthouse.",
    });

    expect(searchArticles("searching").map((article) => article.slug)).toEqual(["coruna"]);
    expect(searchArticles("coruna").map((article) => article.slug)).toEqual(["coruna"]);
  });

  it("filters by category and tag, with or without text", async () => {
    const { createTag } = await import("@/lib/services/tags");
    const tag = createTag("Galicia");
    await publish({ titleZh: "灯塔日记", slug: "life-lighthouse", category: "life", bodyZh: "灯塔", tagIds: [tag.id] });
    await publish({ titleZh: "灯塔评论", slug: "commentary-lighthouse", category: "commentary", bodyZh: "灯塔" });

    expect(searchArticles("cat:life").map((article) => article.slug)).toEqual(["life-lighthouse"]);
    expect(searchArticles("灯塔 分类：时事评论").map((article) => article.slug)).toEqual(["commentary-lighthouse"]);
    expect(searchArticles("灯塔 tag:galicia").map((article) => article.slug)).toEqual(["life-lighthouse"]);
    // An unknown category is searched as text rather than filtering everything out.
    expect(searchArticles("cat:灯塔").map((article) => article.slug).sort()).toEqual(["commentary-lighthouse", "life-lighthouse"]);
  });

  it("suggests a correction for a misspelled Latin word that has results", async () => {
    const { searchArticleResults } = await import("@/lib/services/search");
    await publish({ titleZh: "灯塔", titleEn: "Lighthouse", slug: "lighthouse", excerptEn: "A poem.", bodyEn: "The lighthouse keeps watch." });

    const page = searchArticleResults("lighthuose");
    expect(page.total).toBe(0);
    expect(page.suggestion).toBe("lighthouse");
    expect(searchArticleResults("灯塔").suggestion).toBeNull();
    expect(searchArticleResults("zzzzqqqq").suggestion).toBeNull();
  });

  it("starts the excerpt at the passage where the matched terms cluster", async () => {
    const { searchArticleResults } = await import("@/lib/services/search");
    const filler = "无关的铺垫文字。".repeat(60);
    await publish({
      titleZh: "长文",
      slug: "long-read",
      excerptZh: "摘要",
      bodyZh: `开头只提一次机器。${filler}这里机器学习和学习机器都出现了，机器与学习密集出现。${filler}`,
    });

    const [result] = searchArticleResults("机器 学习").results;
    const excerpt = result!.excerptParts.map((part) => part.text).join("");
    expect(excerpt.startsWith("…")).toBe(true);
    expect(excerpt).toContain("机器学习和学习机器");
    expect(excerpt).not.toContain("开头只提一次");
  });
});
