import { publicList, ListUnavailable } from "@/lib/public-list";
import { getPriceCompareProducts } from "@/lib/db";
import CompareCard, { comparePrices } from "@/components/CompareCard";
import PushSubscribeButton from "@/components/PushSubscribeButton";

export const revalidate = 300; // 가격비교 — 가격 자주 변동
export const metadata = {
  title: "쿠팡 vs 토스 가격비교",
  description:
    "같은 상품의 쿠팡·토스쇼핑 가격을 나란히 비교하고 더 싼 곳에서 구매하세요.",
  alternates: { canonical: "/compare" },
};

export default async function ComparePage() {
  const products = await publicList(() => getPriceCompareProducts(200));
  if (!products) return <ListUnavailable title="쿠팡 vs 토스 가격비교" />;
  const items = products.sort(
    (a, b) => comparePrices(b).savings - comparePrices(a).savings
  );

  return (
    <section className="section">
      <div className="section-head">
        <h1>🆚 쿠팡 vs 토스 가격비교</h1>
        <span className="sub">
          같은 상품 {items.length}개 — 절약액이 큰 순서로 보여드려요
        </span>
      </div>
      <PushSubscribeButton
        label="🔔 가격 떨어지면 알림 받기"
        hint="로그인 없이 · 찜한 상품이 내려가면 바로 알려드려요"
      />
      {items.length === 0 ? (
        <div className="empty">비교 가능한 상품을 모으는 중입니다.</div>
      ) : (
        <>
          <div className="vs-grid">
            {items.map((p) => (
              <CompareCard key={p.id} p={p} />
            ))}
          </div>
          <p className="vs-note">
            ※ 쿠폰 보유에 따라 가격 변동이 있습니다. 이 콘텐츠는 토스쇼핑
            쉐어링크 활동의 일환으로, 링크를 통한 구매가 발생하면 일정 수수료를
            지급받습니다.
          </p>
        </>
      )}
    </section>
  );
}
