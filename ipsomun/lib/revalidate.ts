import { revalidatePath } from "next/cache";

/**
 * 상품 페이지(/p/…) 캐시 비우기.
 *
 * 상품 페이지는 6시간 캐시라서(app/p/[slug]/page.tsx), 가격·링크·리뷰·공개 여부를 바꾸는 코드는
 * 반드시 이 함수로 비워야 한다. 빠뜨리면 옛 가격이 최대 6시간 남는다.
 *
 * Next 는 페이지 캐시에 '인코딩된' 주소로 표식을 단다. 한글 슬러그를 그대로 넘기면
 * 표식이 맞지 않아 아무것도 비워지지 않으므로 인코딩한 주소를 넘긴다.
 */
export function revalidateProduct(slug: string): void {
  revalidatePath(`/p/${encodeURIComponent(slug)}`);
}

/** 모든 상품 페이지 비우기 — 전 상품 가격 스냅샷·딜 교체처럼 한꺼번에 바뀔 때(하루 1~2회) */
export function revalidateAllProducts(): void {
  revalidatePath("/p/[slug]", "page");
}
