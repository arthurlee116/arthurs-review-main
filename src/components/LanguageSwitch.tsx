"use client";
import { Suspense } from "react";
import { usePathname, useSearchParams } from "next/navigation";
import { setLocale } from "@/lib/i18n/actions";
import { dictionary } from "@/lib/i18n/dictionary";
import { type Locale } from "@/lib/i18n/locale";

// Weight/underline live on an inner span: globals.css has an unlayered `button { font: inherit }`
// that beats Tailwind's layered utilities on the button itself.
const activeClasses = "font-bold underline decoration-[var(--accent)] decoration-2 underline-offset-8";
const idleClasses = "text-[var(--muted)] hover:underline hover:decoration-[var(--accent)] hover:decoration-2 hover:underline-offset-8";
const label = { zh: "中文", en: "English" } as const;

function Option({ value, locale, interactive }: { value: Locale; locale: Locale; interactive: boolean }) {
  const text = <span className={locale === value ? activeClasses : idleClasses}>{label[value]}</span>;
  return interactive
    ? <button name="locale" value={value} type="submit" aria-pressed={locale === value} className="uppercase tracking-[0.14em]">{text}</button>
    : <span className="uppercase tracking-[0.14em]">{text}</span>;
}

function Row({ locale, interactive }: { locale: Locale; interactive: boolean }) {
  return <>
    <Option value="zh" locale={locale} interactive={interactive} />
    <span aria-hidden="true" className="text-[var(--muted)]">/</span>
    <Option value="en" locale={locale} interactive={interactive} />
  </>;
}

// Same look as the live switch, no buttons: shown in the prerendered shell until the real URL is known.
export function LanguageSwitchPlaceholder({ locale }: { locale: Locale }) {
  return <div className="flex items-center gap-2"><Row locale={locale} interactive={false} /></div>;
}

function LiveLanguageSwitch({ locale }: { locale: Locale }) {
  const pathname = usePathname();
  const params = useSearchParams();
  // No-JS fallback; with JS the submit handler also appends the hash.
  const returnTo = `${pathname ?? `/${locale}`}${params?.toString() ? `?${params.toString()}` : ""}`;
  return <form action={setLocale} aria-label={dictionary(locale).language} className="flex items-center gap-2" onSubmit={(event) => {
    const input = event.currentTarget.elements.namedItem("returnTo") as HTMLInputElement;
    input.value = `${window.location.pathname}${window.location.search}${window.location.hash}`;
  }}>
    <input type="hidden" name="returnTo" value={returnTo} readOnly />
    <Row locale={locale} interactive />
  </form>;
}

export function LanguageSwitch({ locale }: { locale: Locale }) {
  return <Suspense fallback={<LanguageSwitchPlaceholder locale={locale} />}><LiveLanguageSwitch locale={locale} /></Suspense>;
}
