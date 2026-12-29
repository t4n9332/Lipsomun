import { publicList, ListUnavailable } from "@/lib/public-list";
import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { getByCategory, withLinks } from "@/lib/db";
import { CATEGORIES, jsonLdString } from "@/lib/util";
import ProductCard from "@/components/ProductCard";
import ListInsight from "@/components/ListInsight";
import { FarmSeasonalStrip } from "@/components/FarmCrossSell";

export const revalidate = 600; // 카테고리 목록

// 동적 세그먼트는 generateStaticParams가 없으면 revalidate가 무시된다.
// 카테고리는 10개뿐이라 빌드 때 전부 미리 만들어 둔다('기타'는 게시 상품 0개라 제외).
export function generateStaticParams() {
  return CATEGORIES.filter((c) => c !== "기타").map((name) => ({ name }));
}

const SITE = process.env.SITE_URL || "https://lipsomun.co.kr";
const TOP = 33;

export async function generateMetadata({
  params,
}: {
  params: Promise<{ name: string }>;
}): Promise<Metadata> {
  const { name } = await params;
  const category = decodeURIComponent(name);
  const url = `${SITE}/category/${encodeURIComponent(category)}`;
  return {
    title: `${category} 인기 TOP ${TOP}`,
    description: `${category} 카테고리에서 입소문이 엄선한 인기 제품 TOP ${TOP}. 실구매 데이터 기반 랭킹과 최저가 링크를 확인하세요.`,
    alternates: { canonical: url },
    openGraph: {
      title: `${category} 인기 TOP ${TOP} | 입소문`,
      url,
      type: "website",
      siteName: "입소문",
      locale: "ko_KR",
      images: ["/og-default.png"],
    },
  };
}

export default async function CategoryPage({
  params,
}: {
  params: Promise<{ name: string }>;
}) {
  const { name } = await params;
  const category = decodeURIComponent(name);
  // 목록에 없는 카테고리는 빈 페이지(200) 대신 404 — 소프트 404·무한 URL 방지
  if (!(CATEGORIES as readonly string[]).includes(category)) notFound();
  const items = await publicList(async () => withLinks(await getByCategory(category, TOP)));
  if (!items) return <ListUnavailable title={category} />;

  const jsonLd = {
    "@context": "https://schema.org",
    "@type": "ItemList",
    name: `${category} 인기 TOP ${TOP}`,
    itemListElement: items.map((p, i) => ({
      "@type": "ListItem",
      position: i + 1,
      name: p.title,
      url: `${SITE}/p/${encodeURIComponent(p.slug)}`,
    })),
  };

  return (
    <section className="section">
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: jsonLdString(jsonLd) }}
      />
      <div className="section-head">
        <h1>
          {category} TOP {items.length >= TOP ? TOP : items.length}
        </h1>
        <span className="sub">입소문이 엄선한 인기 제품 랭킹</span>
      </div>
      <ListInsight items={items} label={`${category} 인기 상품`} />
      {category === "식품" && <FarmSeasonalStrip />}
      {items.length === 0 ? (
        <div className="empty">이 카테고리에는 아직 제품이 없습니다.</div>
      ) : (
        <div className="grid">
          {items.map((p, i) => (
            <ProductCard key={p.id} p={p} rank={i + 1} />
          ))}
        </div>
      )}
    </section>
  );
}
