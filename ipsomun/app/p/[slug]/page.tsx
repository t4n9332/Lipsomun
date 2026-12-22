import { notFound, permanentRedirect } from "next/navigation";
import type { Metadata } from "next";
import Image from "next/image";
import {
  getBySlug,
  getRelated,
  getPriceHistory,
  getPriceStats,
} from "@/lib/db";
import {
  won,
  discountRate,
  platformName,
  platformColor,
  imgUrl,
  pickPrimary,
  jsonLdString,
} from "@/lib/util";
import ProductCard from "@/components/ProductCard";
import FavButton from "@/components/FavButton";
import ShareButton from "@/components/ShareButton";
import PushSubscribeButton from "@/components/PushSubscribeButton";
import Stars from "@/components/Stars";
import PriceHistoryChart from "@/components/PriceHistoryChart";
import ViewTracker from "@/components/ViewTracker";
import { FarmCrossSell } from "@/components/FarmCrossSell";

// 방문마다 서버 렌더 + DB 조회를 하면 TTFB가 1초를 넘는다. 6시간 캐시로 CDN이 바로 응답하게
// 하고, 가격·리뷰·공개 여부가 바뀌면 lib/revalidate.ts 가 그 페이지를 즉시 비운다.
// (10분이던 때는 봇이 상품 892개를 훑을 때마다 DB 를 깨웠다 — Neon 무료 한도 절약, 2026-12-22)
export const revalidate = 21600;

// 동적 세그먼트는 generateStaticParams가 없으면 revalidate를 무시하고 매 요청
// 서버 렌더로 떨어진다. 빈 배열을 주면 빌드 때는 아무것도 만들지 않고(빌드 시간
// 유지), 첫 요청 때 생성한 뒤 캐시에 올린다(온디맨드 ISR).
export function generateStaticParams() {
  return [];
}

const SITE = process.env.SITE_URL || "https://lipsomun.co.kr";

/**
 * 상품 페이지는 구글에서만 색인을 뺀다(운영자 결정 2026-12-22).
 * 구글이 2026-09-24 스팸 업데이트 이후 사이트 전체 노출을 0으로 눌러, 대량 생성으로 보이는
 * 상품 페이지를 구글 색인에서 걷어낸다. 네이버·빙 등은 그대로 색인한다.
 * 구글이 이 태그를 읽어야 빠지므로 robots.txt 로 막거나 사이트맵에서 빼지 말 것.
 * 되돌리려면 아래 googleBot 의 index 를 true 로 바꾼다.
 */
const GOOGLE_NOINDEX: Metadata["robots"] = {
  index: true,
  follow: true,
  googleBot: { index: false, follow: true },
};

/** 비공개 상품의 이동 대상: 같은 카테고리('기타'는 빈 페이지라 홈) */
function hiddenTarget(category: string): string {
  return category && category !== "기타" ? `/category/${encodeURIComponent(category)}` : "/";
}

export async function generateMetadata({
  params,
}: {
  params: Promise<{ slug: string }>;
}): Promise<Metadata> {
  const { slug } = await params;
  const product = await getBySlug(decodeURIComponent(slug)).catch(() => undefined);
  // 없음·비공개 판정은 메타데이터 단계에서 해야 실제 404/308이 나간다(본문에서 하면
  // loading 스트리밍 탓에 200 소프트 404). DB 오류(undefined)는 일시 장애라 건드리지 않는다.
  if (product === null) notFound();
  if (product && !product.isPublished) permanentRedirect(hiddenTarget(product.category));
  if (!product || !product.isPublished) return { title: "제품을 찾을 수 없어요" };

  // 쿠팡·토스 가격이 모두 있으면 검색결과 제목/설명에 가격비교를 노출 (CTR 향상)
  const cLink = product.links.find((l) => l.platform === "coupang");
  const tLink = product.links.find((l) => l.platform === "toss");
  const cPrice = cLink ? (cLink.price ?? product.price) : null;
  const tPrice = tLink?.price ?? null;
  const isCompare = cPrice != null && tPrice != null;

  const title = isCompare ? `${product.title} 가격비교 (쿠팡 vs 토스)` : product.title;
  const desc = isCompare
    ? `쿠팡 ${won(cPrice)} vs 토스쇼핑 ${won(tPrice)} — 오늘 더 싼 곳에서 구매하세요. ` +
      (product.review || product.description || "").slice(0, 90)
    : (product.review || product.description || "").slice(0, 150) ||
      `${product.title} 쿠팡·토스쇼핑 가격과 가격 변동을 입소문에서 비교하세요.`;
  // 슬러그가 한글이라 인코딩하지 않으면 canonical이 구글이 크롤하는 주소
  // (퍼센트 인코딩된 형태)와 달라진다.
  const url = `${SITE}/p/${encodeURIComponent(product.slug)}`;

  // 리뷰 본문이 없는 상품은 색인에서 뺀다. 제목·사진·가격·버튼뿐인 페이지는
  // thin affiliate content로 평가돼 사이트 전체를 끌어내린다. 링크는 따라가게 둬서
  // 내부 순회는 막지 않는다. 리뷰를 채우면 자동으로 다시 색인 대상이 된다(구글 제외 — GOOGLE_NOINDEX).
  const thin = !product.review?.trim() && !product.pros?.trim() && !product.cons?.trim();

  return {
    title,
    description: desc,
    alternates: { canonical: url },
    robots: thin ? { index: false, follow: true } : GOOGLE_NOINDEX,
    openGraph: {
      title,
      description: desc,
      url,
      type: "website",
      siteName: "입소문",
      images: product.imageUrl ? [{ url: product.imageUrl }] : ["/og-default.png"],
    },
    twitter: {
      card: "summary_large_image",
      title,
      description: desc,
      images: product.imageUrl ? [product.imageUrl] : ["/og-default.png"],
    },
  };
}

export default async function ProductPage({
  params,
}: {
  params: Promise<{ slug: string }>;
}) {
  const { slug } = await params;
  const product = await getBySlug(decodeURIComponent(slug));
  if (!product) notFound();
  // 비공개로 내린 상품(가지치기 등)은 404 대신 같은 카테고리로 영구 이동시킨다.
  // 외부(블로그·스레드)에서 들어온 방문자를 살리고, GSC 404 누적도 막는다.
  if (!product.isPublished) {
    permanentRedirect(hiddenTarget(product.category));
  }

  const [related, history, priceStats] = await Promise.all([
    getRelated(product.category, product.id, 4),
    getPriceHistory(product.id).catch(() => []),
    getPriceStats(product.id).catch(() => null),
  ]);

  // 구매 버튼 순서·대표가는 한 규칙(pickPrimary)으로: 싼 쪽 먼저, 동가면 수수료 높은 쪽.
  // 전에는 큰 글씨 가격이 쿠팡(products.price)만 봐서, 토스가 더 싼 상품에서
  // 검색결과 제목("쿠팡 X vs 토스 Y")과 화면의 대표가가 어긋났다.
  const { ordered, primary, lowest, priceOf } = pickPrimary(product.links, product.price);
  const primaryPrice = primary ? priceOf(primary) : null;
  const displayPrice = primaryPrice ?? product.price;
  const pricedCount = product.links.map(priceOf).filter((p) => p != null).length;
  const showPlatform = primary && primaryPrice != null && pricedCount >= 2;

  const dc = discountRate(displayPrice, product.originalPrice);
  const isAllTimeLow =
    displayPrice != null &&
    priceStats != null &&
    priceStats.days >= 2 &&
    displayPrice <= priceStats.minPrice;

  // 가격 신호 한 줄 — 매일 쌓이는 스냅샷을 구매 결정 순간에 보여준다
  let signal: { text: string; good: boolean } | null = null;
  if (displayPrice != null && priceStats && priceStats.days >= 3 && priceStats.avgPrice > 0) {
    const pct = Math.round(((priceStats.avgPrice - displayPrice) / priceStats.avgPrice) * 100);
    const nearLow = !isAllTimeLow && displayPrice - priceStats.minPrice <= priceStats.minPrice * 0.03;
    const avgTxt =
      pct >= 3
        ? `최근 ${priceStats.days}일 평균 ${won(priceStats.avgPrice)}보다 ${pct}% 저렴`
        : pct <= -3
          ? `최근 ${priceStats.days}일 평균 ${won(priceStats.avgPrice)}보다 ${-pct}% 비쌈`
          : `최근 ${priceStats.days}일 평균 ${won(priceStats.avgPrice)} 수준`;
    const lowTxt = isAllTimeLow
      ? "지금이 역대 최저가"
      : nearLow
        ? `역대 최저 ${won(priceStats.minPrice)}에 근접`
        : `역대 최저 ${won(priceStats.minPrice)}`;
    signal = { text: `${avgTxt} · ${lowTxt}`, good: pct >= 3 || isAllTimeLow || nearLow };
  }

  // 구조화 데이터 (구글 리치 결과용) — 가격비교 상품은 AggregateOffer + 평점 표시
  const ldCoupang = product.links.find((l) => l.platform === "coupang");
  const ldToss = product.links.find((l) => l.platform === "toss");
  const ldPrices = [
    ldCoupang ? (ldCoupang.price ?? product.price) : null,
    ldToss?.price ?? null,
  ].filter((p): p is number => p != null);
  const jsonLd: Record<string, unknown>[] = [
    {
      "@context": "https://schema.org",
      "@type": "Product",
      name: product.title,
      image: product.imageUrl || undefined,
      description:
        product.review || product.description || product.title,
      category: product.category,
      // aggregateRating 은 넣지 않는다. 쿠팡 등 다른 사이트에서 가져온 평점을 구조화
      // 데이터로 표시하면 구글 리뷰 스니펫 정책 위반(구조화 데이터 수동조치 대상)이다.
      ...(ldPrices.length >= 2
        ? {
            offers: {
              "@type": "AggregateOffer",
              lowPrice: Math.min(...ldPrices),
              highPrice: Math.max(...ldPrices),
              offerCount: ldPrices.length,
              priceCurrency: "KRW",
              availability: "https://schema.org/InStock",
              url: `${SITE}/p/${encodeURIComponent(product.slug)}`,
            },
          }
        : displayPrice != null
          ? {
              offers: {
                "@type": "Offer",
                price: displayPrice,
                priceCurrency: "KRW",
                availability: "https://schema.org/InStock",
                url: `${SITE}/p/${encodeURIComponent(product.slug)}`,
              },
            }
          : {}),
    },
    {
      "@context": "https://schema.org",
      "@type": "BreadcrumbList",
      itemListElement: [
        { "@type": "ListItem", position: 1, name: "홈", item: SITE },
        {
          "@type": "ListItem",
          position: 2,
          name: product.category,
          item: `${SITE}/category/${encodeURIComponent(product.category)}`,
        },
        { "@type": "ListItem", position: 3, name: product.title },
      ],
    },
  ];

  const cP = ldCoupang ? (ldCoupang.price ?? product.price) : null;
  const tP = ldToss?.price ?? null;
  const shareText =
    cP != null && tP != null
      ? `${product.title} — 쿠팡 ${won(cP)} vs 토스 ${won(tP)}, 지금 더 싼 곳은 여기`
      : `${product.title} — 입소문 가격비교`;
  const shareUrl = `${SITE}/p/${encodeURIComponent(product.slug)}?utm_source=share&utm_medium=social`;

  const buttonLabel = (platform: string) =>
    platform === "etc" ? "판매처에서 보기" : `${platformName(platform)}에서 구매`;

  return (
    <>
      <ViewTracker id={product.id} />
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: jsonLdString(jsonLd) }}
      />
      <div className="detail">
        <div className="photo">
          {product.imageUrl ? (
            <Image
              src={imgUrl(product.imageUrl, 800)}
              alt={product.title}
              fill
              sizes="(max-width: 760px) 100vw, 520px"
              style={{ objectFit: "contain" }}
              priority
            />
          ) : (
            <span style={{ fontSize: 60, opacity: 0.2 }}>🛍️</span>
          )}
        </div>
        <div>
          <div className="cat">{product.category}</div>
          <h1>{product.title}</h1>
          {product.rating != null && product.rating > 0 && (
            <div style={{ margin: "2px 0 6px" }}>
              <Stars rating={product.rating} count={product.ratingCount} size={16} />
            </div>
          )}
          {product.description && (
            <p style={{ color: "var(--ink-soft)", fontSize: 15 }}>
              {product.description}
            </p>
          )}
          <div className="price-block">
            {dc && <span className="discount">{dc}%</span>}
            {displayPrice != null && (
              <span className="price">{won(displayPrice)}</span>
            )}
            {showPlatform && (
              <span className="price-sub" style={{ color: platformColor(primary!.platform) }}>
                {platformName(primary!.platform)} 최저
              </span>
            )}
            {dc && <span className="original">{won(product.originalPrice)}</span>}
            {isAllTimeLow && <span className="low-badge">역대 최저가</span>}
            {signal && (
              <div className={`price-signal${signal.good ? " good" : ""}`}>{signal.text}</div>
            )}
          </div>
          <div className="buy-buttons">
            {ordered.map((l) => {
              const p = priceOf(l);
              return (
                <a
                  key={l.id}
                  href={`/go/${l.id}`}
                  className="buy-btn"
                  style={{ background: platformColor(l.platform) }}
                  rel="nofollow sponsored noopener"
                  target="_blank"
                >
                  {buttonLabel(l.platform)}
                  {p != null && <span className="link-price">{won(p)}</span>}
                  {lowest != null && p === lowest && (
                    <span className="lowest-chip">최저가</span>
                  )}
                  <small>→</small>
                </a>
              );
            })}
            {product.links.length === 0 && (
              <div className="empty" style={{ padding: "20px 0" }}>
                구매 링크 준비 중입니다.
              </div>
            )}
            <div style={{ display: "flex", gap: 10 }}>
              <FavButton slug={product.slug} big />
              <ShareButton title={product.title} text={shareText} url={shareUrl} />
            </div>
            {/* 찜만 하고 떠나는 사람이 다시 돌아올 통로 — 로그인 없이 구독된다 */}
            <PushSubscribeButton
              label="🔔 이 가격 내려가면 알림"
              hint="로그인 없이 · 브라우저 알림"
              className="push-cta inline"
            />
            {(product.review || product.pros || product.cons) && (
              <a href="#review" className="review-jump">
                ✍️ 입소문 리뷰 바로 보기 ↓
              </a>
            )}
          </div>
          <div className="disclosure">
            ※ 쿠폰 보유에 따라 가격 변동이 있습니다.
            <br />
            이 포스팅은 쿠팡 파트너스 활동의 일환으로, 이에 따른 일정액의
            수수료를 제공받습니다. 또한 이 콘텐츠는 토스쇼핑 쉐어링크 활동의
            일환으로, 링크를 통한 구매가 발생하면 일정 수수료를 지급받습니다.
            다른 플랫폼 링크 역시 제휴 링크일 수 있으며, 구매자에게 추가
            비용은 발생하지 않습니다.
          </div>
        </div>
      </div>

      <PriceHistoryChart history={history} isAllTimeLow={isAllTimeLow} />

      {(product.review || product.pros || product.cons) && (
        <div className="review-box" id="review">
          <h2>✍️ 입소문 리뷰</h2>
          {product.review && <div className="content">{product.review}</div>}
          {(product.pros || product.cons) && (
            <div className="pros-cons">
              {product.pros && (
                <div className="col pros">
                  <b>👍 이런 점이 좋아요</b>
                  {product.pros}
                </div>
              )}
              {product.cons && (
                <div className="col cons">
                  <b>👎 이런 점은 아쉬워요</b>
                  {product.cons}
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {/* 같은 품목의 산지직송(운영자 직판, 마진이 제휴 수수료보다 크다) — 맞는 상품이 없으면 그리지 않는다 */}
      <FarmCrossSell product={{ title: product.title, category: product.category }} />

      {related.length > 0 && (
        <section className="section">
          <div className="section-head">
            <h2>함께 많이 본 제품</h2>
          </div>
          <div className="grid">
            {related.map((p) => (
              <ProductCard key={p.id} p={p} />
            ))}
          </div>
        </section>
      )}

      {/* 모바일 고정 구매 바 — 사진(정사각형)+제목 아래로 밀린 구매 버튼을 첫 화면에 둔다.
          유일하게 돈이 되는 클릭이 가장 늦게 나타나던 문제(2026-09-05 감사). */}
      {primary && (
        <>
          <div className="buy-sticky-spacer" aria-hidden />
          <div className="buy-sticky">
            <div className="bs-info">
              <span className="bs-price">
                {primaryPrice != null ? won(primaryPrice) : "가격 확인"}
                {lowest != null && primaryPrice === lowest && (
                  <span className="lowest-chip">최저가</span>
                )}
              </span>
              <span className="bs-sub">
                {showPlatform ? `${platformName(primary.platform)}이 가장 저렴` : product.title.slice(0, 28)}
              </span>
            </div>
            <a
              href={`/go/${primary.id}`}
              className="bs-btn"
              style={{ background: platformColor(primary.platform) }}
              rel="nofollow sponsored noopener"
              target="_blank"
            >
              {buttonLabel(primary.platform)} →
            </a>
          </div>
        </>
      )}
    </>
  );
}
