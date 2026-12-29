import Link from "next/link";

// 빌드 시 목록 조회 장애가 파일 기반 산지직송 배포까지 막지 않도록 한다.
// 운영 중 재생성 실패는 Next.js에 전달해 직전 정상 캐시를 유지한다.
export async function publicList<T>(read: () => Promise<T[]>): Promise<T[] | null> {
  try {
    return await read();
  } catch (error) {
    const code = (error as { code?: string } | null)?.code;
    if (process.env.NEXT_PHASE !== "phase-production-build" ||
        !code || !["53000", "53300", "ECONNREFUSED", "ETIMEDOUT", "ENOTFOUND"].includes(code)) {
      throw error;
    }
    console.warn("Public list unavailable during build", code);
    return null;
  }
}

export function ListUnavailable({ title }: { title: string }) {
  return (
    <section className="section">
      <div className="section-head"><h1>{title}</h1></div>
      <div className="empty">
        <p>지금은 목록을 불러올 수 없습니다. 잠시 후 다시 확인해 주세요.</p>
        <Link href="/farm">산지직송 상품 보기</Link>
      </div>
    </section>
  );
}
