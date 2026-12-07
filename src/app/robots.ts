import type { MetadataRoute } from "next";
import { connection } from "next/server";
import { absoluteUrl } from "@/lib/seo";

export default async function robots(): Promise<MetadataRoute.Robots> {
  await connection();
  return {
    rules: {
      userAgent: "*",
      // No /studio/ entry: the main host 404s it and the admin lives on a separate mTLS host,
      // so listing the path here would only advertise it.
      allow: "/",
    },
    sitemap: absoluteUrl("/sitemap.xml"),
  };
}
