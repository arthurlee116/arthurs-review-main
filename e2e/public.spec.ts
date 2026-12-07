import fs from "node:fs";
import { expect, test } from "./fixtures";

const baseURL = process.env.PLAYWRIGHT_BASE_URL ?? "http://127.0.0.1:3100";
const expectedSiteURL = (process.env.E2E_EXPECTED_SITE_URL ?? baseURL).replace(/\/$/, "");

test("home page keeps the classic masthead and exposes every public archive", async ({ page }) => {
  await page.goto("/zh");
  await expect(page.getByRole("heading", { name: "Arthur's Review" })).toBeVisible();
  const publicNav = page.getByRole("navigation").first();
  for (const label of ["首页", "推荐", "时事评论", "社会分析", "杂七杂八", "生活", "归档", "发表存证", "关于"]) {
    await expect(publicNav.getByRole("link", { name: label, exact: true })).toBeVisible();
  }
});

test("mobile masthead stays stable above the nav", async ({ page }) => {
  await page.setViewportSize({ width: 393, height: 956 });
  await page.goto("/zh");
  await page.waitForLoadState("networkidle");
  await page.addStyleTag({ content: 'html { font-size: 22px; } header h1 { font-family: Georgia, serif; }' });

  const layout = await page.evaluate(() => {
    const lineCount = (element: Element) => {
      const range = document.createRange();
      range.selectNodeContents(element);
      return new Set([...range.getClientRects()].map((rect) => Math.round(rect.top * 10) / 10)).size;
    };
    const title = document.querySelector("header h1")!;
    const titleText = document.createRange();
    titleText.selectNodeContents(title);
    const titleRect = titleText.getBoundingClientRect();
    const accentRect = document.querySelector("header.container > div:last-child")!.getBoundingClientRect();
    const navRect = document.querySelector("nav")!.getBoundingClientRect();

    return {
      textSizeAdjust: getComputedStyle(document.documentElement).webkitTextSizeAdjust,
      titleLines: lineCount(title),
      titleFits: titleRect.left >= 0 && titleRect.right <= innerWidth,
      navFollowsMasthead: navRect.top > accentRect.bottom,
      noticeOnHome: Boolean(document.querySelector(".contact-notice")),
    };
  });

  expect(layout.textSizeAdjust).toBe("100%");
  expect(layout.titleLines).toBe(1);
  expect(layout.titleFits).toBe(true);
  expect(layout.navFollowsMasthead).toBe(true);
  expect(layout.noticeOnHome).toBe(false);
});

test("mobile home article titles share one size", async ({ page }) => {
  await page.setViewportSize({ width: 393, height: 956 });
  await page.goto("/zh");
  const titles = page.locator("main article h2");
  await expect(titles).toHaveCount(12);
  const sizes = await titles.evaluateAll((titles) => titles.map((title) => getComputedStyle(title).fontSize));
  expect(new Set(sizes)).toEqual(new Set(["24px"]));

  await page.setViewportSize({ width: 1280, height: 900 });
  await expect(titles.first()).toHaveCSS("font-size", "48px");
  await expect(titles.nth(1)).toHaveCSS("font-size", "30px");
});

test("article opening paragraph shares the body size", async ({ page }) => {
  for (const width of [393, 1280]) {
    await page.setViewportSize({ width, height: 956 });
    await page.goto("/zh/misc/night-lines");
    const paragraphs = page.locator("main article .prose > p");
    await expect(paragraphs).toHaveCount(2);
    const sizes = await paragraphs.evaluateAll((paragraphs) => paragraphs.map((paragraph) => getComputedStyle(paragraph).fontSize));
    expect(sizes).toEqual([width === 393 ? "18px" : "20px", width === 393 ? "18px" : "20px"]);
  }
});

test("mobile article titles use the seven-character wrapping threshold", async ({ page }) => {
  await page.setViewportSize({ width: 393, height: 956 });

  const titleLayout = async (path: string) => {
    await page.goto(path);
    await page.addStyleTag({ content: "html { font-size: 22px; }" });
    const title = page.locator("main article h1");
    await expect(title).toBeVisible();
    return title.evaluate((title) => {
      const range = document.createRange();
      range.selectNodeContents(title);
      const rects = [...range.getClientRects()];
      return {
        lines: new Set(rects.map((rect) => Math.round(rect.top * 10) / 10)).size,
        textWrap: getComputedStyle(title).textWrap,
      };
    });
  };

  await expect(titleLayout("/zh/misc/night-lines")).resolves.toMatchObject({ lines: 1 });
  await expect(titleLayout("/zh/society/city-bystander")).resolves.toMatchObject({ lines: 2, textWrap: "balance" });
});

test("listing caps move the thirteenth article into Archive", async ({ page }) => {
  const archivedTitle = "E2E 上限文章 13";

  await page.goto("/zh");
  await expect(page.getByRole("main").locator("article")).toHaveCount(12);
  await expect(page.getByRole("main").getByRole("link", { name: archivedTitle })).toHaveCount(0);

  await page.goto("/zh/commentary");
  await expect(page.getByRole("main").locator("article")).toHaveCount(8);
  await expect(page.getByRole("main").getByRole("link", { name: archivedTitle })).toHaveCount(0);

  await page.goto("/zh/archive");
  await expect(page.getByRole("main").getByRole("link", { name: archivedTitle })).toBeVisible();
});

test("article without English body still offers the header language switch", async ({ page }) => {
  await page.goto("/zh/commentary/short-note");
  await expect(page.locator("main [data-language-switch]")).toHaveCount(0);
  // PPR can retain a hidden fallback nav alongside the resolved one.
  await expect(page.locator("nav:visible [data-language-switch]").first().getByRole("button", { name: "English", exact: true })).toBeVisible();
});

test("article feedback stays out of the way and points readers to comments", async ({ page }) => {
  await page.goto("/zh/commentary/short-note");

  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "读完了？来挑错。" })).toBeVisible();
  await expect(page.getByRole("link", { name: "写评论" })).toHaveAttribute("href", "#comments");
  await expect(page.getByText(/bookspiano/)).toHaveCount(0);
});

test("a reader comment is held for review instead of appearing immediately", async ({ page }) => {
  await page.goto("/zh/commentary/short-note");
  const comments = page.getByRole("region", { name: /评论/ });
  const body = `E2E 评论 ${Date.now()}`;
  await comments.getByLabel("评论内容").fill(body);
  // The form rejects submissions made faster than a person could type.
  await page.waitForTimeout(3_200);
  await comments.getByRole("button", { name: "提交", exact: true }).click();
  await expect(comments.getByRole("status")).toHaveText("谢谢！评论经 Arthur 审核后显示。");
  await page.reload();
  await expect(page.getByText(body)).toHaveCount(0);
});

test("RSS discovery, Proofs, and the dynamic social card are reachable", async ({ page, request }) => {
  await page.goto("/zh");
  const feedLinks = await page.locator('link[rel="alternate"][type="application/rss+xml"]').evaluateAll((links) =>
    links.map((link) => link.getAttribute("href")),
  );
  expect(feedLinks.length).toBeGreaterThan(0);
  expect(new Set(feedLinks)).toEqual(new Set([`${expectedSiteURL}/zh/feed.xml`]));

  await page.goto("/zh/proofs");
  await expect(page.getByRole("heading", { level: 1, name: "发表存证" })).toBeVisible();

  const feed = await request.get("/feed.xml");
  expect(feed.ok()).toBe(true);
  expect(feed.headers()["content-type"]).toContain("application/rss+xml");

  const socialCard = await request.get("/og?title=Playwright%20social%20card&kicker=Verification");
  expect(socialCard.ok()).toBe(true);
  expect(socialCard.headers()["content-type"]).toContain("image/png");
  expect((await socialCard.body()).byteLength).toBeGreaterThan(1_000);
});

test("production runtime exposes health, immutable version metadata, and production URLs", async ({ page, request }) => {
  const health = await request.get("/healthz");
  expect(health.ok()).toBe(true);
  expect(await health.json()).toMatchObject({ ok: true, checks: { database: "ok", storage: "ok", release: "ok" } });
  expect(health.headers()["x-content-type-options"]).toBe("nosniff");
  expect(health.headers()["content-security-policy"]).toContain("frame-ancestors 'none'");

  const version = await request.get("/version");
  expect(version.ok()).toBe(true);
  expect(await version.json()).toEqual({
    commit: process.env.E2E_EXPECTED_COMMIT ?? "development",
    digest: process.env.E2E_EXPECTED_DIGEST ?? "development",
    schemaVersion: fs.readdirSync("src/lib/db/migrations").filter((name) => /^\d{3}_.+\.sql$/.test(name)).length,
  });

  await page.goto("/zh");
  const socialURLs = await page.locator('meta[property="og:url"]').evaluateAll((tags) =>
    tags.map((tag) => tag.getAttribute("content")),
  );
  expect(socialURLs.length).toBeGreaterThan(0);
  expect(new Set(socialURLs)).toEqual(new Set([`${expectedSiteURL}/zh`]));
});

test("search returns matching published article", async ({ page }) => {
  await page.goto("/zh/search?q=城市");
  await expect(page.getByRole("link", { name: /城市/ })).toBeVisible();
});

test("search relaxes word order, marks partial matches, and suggests spellings", async ({ page }) => {
  await page.goto(`/zh/search?q=${encodeURIComponent("旁观者城市")}`);
  await expect(page.getByRole("link", { name: "一座城市如何把人训练成旁观者" })).toBeVisible();
  await expect(page.getByTestId("search-partial")).toHaveCount(0);

  await page.goto(`/zh/search?q=${encodeURIComponent("旁观者 火星殖民")}`);
  await expect(page.getByTestId("search-partial")).toBeVisible();
  await expect(page.getByRole("link", { name: "一座城市如何把人训练成旁观者" })).toBeVisible();

  await page.goto("/zh/search?q=subwya");
  await expect(page.getByText("没有找到匹配的文章。")).toBeVisible();
  await page.getByTestId("search-suggestion").getByRole("link", { name: "subway" }).click();
  await expect(page).toHaveURL(/q=subway/);
  await expect(page.getByRole("link", { name: "一座城市如何把人训练成旁观者" })).toBeVisible();
});
