import { getLocale } from "@/lib/i18n/server";
import { dictionary } from "@/lib/i18n/dictionary";
import { type Locale } from "@/lib/i18n/locale";
import { Suspense } from "react";
import { SearchBox } from "@/components/SearchBox";
import { SearchPagination } from "@/components/SearchPagination";
import { SearchResultCard } from "@/components/SearchResultCard";
import { parsePageParam } from "@/lib/pagination";
import { searchArticleResults } from "@/lib/services/search";
import Link from "next/link";
import { localizedPath } from "@/lib/i18n/locale";
import { PublicShell } from "@/app/_publicShell";
import { publicPageMetadata } from "@/lib/metadata";

export async function generateMetadata() {
  const locale = await getLocale();
  return publicPageMetadata({
    locale,
    title: dictionary(locale).search,
    description: dictionary(locale).searchDescription,
    path: "/search",
  });
}

export async function SearchResults({ searchParams, locale = "zh" }: { searchParams: Promise<{ q?: string; page?: string }>; locale?: Locale }) {
  const { q = "", page } = await searchParams;
  const resultPage = searchArticleResults(q, { locale, page: parsePageParam(page) });
  const text = dictionary(locale);

  return (
    <>
      <div className="my-8">
        <SearchBox locale={locale} defaultValue={q} />
      </div>
      {resultPage.suggestion ? (
        <p className="sans pt-6 text-sm" data-testid="search-suggestion">
          {text.searchDidYouMean}{" "}
          <Link className="font-bold text-[var(--accent)] underline" href={{ pathname: localizedPath("/search", locale), query: { q: resultPage.suggestion } }}>
            {resultPage.suggestion}
          </Link>
          {locale === "zh" ? "？" : "?"}
        </p>
      ) : null}
      {q && resultPage.results.length === 0 ? (
        <div className="sans py-10 text-sm text-[var(--muted)]">
          <p>{text.noMatches}</p>
          <p className="mt-2">{text.searchHint}</p>
        </div>
      ) : null}
      {resultPage.match === "partial" ? (
        <p className="sans pt-6 text-sm text-[var(--muted)]" data-testid="search-partial">{text.searchPartialMatch}</p>
      ) : null}
      {resultPage.results.map((result) => (
        <SearchResultCard locale={locale} key={result.article.id} result={result} />
      ))}
      <SearchPagination locale={locale} resultPage={resultPage} />
    </>
  );
}

export default async function SearchPage({ searchParams }: { searchParams: Promise<{ q?: string; page?: string }> }) {
  const locale = await getLocale();
  return (
    <PublicShell locale={locale}>
      <main className="container pb-10">
        <header className="border-b border-[var(--rule)] py-8">
          <p className="sans text-xs font-bold uppercase text-[var(--muted)]">{dictionary(locale).find}</p>
          <div className="mt-3 flex items-center gap-4">
            <span className="h-1 w-12 bg-[var(--accent)]" aria-hidden="true" />
            <h1 className="text-3xl font-bold leading-tight md:text-4xl">{dictionary(locale).search}</h1>
          </div>
        </header>
        <Suspense fallback={<p className="sans py-10 text-sm text-[var(--muted)]">{dictionary(locale).loadingSearch}</p>}>
          <SearchResults locale={locale} searchParams={searchParams} />
        </Suspense>
      </main>
    </PublicShell>
  );
}
