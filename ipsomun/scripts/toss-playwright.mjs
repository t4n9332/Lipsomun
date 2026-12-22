/**
 * 토스쇼핑 가격비교 매칭 도구 (쉐어링크 어드민 자동화)
 * ================================================
 * 핵심: 사이트에 이미 등록된 쿠팡 상품과 "동일한 상품"을 쉐어링크 어드민
 * (sharelink.toss.im) 상품 카탈로그에서 찾아, '링크 발급' 버튼을 자동 클릭해
 * 쉐어링크 + 토스 가격을 쿠팡 링크 바로 아래에 붙입니다.
 * → 상세 페이지에서 쿠팡/토스 가격비교 버튼이 나란히 표시됩니다.
 *
 * ※ 토스쇼핑(toss.shopping) 웹에는 로그인이 없으므로, 모든 작업은
 *    sharelink.toss.im (크리에이터 어드민) 안에서 처리합니다.
 *    링크 발급 버튼을 누르면 쉐어링크가 클립보드에 복사되는 동작을 이용합니다.
 *
 * 준비:
 *   node scripts/toss-login.mjs   ← 최초 1회 sharelink.toss.im 로그인 (프로필 저장)
 *
 * 실행:
 *   node scripts/toss-playwright.mjs              # 모드 선택 후 진행
 *   node scripts/toss-playwright.mjs --crawl-test # 카탈로그 수집만 테스트 (등록 안 함)
 *   node scripts/toss-playwright.mjs --match-only # 매칭·가격갱신만 (블로그·알림 없음)
 *
 * 모드:
 *   1) 쿠팡 상품 매칭 (기본) — 사이트에서 '쿠팡 링크는 있고 토스 링크는 없는' 상품을
 *      가져와 어드민 카탈로그(프로모션·베스트·하루특가)와 제목 유사도로 대조 →
 *      일치 상품만 링크 발급 → 사이트에 토스 링크+가격 자동 추가
 *   2) 카탈로그 신규 등록 — 어드민 카탈로그에서 상품을 골라 신규 등록
 */

import { createInterface } from "node:readline/promises";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync, unlinkSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { siteCategoryFor } from "./lib-category.mjs";
import { writeReloginShortcut, removeReloginShortcut, showToast } from "./lib-local-alert.mjs";
import { tryAutoLogin, hasCred, recoverHalfSession, markHalfRecovery } from "./lib-toss-cred.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROFILE_DIR = path.join(__dirname, ".toss-profile");
const CONFIG_PATH = path.join(__dirname, ".toss-config.json");
// 세션 만료 텔레그램 알림 마커. 내용은 {first,last,count} JSON (구버전은 ISO 문자열 한 줄).
// 로그인 성공 시 지워진다. 끊겨 있는 동안 24시간에 한 번 다시 알린다 — 최초 1회만 알리면
// 그 한 통을 놓친 사람은 영영 모른다.
const LOGIN_ALERT_MARKER = path.join(__dirname, ".toss-login-alert-sent");
// 2026-11 개편 후 발급 링크가 toss.shopping/_m/… 으로 나온다(클립보드엔 고지문·상품명 줄이 앞에 붙음).
// 예전 toss.im/_m/… 도 그대로 받는다.
const SHARELINK_RE = /https:\/\/(?:toss\.im|toss\.shopping)\/_m\/[A-Za-z0-9]+/;

/** 카탈로그를 수집할 어드민 페이지들 */
// 2026-11-14: '프로모션 상품'(links/recommended-products)은 토스가 메뉴에서 없애 /home 으로 돌려보낸다.
const CATALOG_PAGES = [
  { name: "베스트 랭킹", url: "https://sharelink.toss.im/links/best-ranking" },
  { name: "홈(하루특가)", url: "https://sharelink.toss.im/home" },
];

/** 한 회차에 시도할 역매칭(쿠팡 검색) 횟수 — 쿠팡 검색 API 시간당 약 10회 제한을 고려 */
const DISCOVER_PER_RUN = 6;

/**
 * 역매칭에서 토스가 쿠팡보다 비싸면 등록하지 않는다 (동가는 등록).
 * 토스 쪽만 수익이 실제로 확인됐고, 쿠팡이 더 싼 비교 페이지는 토스 클릭을 만들지 못한다.
 */
const DISCOVER_TOSS_CHEAPER_ONLY = true;

/**
 * 한 회차에 쿠팡 가격을 재확인할 가격비교 상품 수. 쿠팡 가격은 등록 시점 값으로 굳어 있어
 * '토스가 N원 저렴'이 낡은 숫자에 기대게 된다. 역매칭과 합쳐 시간당 10회 제한 안에 둔다.
 */
const COUPANG_RECHECK_PER_RUN = 3;

/** 쿠팡 가격 재확인 이력 (상품 id → 마지막 확인 시각) */
const RECHECK_PATH = path.join(__dirname, ".coupang-recheck.json");

/** 역매칭 후보 가격 상한 — 이보다 비싼 상품은 쿠팡 제목 검색 매칭률이 낮다 */
const DISCOVER_MAX_PRICE = 200_000;

/** 정렬 점수에서 가격 기여분을 포화시키는 지점 (고가 상품 쏠림 방지) */
const DISCOVER_PRICE_CAP = 50_000;

/** 역매칭 실패 이력 저장 파일 — 같은 상품을 매 회차 재검색하며 쿼터를 낭비하지 않기 위함 */
const TRIED_PATH = path.join(__dirname, ".discover-tried.json");

/** 역매칭 실패 상품 재시도 유예기간(일) — 이 기간이 지나면 다시 후보에 오른다 */
const DISCOVER_RETRY_DAYS = 14;


/**
 * 2026-11-14 토스 개편: 전체 카탈로그 '상품 조회' 화면과 목록 API(/sharelink/products)가 사라졌다
 * (API 는 200·limitStatus AVAILABLE 인데 items 0·totalCount 0). 남은 상품 출처는 '베스트 랭킹'의
 * 큐레이션 섹션뿐이라, 섹션·탭별 items API 를 읽어 카탈로그를 만들고(읽기 GET),
 * 발급은 섹션의 '전체 보기' 목록 화면에서 행을 찾아 버튼을 누른다(기존과 같은 방식).
 */
const CURATION_API = "/api-public/v3/shopping/sharelink/curation-sections";
/** 섹션 '전체 보기' 목록 화면 — ?sectionCode=… 로 섹션을 고른다(tabCode 는 화면이 무시한다) */
const SECTION_LIST_URL = "https://sharelink.toss.im/links/best-ranking/daily-deals";
/** 섹션·탭 하나에서 읽을 최대 쪽수(쪽당 20개) — 실측 섹션당 200개 안팎 */
const CURATION_MAX_PAGES = 15;

/**
 * 한 회차 전체 실행 예산(분). 작업 스케줄러의 ExecutionTimeLimit(1시간)보다
 * 넉넉히 짧게 잡아, 강제 종료당하지 않고 스스로 정리하고 끝내게 한다.
 *
 * 2026-09-02: 종료 경로를 고치기 전에는 모든 회차가 일을 끝내고도 이 타이머로
 * 정리됐다(43/43). 이제 실측 회차는 2~4분이므로 35 → 20분으로 줄였다.
 * 로그의 [요약] 소요 값이 안정되면 15분까지 더 줄여도 된다.
 */
const RUN_BUDGET_MIN = 20;

/** 회차 시작 시각 — [요약] 줄의 소요 시간 계산에 쓴다 */
const RUN_STARTED_AT = Date.now();

/** 쉐어링크 어드민의 카테고리 필터 항목 (사이트 카테고리와는 별개) */
const TOSS_FILTER_CATEGORIES = [
  "식품",
  "생활용품",
  "뷰티",
  "가전/디지털",
  "주방용품",
  "출산/유아동",
  "반려/애완용품",
  "패션의류잡화",
  "스포츠/레져",
  "가구/홈데코",
  "완구/취미",
  "문구/오피스",
  "자동차용품",
];

const CATEGORIES = [
  "가전/디지털", "생활용품", "주방용품", "식품", "뷰티", "패션",
  "홈인테리어", "스포츠/레저", "육아", "반려동물", "기타",
];

// 대화형 질문에만 쓰는 readline. 모듈 최상단에서 미리 만들면 stdin에 data 리스너가
// 붙어 이벤트 루프가 비지 않는다 — 자동 회차가 일을 다 끝내고도 종료하지 못하고
// 35분 감시 타이머로 정리되던 원인이었다(2026-09-02). 필요할 때만 만든다.
let _rl = null;
const rl = {
  question(q) {
    if (!_rl) _rl = createInterface({ input: process.stdin, output: process.stdout });
    return _rl.question(q);
  },
  close() {
    if (_rl) _rl.close();
    _rl = null;
  },
};

/* ---------- 설정 / 사이트 API ---------- */

async function loadConfig() {
  if (existsSync(CONFIG_PATH)) {
    try {
      return JSON.parse(readFileSync(CONFIG_PATH, "utf8"));
    } catch {}
  }
  console.log("\n=== 최초 설정 ===");
  let siteUrl = (await rl.question("사이트 주소 (기본: https://lipsomun.co.kr): ")).trim();
  if (!siteUrl) siteUrl = "https://lipsomun.co.kr";
  const adminPassword = (await rl.question("관리자 비밀번호 (Vercel의 ADMIN_PASSWORD): ")).trim();
  const config = { siteUrl: siteUrl.replace(/\/+$/, ""), adminPassword };
  writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2));
  console.log("설정 저장 완료 (.toss-config.json — 이 파일은 공유하지 마세요)");
  return config;
}

function adminCookie(config) {
  // 사이트(lib/auth.ts)와 동일: sha256("ipsomun:" + 비밀번호 [+ ":" + tokenSecret]) — Vercel ADMIN_TOKEN_SECRET과 짝
  const token = createHash("sha256").update("ipsomun:" + config.adminPassword + (config.tokenSecret ? ":" + config.tokenSecret : "")).digest("hex");
  return `ipsomun_admin=${token}`;
}

async function siteApi(config, method, apiPath, body) {
  const res = await fetch(config.siteUrl + apiPath, {
    method,
    headers: { "Content-Type": "application/json", Cookie: adminCookie(config) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`사이트 API ${apiPath} 오류(${res.status}): ${data.error || "?"}`);
  return data;
}

/** 알림 마커 읽기 — 구버전(ISO 한 줄 문자열)도 그대로 받아준다 */
function readLoginAlertMarker() {
  try {
    const raw = readFileSync(LOGIN_ALERT_MARKER, "utf8").trim();
    if (!raw) return null;
    if (raw.startsWith("{")) {
      const o = JSON.parse(raw);
      return o && o.first && o.last ? o : null;
    }
    return { first: raw, last: raw, count: 1 };
  } catch {
    return null;
  }
}

/** 재알림 간격 — 끊겨 있는 동안 하루 한 번만 다시 알린다 */
const LOGIN_REALERT_MS = 24 * 60 * 60 * 1000;

/**
 * 세션 만료를 텔레그램으로 알림 (config가 없으면 조용히 포기).
 * ensureLoggedIn 실패뿐 아니라 '반쯤 만료'(어드민 화면은 뜨는데 카탈로그 0개·총계 못 읽음)도
 * 같은 경로로 알린다 — 실제로 가장 흔한 만료 형태인데 9/4 15:38 이후 5회차 연속 무알림이었다.
 *
 * 회차마다(하루 8번) 보내면 소음이 돼 무시하게 되고, 최초 1회만 보내면 그 한 통을 놓쳤을 때
 * 영영 모른다 — 2026-09-09에 끊긴 세션이 7일간 조용히 실패만 쌓였다.
 * 그래서 끊겨 있는 동안 24시간에 한 번, 며칠째인지를 붙여 다시 보낸다.
 */
async function alertLoginExpired(reason = "") {
  // 바탕화면 재로그인 파일은 회차마다 다시 쓴다(사용자가 지웠어도 끊겨 있는 동안은 돌아오게) — 소리 없는 경로라 소음이 아니다.
  const shortcutOk = writeReloginShortcut(reason);

  const prev = readLoginAlertMarker();
  const now = Date.now();
  if (prev) {
    const since = now - Date.parse(prev.last);
    // Date.parse가 NaN이면 비교가 false가 되어 영영 안 보내게 되므로, 그때는 보내는 쪽으로 기운다
    if (Number.isFinite(since) && since < LOGIN_REALERT_MS) return;
  }
  const when = new Date().toLocaleString("ko-KR", { timeZone: "Asia/Seoul" });
  const firstAt = prev ? Date.parse(prev.first) : now;
  const days = Number.isFinite(firstAt) ? Math.floor((now - firstAt) / 86400000) + 1 : 1;
  const repeat = Boolean(prev) && days > 1;
  const head = repeat
    ? `토스 쉐어링크 세션이 ${days}일째 만료 상태입니다 (${when} 회차).`
    : `토스 쉐어링크 세션이 만료됐습니다 (${when} 회차).`;

  // 1) 텔레그램(운영자 개인 대화). 실패하면 이유를 로그에 남긴다 — 예전엔 삼켜서 6일간 몰랐다(2026-11-19~24).
  let telegramOk = false;
  try {
    if (!existsSync(CONFIG_PATH)) throw new Error(".toss-config.json 없음");
    const config = JSON.parse(readFileSync(CONFIG_PATH, "utf8"));
    const why = reason ? `\n원인: ${String(reason).split("\n")[0].slice(0, 120)}` : "";
    const extra = repeat
      ? "\n이 기간 동안 토스 가격 갱신·새 비교 상품 등록이 멈춥니다(사이트의 쿠팡 쪽은 정상)."
      : "";
    await siteApi(config, "POST", "/api/admin/alert", {
      text:
        `${head}${why}\n` +
        "PC 바탕화면의 '토스 다시 로그인 (더블클릭)' 을 실행해 로그인하면 곧바로 보충 회차가 1회 돕니다." +
        extra,
    });
    telegramOk = true;
  } catch (e) {
    console.error(`[알림] 텔레그램 경고 실패 → PC 알림으로 대신함: ${String(e?.message || e).slice(0, 160)}`);
  }

  // 2) PC 알림(토스트) — 텔레그램이 안 나갔을 때만. 둘 다 나가면 같은 말을 두 번 듣게 된다.
  const toastOk = telegramOk ? false : showToast(head, "바탕화면 '토스 다시 로그인 (더블클릭)'을 실행하세요.");

  // 어느 한 경로라도 전달됐으면 24시간 동안 다시 알리지 않는다. 전부 실패면 다음 회차에 재시도.
  if (telegramOk || toastOk || shortcutOk) {
    try {
      writeFileSync(
        LOGIN_ALERT_MARKER,
        JSON.stringify({
          first: prev ? prev.first : new Date(now).toISOString(),
          last: new Date(now).toISOString(),
          count: (prev?.count || 0) + 1,
          via: [telegramOk && "telegram", toastOk && "toast", shortcutOk && "desktop"].filter(Boolean),
        })
      );
    } catch {}
  }
  console.error(
    `[알림] 세션 만료 알림: 텔레그램=${telegramOk ? "보냄" : "실패"} PC알림=${toastOk ? "보냄" : "안 보냄"} 바탕화면=${shortcutOk ? "있음" : "실패"}`
  );
}

/** 정상 회차(카탈로그 건강 검사 통과)에서만 '복구'로 보고 마커·바탕화면 재로그인 파일을 지운다 */
function clearLoginAlertMarker() {
  try {
    if (existsSync(LOGIN_ALERT_MARKER)) unlinkSync(LOGIN_ALERT_MARKER);
  } catch {}
  removeReloginShortcut();
}

/** 세션 만료 계열 오류 표시 — 상위 핸들러가 텔레그램 알림 여부를 이걸로 판단한다 */
function sessionError(message) {
  const e = new Error(message);
  e.sessionExpired = true;
  return e;
}

/* ---------- 제목 유사도 (동일 상품 판별) ---------- */

function tokenize(title) {
  return (title || "")
    .toLowerCase()
    .replace(/[^\w가-힣.]+/g, " ")
    .split(/\s+/)
    .filter((t) => t.length > 0);
}

/** 자카드 유사도 + 숫자 토큰(용량·수량) 양방향 가중치 */
function similarity(a, b) {
  const ta = new Set(tokenize(a));
  const tb = new Set(tokenize(b));
  if (ta.size === 0 || tb.size === 0) return 0;
  let inter = 0;
  for (const t of ta) if (tb.has(t)) inter++;
  const union = ta.size + tb.size - inter;
  const jaccard = inter / union;
  // 숫자 토큰(1000mg, 60정, 3개 등)은 양방향으로 비교 —
  // 한쪽 제목에만 있는 수량 표기도 "다른 옵션일 가능성"으로 감점
  // (예: "비타민C 1000" vs "비타민C 1000, 60정, 3개" → 수량이 달라도 걸러냄)
  const numsA = [...ta].filter((t) => /\d/.test(t));
  const numsB = [...tb].filter((t) => /\d/.test(t));
  const numUnion = new Set([...numsA, ...numsB]).size;
  const numInter = numsA.filter((t) => tb.has(t)).length;
  const numScore = numUnion === 0 ? 1 : numInter / numUnion;
  return jaccard * 0.7 + numScore * 0.3;
}

/** 두 플랫폼 가격이 2.2배 이상 차이나면 용량/구성이 다른 상품일 가능성이 높음 */
function priceRatioSuspicious(a, b) {
  if (a == null || b == null || a <= 0 || b <= 0) return false;
  return Math.max(a, b) / Math.min(a, b) > 2.2;
}

/** 발급된 쉐어링크가 실제 가리키는 상품 제목 (og:title) */
async function fetchSharelinkTitle(url) {
  try {
    const res = await fetch(url, {
      redirect: "follow",
      headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)" },
    });
    const html = (await res.text()).slice(0, 200_000);
    const m =
      html.match(/property="og:title"[^>]*content="([^"]*)"/) ||
      html.match(/content="([^"]*)"[^>]*property="og:title"/);
    return m ? m[1].replace(/\s*\|\s*토스쇼핑\s*$/, "").trim() : null;
  } catch {
    return null;
  }
}

/**
 * 발급 직후 검증: 링크가 실제로 클릭한 카탈로그 상품을 가리키는지 확인.
 * (클릭/클립보드가 어긋나 엉뚱한 상품 링크가 잡히는 사고 방지)
 */
async function verifyIssuedLink(link, expectedTitle) {
  const actual = await fetchSharelinkTitle(link);
  if (!actual) return { ok: false, actual: null }; // 확인 불가 시 부착하지 않음 (보수적)
  const sim = similarity(expectedTitle, actual);
  return { ok: sim >= 0.7, actual, sim };
}

/* ---------- 쉐어링크 어드민 조작 ---------- */

async function ensureLoggedIn(page) {
  await page.goto("https://sharelink.toss.im/home", { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(4000);
  const ok = await page.evaluate(() => document.body.innerText.includes("실적 대시보드"));
  if (ok) return;

  // 저장된 계정이 있으면 스스로 다시 로그인한다 (lib-toss-cred.mjs — 틀리면 멈추고, 추가 인증은 운영자 몫)
  const auto = await tryAutoLogin(page, {
    onVerify: () => showToast("토스 로그인 확인 요청", "휴대폰 토스 앱에서 로그인 확인을 눌러 주세요 (3분 기다립니다)."),
  });
  console.log(`[자동 로그인] ${auto.why}`);
  if (auto.ok) {
    await page.goto("https://sharelink.toss.im/home", { waitUntil: "domcontentloaded" });
    await page.waitForTimeout(4000);
    if (await page.evaluate(() => document.body.innerText.includes("실적 대시보드"))) return;
  }
  throw sessionError(
    hasCred()
      ? `쉐어링크 어드민 로그인이 안 되어 있습니다 (자동 로그인: ${auto.why})`
      : "쉐어링크 어드민 로그인이 안 되어 있습니다. 먼저 실행하세요:  node scripts/toss-login.mjs"
  );
}

/**
 * 현재 페이지에서 '링크 발급' 버튼이 달린 상품 행을 모두 수집.
 * 행 텍스트 예: 개당 1,178원 수익 | 동아오츠카 나랑드사이다..., 24개 | 11,780원 | 4.9 (2,438) | 링크 발급
 */
async function collectRows(page) {
  return page.evaluate(() => {
    const btns = [...document.querySelectorAll("button")].filter((b) =>
      b.textContent.includes("링크 발급")
    );
    const rows = [];
    btns.forEach((btn, idx) => {
      let row = btn;
      for (let i = 0; i < 8 && row.parentElement; i++) {
        row = row.parentElement;
        if (row.innerText.includes("원") && row.innerText.length > 30 && row.innerText.length < 500)
          break;
      }
      const lines = row.innerText.split("\n").map((s) => s.trim()).filter(Boolean);
      const priceIdx = lines.findIndex((l) => /^[0-9][0-9,]*원$/.test(l));
      if (priceIdx < 1) return;
      const title = lines[priceIdx - 1];
      if (!title || title.length < 4 || title.includes("링크 발급")) return;
      const price = Number(lines[priceIdx].replace(/[^0-9]/g, "")) || null;
      let rating = null;
      let ratingCount = null;
      for (const l of lines) {
        const m = l.match(/^([0-5]\.\d)\s*\((\d[\d,]*)\)$/);
        if (m) {
          rating = Number(m[1]);
          ratingCount = Number(m[2].replace(/,/g, "")) || null;
          break;
        }
      }
      const img = row.querySelector("img");
      rows.push({
        btnIndex: idx,
        title: title.slice(0, 200),
        price,
        rating,
        ratingCount,
        imageUrl: img ? img.src : "",
      });
    });
    return rows;
  });
}

/** 같은 페이지에서 btnIndex의 '링크 발급' 버튼 클릭 → 클립보드에서 쉐어링크 회수 */
async function issueLinkByIndex(page, btnIndex) {
  await page.evaluate(() => navigator.clipboard.writeText("").catch(() => {}));
  const clicked = await page.evaluate((idx) => {
    const btns = [...document.querySelectorAll("button")].filter((b) =>
      b.textContent.includes("링크 발급")
    );
    if (!btns[idx]) return false;
    btns[idx].scrollIntoView({ block: "center" });
    btns[idx].click();
    return true;
  }, btnIndex);
  if (!clicked) return null;
  // 클립보드에 링크가 들어올 때까지 대기 (최대 6초)
  for (let i = 0; i < 12; i++) {
    await page.waitForTimeout(500);
    const clip = await page
      .evaluate(() => navigator.clipboard.readText().catch(() => ""))
      .catch(() => "");
    const m = (clip || "").match(SHARELINK_RE);
    if (m) return m[0];
  }
  // 폴백: 모달 등 DOM에 노출된 링크
  const html = await page.content();
  const m = html.match(SHARELINK_RE);
  return m ? m[0] : null;
}

/**
 * 섹션 '전체 보기' 목록 화면을 열고, 목록이 더 늘지 않을 때까지 스크롤한 뒤 행을 수집한다.
 * 화면은 무한 스크롤이라 한 번에 다 뜨지 않는다(실측 섹션당 190~200행, 스크롤 10회 안팎).
 */
async function collectRowsInSection(page, sectionCode) {
  await page.goto(`${SECTION_LIST_URL}?sectionCode=${encodeURIComponent(sectionCode)}`, { waitUntil: "domcontentloaded", timeout: 30000 });
  await page.waitForTimeout(4000);
  const count = () =>
    page.evaluate(() => [...document.querySelectorAll("button")].filter((b) => b.textContent.includes("링크 발급")).length);
  let last = -1;
  let n = await count();
  for (let i = 0; i < 25 && n !== last; i++) {
    last = n;
    await page.mouse.wheel(0, 6000);
    await page.waitForTimeout(1200);
    n = await count();
  }
  return collectRows(page);
}

/** 베스트 랭킹 메인에서 카테고리 탭 하나를 눌러(상위 5개 표시) 행을 수집한다 */
async function collectRowsInMainTab(page, tabName) {
  await page.goto(CATALOG_PAGES[0].url, { waitUntil: "domcontentloaded", timeout: 30000 });
  await page.waitForTimeout(4000);
  const tab = page.getByText(tabName, { exact: true }).first();
  if (!(await tab.count())) throw new Error(`카테고리 탭 '${tabName}'을 찾지 못함`);
  await tab.scrollIntoViewIfNeeded();
  await tab.click();
  await page.waitForTimeout(2500);
  return collectRows(page);
}

/**
 * 베스트 랭킹 큐레이션 섹션(카테고리 베스트는 탭별로)을 items API 로 끝까지 읽는다 — 읽기 전용,
 * 화면이 '상품 더보기'에서 부르는 요청과 같다. 품절·발급 불가 상품은 뺀다.
 * ok=false 면 API 자체를 못 읽은 것(세션 문제 가능)이라 상위에서 회차를 실패로 남긴다.
 */
async function fetchCurationCatalog(page) {
  try {
    return await page.evaluate(
      async ({ api, maxPages }) => {
        const get = async (u) => {
          const r = await fetch(u, { credentials: "include" });
          if (!r.ok) throw new Error(`HTTP ${r.status}`);
          return r.json();
        };
        const top = await get(`${api}?surface=BEST_RANKING&size=10`);
        const sections = top?.success?.sections || [];
        const items = [];
        const seen = new Set();
        for (const s of sections) {
          // 탭 섹션(카테고리 베스트): '전체 보기' 화면은 tabCode 를 무시하고 기본 탭만 보여주고,
          // 다른 탭은 베스트 랭킹 메인에서 탭을 눌러야 상위 5개만 뜬다(2026-11-14 실측).
          // 화면에서 발급할 수 없는 상품을 카탈로그에 넣으면 매칭만 되고 발급이 실패하므로 그만큼만 읽는다.
          const tabs = (s.tabs || []).filter((t) => t?.tabCode);
          const defCode = s.selectedTabCode || tabs.find((t) => t.isDefault)?.tabCode || tabs[0]?.tabCode;
          for (const tab of tabs.length ? tabs : [null]) {
            const isDef = !tab || tab.tabCode === defCode;
            let cursor = null;
            for (let i = 0; i < (isDef ? maxPages : 1); i++) {
              const qs = new URLSearchParams({ size: isDef ? "20" : "5" });
              if (cursor) qs.set("nextCursor", cursor);
              if (tab && !isDef) qs.set("tabCode", tab.tabCode);
              const j = await get(`${api}/${s.sectionCode}/items?${qs}`);
              const list = j?.success?.items || [];
              for (const it of list) {
                const v = it?.taca?.productView;
                const title = v?.displayName;
                if (!title || seen.has(title)) continue;
                if (v.isSoldOut || it?.linkIssueAvailability?.available === false) continue;
                seen.add(title);
                items.push({
                  title: title.slice(0, 200),
                  price: v.displayPrice ?? null,
                  rating: v.reviewScore ?? null,
                  ratingCount: v.reviewCount ?? null,
                  imageUrl: v.thumbnailUrl || "",
                  sectionCode: s.sectionCode,
                  sectionName: s.displayName || s.sectionCode,
                  tabName: tab?.displayName || null,
                  // 기본 탭이 아니면 메인 화면에서 이 탭을 눌러 발급한다
                  mainTab: tab && !isDef ? tab.displayName : null,
                  category: it?.categoryName || tab?.displayName || null,
                });
              }
              cursor = j?.success?.paging?.nextCursor;
              if (!isDef || !list.length || !cursor) break;
            }
          }
        }
        return { ok: sections.length > 0, items };
      },
      { api: CURATION_API, maxPages: CURATION_MAX_PAGES }
    );
  } catch (e) {
    console.log(`  [베스트 섹션] API 읽기 실패: ${e.message}`);
    return { ok: false, items: [] };
  }
}

/**
 * 카탈로그 항목이 어느 화면 상태에서 수집됐는지 나타내는 키.
 * 커서로 수집한 항목은 커서가 화면 상태를 결정하므로 filterCategory(카테고리
 * 이름 표기용)는 키에 넣지 않는다 — 넣으면 같은 구간이 불필요하게 쪼개진다.
 */
function pageKey(cat) {
  if (cat.mainTab) return `${CATALOG_PAGES[0].url}|tab=${cat.mainTab}`;
  if (cat.sectionCode) return `${SECTION_LIST_URL}|${cat.sectionCode}`;
  return cat.pageUrl;
}

/**
 * 카탈로그 항목이 수집됐던 화면을 그대로 다시 열고 행 목록을 반환.
 * 베스트 섹션 API 로 모은 항목이면 그 섹션(·탭)의 '전체 보기' 목록을 연다.
 */
async function openCatalogPage(page, cat) {
  if (cat.mainTab) return collectRowsInMainTab(page, cat.mainTab);
  if (cat.sectionCode) return collectRowsInSection(page, cat.sectionCode);
  await page.goto(cat.pageUrl, { waitUntil: "domcontentloaded", timeout: 30000 });
  await page.waitForTimeout(4000);
  for (let i = 0; i < 3; i++) {
    await page.mouse.wheel(0, 4000);
    await page.waitForTimeout(600);
  }
  return collectRows(page);
}

/** 카탈로그 페이지 전체 수집 (페이지명 포함, 제목으로 중복 제거) */
/**
 * 직전 crawlCatalog() 결과의 메타. 페이지가 스스로 알려주는 총계가
 * 그 회차의 '정답지'라서 건강 검사·요약 줄이 이걸 기준으로 판단한다.
 */
let lastCrawlMeta = { reportedTotal: 0, maxCursor: 0, metaOk: false, collected: 0 };

async function crawlCatalog(page) {
  const catalog = [];
  const seen = new Set();
  for (const cp of CATALOG_PAGES) {
    try {
      await page.goto(cp.url, { waitUntil: "domcontentloaded", timeout: 30000 });
      await page.waitForTimeout(4000);
      // 지연 로딩 대비 스크롤
      for (let i = 0; i < 3; i++) {
        await page.mouse.wheel(0, 4000);
        await page.waitForTimeout(800);
      }
      const rows = await collectRows(page);
      let added = 0;
      for (const r of rows) {
        if (seen.has(r.title)) continue;
        seen.add(r.title);
        catalog.push({ ...r, pageUrl: cp.url, pageName: cp.name });
        added++;
      }
      console.log(`  [${cp.name}] 상품 ${rows.length}개 수집 (신규 ${added}개)`);
    } catch (e) {
      console.log(`  [${cp.name}] 수집 실패: ${e.message}`);
    }
  }

  // 베스트 랭킹 섹션·탭을 API 로 끝까지 읽어 카탈로그를 넓힌다(2026-11-14 상품 조회 화면 폐지 대응).
  // 총계 '정답지'는 이 회차에 API 가 돌려준 발급 가능 상품 수다.
  let cur = await fetchCurationCatalog(page);
  // 시험용: TOSS_SIMULATE_HALF=1 이면 첫 수집만 '반쯤 끊김'(API 0개)으로 흉내 내 복구 경로를 확인한다
  if (process.env.TOSS_SIMULATE_HALF === "1" && !crawlCatalog.simulated) {
    crawlCatalog.simulated = true;
    console.log("  [시험] 반쯤 끊김 흉내 — 이번 수집을 0개로 처리");
    cur = { ok: false, items: [] };
    catalog.length = 0;
    seen.clear();
  }
  let added = 0;
  for (const it of cur.items) {
    if (seen.has(it.title)) continue;
    seen.add(it.title);
    catalog.push({
      ...it,
      pageUrl: SECTION_LIST_URL,
      pageName: `베스트:${it.sectionName}${it.tabName ? "/" + it.tabName : ""}`,
      filterCategory: it.category, // 신규 등록 시 사이트 카테고리 결정용 (siteCategoryFor)
    });
    added++;
  }
  const bySection = {};
  for (const it of cur.items) bySection[it.sectionCode] = (bySection[it.sectionCode] || 0) + 1;
  console.log(
    `  [베스트 섹션 API] 발급 가능 ${cur.items.length}개 (신규 ${added}개) — ` +
      Object.entries(bySection).map(([k, v]) => `${k} ${v}`).join(", ")
  );
  lastCrawlMeta = {
    reportedTotal: cur.items.length,
    maxCursor: cur.items.length,
    metaOk: cur.ok && cur.items.length > 0,
    collected: 0,
  };
  lastCrawlMeta.collected = catalog.length;
  return catalog;
}

/**
 * 카탈로그 수집이 사실상 실패했는데 조용히 넘어가는 걸 막는다.
 *
 * ensureLoggedIn()은 '실적 대시보드' 글자만 보므로, 세션이 반쯤 풀렸거나
 * 어드민이 느릴 때는 통과해버린다. 그 뒤 수집이 0개로 끝나도 매칭·역매칭이
 * "일치 없음 / 후보 0개"를 찍고 '완료'로 exit 0 한다.
 * 실제로 2026-08-28~30 사이 여러 회차가 이 상태로 아무 것도 못 했는데
 * 로그만 봐서는 정상 회차와 구분이 안 됐다.
 *
 * 그래서 마지막으로 성공한 수집량을 기록해두고,
 *   - 0개면 무조건 실패
 *   - 직전 성공의 20% 미만이면 실패 (부분 수집도 놓치지 않기 위함)
 * 로 판정해 예외를 던진다. 예외는 상위에서 '오류:'로 찍히고 exit 1이 되므로
 * 로그와 스케줄러 LastTaskResult 양쪽에 남는다.
 */
const CATALOG_MIN_HARVEST = 0.5;

/**
 * 그 회차에 실제로 걷은 양이 페이지가 알려준 총계에 비해 말이 되는지 본다.
 *
 * 이전에는 '직전 정상 수집량의 20%'를 하한으로 썼는데, 토스 카탈로그 자체가
 * 2,028(8/31) → 4,600(9/1) → 1,967(9/2)처럼 2배씩 흔들려서 기준으로 쓸 수 없었다.
 * 게다가 부분 실패가 하한을 통과하면 그 값이 다음 회차의 기준이 되어 계단식으로
 * 흘러내린다. 페이지가 스스로 알려주는 총계는 그 회차의 정답지라 히스토리가 필요 없다.
 *
 * 예외는 상위에서 '오류:'로 찍히고 exit 1이 되므로 로그와 스케줄러
 * LastTaskResult 양쪽에 남는다.
 */
function assertCatalogHealthy(catalog) {
  const { reportedTotal, maxCursor, metaOk } = lastCrawlMeta;

  if (catalog.length === 0) {
    throw sessionError(
      "카탈로그를 한 개도 수집하지 못했습니다 — 로그인 세션이 풀렸을 가능성이 큽니다.\n" +
        "       확인:  node scripts/toss-login.mjs  (로그인 후 창을 닫으면 저장)"
    );
  }

  // 베스트 섹션 API 를 못 읽었거나 0개면 세션이 반쯤 풀린 상태의 지문이라
  // 수집량이 얼마든 이 회차의 결과는 믿을 수 없다.
  if (!metaOk) {
    throw sessionError(
      "베스트 섹션 목록 API 를 읽지 못했거나 발급 가능한 상품이 0개입니다.\n" +
        "       세션이 반쯤 풀린 상태일 수 있어 이번 회차를 중단합니다.\n" +
        "       확인:  node scripts/toss-login.mjs"
    );
  }

  const harvest = catalog.length / Math.max(maxCursor, 1);
  if (harvest < CATALOG_MIN_HARVEST) {
    throw new Error(
      `카탈로그 수집률이 비정상입니다 — ${catalog.length}개 / 총 ${reportedTotal}개 ` +
        `(수집률 ${Math.round(harvest * 100)}%, 하한 ${CATALOG_MIN_HARVEST * 100}%).\n` +
        "       어드민이 느리거나 세션이 불안정한 상태일 수 있어 이번 회차를 중단합니다."
    );
  }
}

/* ---------- 모드 1: 쿠팡 상품 매칭 (핵심) ---------- */

async function runMatch(config, page, opts = {}) {
  const auto = !!opts.auto;
  console.log("\n사이트에서 상품 목록을 가져오는 중...");
  const listing = await siteApi(config, "GET", "/api/admin/products?limit=10000");
  const { products } = listing;
  if (listing.total != null && products.length < listing.total) {
    // 잘리면 오래된 상품이 가격갱신·중복검사에서 조용히 빠진다 — 눈에 보이게
    console.log(`  ⚠ 상품 목록이 잘렸습니다: 전체 ${listing.total}개 중 ${products.length}개 수신`);
  }
  const targets = products.filter(
    (p) =>
      p.isPublished &&
      p.links.some((l) => l.platform === "coupang") &&
      !p.links.some((l) => l.platform === "toss")
  );
  console.log(`전체 ${products.length}개 중 매칭 대상(쿠팡 O, 토스 X): ${targets.length}개`);

  let catalog = opts.catalog;
  if (!catalog) {
    console.log("\n쉐어링크 어드민 카탈로그를 수집하는 중...");
    catalog = await crawlCatalog(page);
  }
  console.log(`카탈로그 상품 총 ${catalog.length}개\n`);
  try {
    assertCatalogHealthy(catalog);
  } catch (e) {
    // '반쯤 끊김'(대시보드는 뜨는데 카탈로그 API 0개) → 쿠키를 버리고 저장 계정으로 재로그인 후 한 번 더 수집.
    // 하루 1회 제한(lib-toss-cred.mjs) — 원인이 토스 API 변경이면 재로그인을 반복해도 소용없다.
    if (!e?.sessionExpired || opts.catalog) throw e;
    const rec = await recoverHalfSession(page, {
      onVerify: () => showToast("토스 로그인 확인 요청", "휴대폰 토스 앱에서 로그인 확인을 눌러 주세요 (3분 기다립니다)."),
    });
    console.log(`[반쯤 끊김 복구] ${rec.why}`);
    if (!rec.ok) throw e;
    console.log("\n재로그인 후 카탈로그를 다시 수집하는 중...");
    catalog = await crawlCatalog(page);
    console.log(`카탈로그 상품 총 ${catalog.length}개\n`);
    try {
      assertCatalogHealthy(catalog);
      markHalfRecovery("재로그인 후 재수집 정상");
    } catch (e2) {
      markHalfRecovery("재로그인은 됐는데 여전히 0개 — 토스 화면·API 변경 의심");
      e2.message += "\n       (재로그인 후에도 같음 — 세션보다 토스 화면·API 변경을 의심하세요)";
      throw e2;
    }
  }
  clearLoginAlertMarker(); // 여기까지 왔으면 세션이 진짜 살아 있다 — 다음 만료 때 다시 알릴 수 있게
  if (targets.length === 0) {
    console.log("매칭할 상품이 없습니다.");
    return { products, catalog, added: 0 };
  }

  // 상품별 최적 후보 계산
  const matches = [];
  for (const t of targets) {
    let best = null;
    let bestScore = 0;
    for (const c of catalog) {
      const s = similarity(t.title, c.title);
      if (s > bestScore) {
        bestScore = s;
        best = c;
      }
    }
    if (!best || bestScore < 0.45) continue;
    if (priceRatioSuspicious(t.price, best.price)) {
      console.log(
        `  ⚠ 가격차 과다로 제외(용량 다를 가능성): ${t.title.slice(0, 34)} (쿠팡 ${t.price?.toLocaleString("ko-KR")}원 vs 토스 ${best.price?.toLocaleString("ko-KR")}원)`
      );
      continue;
    }
    matches.push({ target: t, cat: best, score: bestScore });
  }
  console.log(`제목 유사도 45% 이상 일치: ${matches.length}쌍`);
  if (matches.length === 0) {
    console.log("일치하는 상품이 없습니다. (토스 카탈로그는 프로모션/베스트 위주라 겹치는 상품이 적을 수 있어요)");
    return { products, catalog, added: 0 };
  }
  for (const m of matches) {
    console.log(
      `  · [${(m.score * 100).toFixed(0)}%] ${m.target.title.slice(0, 40)}\n` +
        `      ↔ ${m.cat.title.slice(0, 40)} (${m.cat.pageName})`
    );
  }
  if (!auto) {
    const go = (
      await rl.question(`\n위 ${matches.length}쌍에 대해 링크 발급 + 사이트 등록을 진행할까요? (Y/n): `)
    )
      .trim()
      .toLowerCase();
    if (go === "n") return { products, catalog, added: 0 };
  }

  // 페이지별로 묶어서 발급 (버튼 인덱스는 페이지 로드 기준이므로 같은 페이지에서 처리)
  // 카테고리 필터로 수집한 상품은 같은 필터를 다시 적용해야 행이 보인다.
  const byPage = new Map();
  for (const m of matches) {
    const key = pageKey(m.cat);
    const arr = byPage.get(key) || [];
    arr.push(m);
    byPage.set(key, arr);
  }

  let done = 0;
  let failed = 0;
  for (const [, group] of byPage) {
    // 버튼 인덱스가 어긋났을 수 있으니 제목 기준으로 다시 찾기
    const rows = await openCatalogPage(page, group[0].cat);
    for (const m of group) {
      const row = rows.find((r) => r.title === m.cat.title);
      if (!row) {
        console.log(`  ✘ [${m.cat.title.slice(0, 30)}] 페이지에서 행을 다시 찾지 못함`);
        failed++;
        continue;
      }
      try {
        const link = await issueLinkByIndex(page, row.btnIndex);
        if (!link) {
          console.log(`  ✘ [${m.cat.title.slice(0, 30)}] 링크 발급 실패`);
          failed++;
          continue;
        }
        // 발급된 링크가 진짜 그 상품을 가리키는지 실체 검증
        const v = await verifyIssuedLink(link, m.cat.title);
        if (!v.ok) {
          console.log(
            `  ✘ [${m.cat.title.slice(0, 30)}] 링크 검증 실패 — 실제 상품: ${v.actual?.slice(0, 35) ?? "확인 불가"} (부착 안 함)`
          );
          failed++;
          continue;
        }
        await siteApi(config, "POST", "/api/admin/links", {
          productId: m.target.id,
          platform: "toss",
          url: link,
          price: m.cat.price,
        });
        done++;
        const diff =
          m.target.price && m.cat.price
            ? m.cat.price < m.target.price
              ? ` → 토스가 ${(m.target.price - m.cat.price).toLocaleString("ko-KR")}원 저렴 🔵`
              : m.cat.price > m.target.price
                ? ` → 쿠팡이 ${(m.cat.price - m.target.price).toLocaleString("ko-KR")}원 저렴 🔴`
                : " → 동일 가격"
            : "";
        console.log(
          `  ✔ ${m.target.title.slice(0, 36)} [토스 ${m.cat.price ? m.cat.price.toLocaleString("ko-KR") + "원" : "?"}]${diff}`
        );
        await page.waitForTimeout(800);
      } catch (e) {
        console.log(`  ✘ [${m.cat.title.slice(0, 30)}] ${e.message}`);
        failed++;
      }
    }
  }
  console.log(`\n===== 매칭 결과: 토스 링크 추가 ${done}개, 실패 ${failed}개 =====`);
  return { products, catalog, added: done };
}

/* ---------- 자동 모드 2단계: 토스 인기상품 → 쿠팡 역매칭 신규 등록 ---------- */

/**
 * 토스 카탈로그 중 사이트에 아직 없는 상품을 쿠팡 검색 API로 역매칭.
 * 양쪽에서 모두 팔리는 상품이면 쿠팡+토스 링크를 모두 가진 신규 상품으로 등록
 * → 홈 '가격비교' 섹션에 노출됨.
 * ⚠️ 쿠팡 검색 API는 시간당 약 10회 제한 → 한 번에 최대 maxSearches개만 시도.
 */
async function runDiscover(config, page, catalog, products, maxSearches = 5) {
  // 이미 사이트에 있는(비슷한 제목) 카탈로그 상품 제외.
  //
  // 정렬 기준: 쿠팡 검색 API 호출이 시간당 10회로 제한되므로, 한 번의 검색이
  // 실제 등록으로 이어질 확률이 높은 상품부터 시도해야 한다.
  // - 리뷰 수가 많다 = 대중적인 상품 = 쿠팡에도 같은 상품이 있을 확률이 높다
  // - 가격은 수수료와 직결되지만, 고가 전자제품은 제목이 제각각이라 매칭이 거의 안 된다
  //   → 가격 기여분은 5만원에서 포화시키고, 20만원 초과 상품은 후보에서 제외
  const revenueScore = (c) =>
    Math.log10((c.ratingCount ?? 0) + 10) * Math.min(c.price ?? 0, DISCOVER_PRICE_CAP);

  // 최근 검색했던 후보는 유예기간 동안 제외 — 이 기록이 없으면 매 회차 동일한
  // 상위 후보를 재검색하며 시간당 10회뿐인 쿠팡 쿼터를 전부 재실패에 낭비한다
  // (실제 사고: 카탈로그 확장 후 3회차 연속 같은 8개 검색 → 신규 등록 0).
  let triedLog = {};
  try {
    triedLog = JSON.parse(readFileSync(TRIED_PATH, "utf8"));
  } catch {}
  const retryCutoff = Date.now() - DISCOVER_RETRY_DAYS * 24 * 3600 * 1000;

  const fresh = catalog
    .filter((c) => c.price != null && c.price <= DISCOVER_MAX_PRICE)
    .filter((c) => !(triedLog[c.title] > retryCutoff))
    .filter((c) => !products.some((p) => similarity(p.title, c.title) >= 0.6))
    .sort((a, b) => revenueScore(b) - revenueScore(a));

  console.log(
    `\n[역매칭] 사이트에 없는 토스 인기상품 ${fresh.length}개 중 상위 ${Math.min(maxSearches, fresh.length)}개를 쿠팡에서 검색합니다.`
  );

  let created = 0;
  let tried = 0;
  for (const c of fresh) {
    if (tried >= maxSearches) break;
    tried++;
    // 성공·실패 무관하게 기록 — 성공한 상품은 사이트에 등록되므로 어차피 재후보가 안 되고,
    // 실패한 상품은 유예기간 동안 다른 후보에게 검색 기회를 넘긴다
    triedLog[c.title] = Date.now();
    const keyword = tokenize(c.title).slice(0, 6).join(" ");
    try {
      const { products: found } = await siteApi(
        config,
        "GET",
        `/api/admin/coupang/search?keyword=${encodeURIComponent(keyword)}&limit=5`
      );
      // 유사도 1등이 '같은 상품의 다른 묶음'(20병 vs 60병)이라 가격 가드에 걸리면 그 검색은
      // 통째로 버려졌다(4일치 478회 중 81회, 17%). 문턱을 넘는 후보 가운데 가격이 말이 되는
      // 것을 고른다 — 검색 1회(시간당 10회뿐)에서 건질 수 있는 건 다 건진다.
      const scored = (found || [])
        .map((f) => ({ f, s: similarity(c.title, f.productName) }))
        .sort((a, b) => b.s - a.s);
      const top = scored[0];
      if (!top || top.s < 0.45) {
        console.log(`  ↷ [${c.title.slice(0, 34)}] 쿠팡에서 동일 상품 못 찾음 (${((top?.s ?? 0) * 100).toFixed(0)}%)`);
        continue;
      }
      const pick = scored.find((x) => x.s >= 0.45 && !priceRatioSuspicious(x.f.productPrice, c.price));
      if (!pick) {
        console.log(
          `  ⚠ [${c.title.slice(0, 34)}] 가격차 과다로 제외 (쿠팡 ${top.f.productPrice?.toLocaleString("ko-KR")}원 vs 토스 ${c.price?.toLocaleString("ko-KR")}원)`
        );
        continue;
      }
      const best = pick.f;
      if (DISCOVER_TOSS_CHEAPER_ONLY && best.productPrice && c.price > best.productPrice) {
        console.log(
          `  ↷ [${c.title.slice(0, 34)}] 쿠팡이 더 저렴해 건너뜀 (쿠팡 ${best.productPrice.toLocaleString("ko-KR")}원 vs 토스 ${c.price.toLocaleString("ko-KR")}원)`
        );
        continue;
      }
      if (pick !== top) {
        console.log(
          `  · [${c.title.slice(0, 34)}] 유사도 1등(${(top.s * 100).toFixed(0)}%)은 가격차 과다 → ${(pick.s * 100).toFixed(0)}% 후보 채택`
        );
      }
      // 토스 쉐어링크 발급 (필터로 수집한 상품이면 같은 필터를 다시 적용)
      const rows = await openCatalogPage(page, c);
      const row = rows.find((r) => r.title === c.title);
      const link = row ? await issueLinkByIndex(page, row.btnIndex) : null;
      if (!link) {
        console.log(`  ✘ [${c.title.slice(0, 34)}] 쉐어링크 발급 실패`);
        continue;
      }
      const v = await verifyIssuedLink(link, c.title);
      if (!v.ok) {
        console.log(
          `  ✘ [${c.title.slice(0, 34)}] 링크 검증 실패 — 실제 상품: ${v.actual?.slice(0, 35) ?? "확인 불가"} (등록 안 함)`
        );
        continue;
      }
      await siteApi(config, "POST", "/api/admin/products", [
        {
          title: c.title,
          imageUrl: c.imageUrl || best.productImage || "",
          price: best.productPrice ?? null,
          category: siteCategoryFor(c.filterCategory, c.title),
          isDeal: false,
          isPublished: true,
          source: "toss-match",
          description: "쿠팡·토스 가격비교 상품",
          rating: c.rating,
          ratingCount: c.ratingCount,
          links: [
            { platform: "coupang", url: best.productUrl, price: best.productPrice ?? null },
            { platform: "toss", url: link, price: c.price },
          ],
        },
      ]);
      created++;
      const diff =
        best.productPrice && c.price
          ? c.price < best.productPrice
            ? `토스가 ${(best.productPrice - c.price).toLocaleString("ko-KR")}원 저렴 🔵`
            : c.price > best.productPrice
              ? `쿠팡이 ${(c.price - best.productPrice).toLocaleString("ko-KR")}원 저렴 🔴`
              : "동일 가격"
          : "";
      console.log(
        `  ✔ 신규 등록: ${c.title.slice(0, 34)} [쿠팡 ${best.productPrice?.toLocaleString("ko-KR")}원 vs 토스 ${c.price?.toLocaleString("ko-KR")}원] ${diff}`
      );
      await page.waitForTimeout(800);
    } catch (e) {
      console.log(`  ✘ [${c.title.slice(0, 30)}] ${e.message}`);
      if (String(e.message).includes("429") || String(e.message).includes("제한")) {
        console.log("  쿠팡 API 호출 제한으로 역매칭을 중단합니다.");
        break;
      }
    }
  }
  // 유예기간 지난 항목은 정리하고 저장
  const pruned = Object.fromEntries(
    Object.entries(triedLog).filter(([, ts]) => ts > retryCutoff)
  );
  try {
    writeFileSync(TRIED_PATH, JSON.stringify(pruned, null, 2));
  } catch (e) {
    console.log(`  ⚠ 검색 이력 저장 실패: ${e.message}`);
  }
  console.log(`[역매칭] 신규 가격비교 상품 ${created}개 등록 (검색 ${tried}회 사용)`);
  return created;
}

/* ---------- 자동 모드 3단계: 토스 전용 인기상품 소량 등록 (2026-11-24) ---------- */

/**
 * 11월 개편 뒤 토스 카탈로그(500여 개)와 사이트 쿠팡 상품이 거의 겹치지 않아(매칭 0, 역매칭 0)
 * 가격비교 신규 등록이 멈췄다. 토스 수수료(~10%)가 쿠팡(~3%)보다 높으므로, 쿠팡 짝이 없어도
 * 검증된 인기상품만 토스 링크 하나로 올린다.
 *
 * 얇은 페이지가 쌓이지 않게 보수적으로:
 *   - 자동(--auto) 회차에서만, 회차당 TOSS_ONLY_PER_RUN 개 (하루 2회차 → 최대 4개)
 *   - 평점 4.5 이상·리뷰 200개 이상·5천~20만원, 사이트에 비슷한 제목이 없을 것
 *   - 이번 회차 역매칭이 이미 다룬 상품은 제외(같은 상품 이중 등록 방지)
 *   - 발급 링크를 실제 상품명으로 검증한 것만 등록. 실패한 후보는 7일 쉰다.
 * 리뷰가 없는 상품 페이지는 사이트가 noindex 로 둔다(리뷰 게이팅) — 색인 품질에는 영향 없음.
 */
const TOSS_ONLY_PER_RUN = Number(process.env.TOSS_ONLY_PER_RUN ?? 2);
const TOSS_ONLY_TRIED_PATH = path.join(__dirname, ".toss-only-tried.json");
const TOSS_ONLY_RETRY_DAYS = 7;
const TOSS_ONLY_MAX_ISSUE_FAILS = 3;
// 전환이 검증된 섹션을 먼저 (HIGH_CONVERSION = 토스가 알려주는 구매 전환 상위)
const TOSS_ONLY_SECTION_BOOST = { HIGH_CONVERSION: 1.5, BEST_SELLING: 1.3, MOST_ISSUED: 1.2 };

async function runTossOnly(config, page, catalog, products, max = TOSS_ONLY_PER_RUN) {
  if (max <= 0) return 0;
  let tried = {};
  try {
    tried = JSON.parse(readFileSync(TOSS_ONLY_TRIED_PATH, "utf8"));
  } catch {}
  let discoverTried = {};
  try {
    discoverTried = JSON.parse(readFileSync(TRIED_PATH, "utf8"));
  } catch {}
  const cutoff = Date.now() - TOSS_ONLY_RETRY_DAYS * 24 * 3600 * 1000;

  const score = (c) =>
    Math.log10((c.ratingCount ?? 0) + 10) *
    Math.min(c.price ?? 0, DISCOVER_PRICE_CAP) *
    (TOSS_ONLY_SECTION_BOOST[c.sectionCode] || 1);
  const cands = catalog
    .filter((c) => c.price != null && c.price >= 5_000 && c.price <= DISCOVER_MAX_PRICE)
    .filter((c) => (c.rating ?? 0) >= 4.5 && (c.ratingCount ?? 0) >= 200)
    .filter((c) => !(tried[c.title] > cutoff))
    .filter((c) => !(discoverTried[c.title] >= RUN_STARTED_AT)) // 이번 회차 역매칭이 다룬 상품
    .filter((c) => !products.some((p) => similarity(p.title, c.title) >= 0.6))
    .sort((a, b) => score(b) - score(a));

  console.log(`\n[토스 전용] 조건 맞는 인기상품 ${cands.length}개 중 최대 ${max}개 등록`);
  let created = 0;
  let issueFails = 0; // 연속 발급 실패
  for (const c of cands) {
    if (created >= max) break;
    // 발급이 연달아 실패하면 상품 탓이 아니라 발급 화면이 바뀐 것이다. 후보를 끝까지 도는 대신 멈춘다.
    // 2026-12-09 09:30 회차가 후보 195개를 전부 열어 발급을 눌렀다(전부 실패) — 어뷰징 탐지에 걸릴 수 있는 모양새였다.
    if (issueFails >= TOSS_ONLY_MAX_ISSUE_FAILS) {
      console.log(`[토스 전용] 발급이 ${issueFails}번 연속 실패 — 발급 화면·API 변경 의심, 이번 회차는 중단`);
      break;
    }
    tried[c.title] = Date.now();
    try {
      const rows = await openCatalogPage(page, c);
      const row = rows.find((r) => r.title === c.title);
      const link = row ? await issueLinkByIndex(page, row.btnIndex) : null;
      if (!link) {
        issueFails++;
        console.log(`  ✘ [${c.title.slice(0, 34)}] 쉐어링크 발급 실패`);
        continue;
      }
      issueFails = 0;
      const v = await verifyIssuedLink(link, c.title);
      if (!v.ok) {
        console.log(`  ✘ [${c.title.slice(0, 34)}] 링크 검증 실패 — 실제 상품: ${v.actual?.slice(0, 35) ?? "확인 불가"}`);
        continue;
      }
      await siteApi(config, "POST", "/api/admin/products", [
        {
          title: c.title,
          imageUrl: c.imageUrl || "",
          price: c.price,
          category: siteCategoryFor(c.filterCategory, c.title),
          isDeal: false,
          isPublished: true,
          source: "toss-only",
          description: "토스쇼핑 인기 상품",
          rating: c.rating,
          ratingCount: c.ratingCount,
          links: [{ platform: "toss", url: link, price: c.price }],
        },
      ]);
      created++;
      console.log(
        `  ✔ 토스 전용 등록: ${c.title.slice(0, 34)} — ${c.price.toLocaleString("ko-KR")}원 ⭐${c.rating}(${c.ratingCount}) [${c.sectionName}]`
      );
      await page.waitForTimeout(800);
    } catch (e) {
      issueFails++;
      console.log(`  ✘ [${c.title.slice(0, 30)}] ${e.message}`);
    }
  }
  try {
    writeFileSync(
      TOSS_ONLY_TRIED_PATH,
      JSON.stringify(Object.fromEntries(Object.entries(tried).filter(([, ts]) => ts > cutoff)), null, 2)
    );
  } catch {}
  console.log(`[토스 전용] ${created}개 등록`);
  return created;
}

/* ---------- 쿠팡 가격 재확인 ---------- */

/**
 * 가격비교 상품(쿠팡+토스)의 쿠팡 가격을 검색 API로 다시 읽어 갱신한다.
 * 파트너스 API에는 상품 단건 조회가 없어 제목으로 검색한 뒤, 링크의 pageKey(=쿠팡 productId)와
 * 같은 결과만 채택한다 — 제목이 비슷한 다른 상품의 가격이 섞이지 않는다.
 * 순서: 한 번도 확인 안 한 것 → 오래된 것, 동률이면 절약액이 큰(상단에 노출되는) 상품부터.
 */
async function runCoupangRecheck(config, products, max = COUPANG_RECHECK_PER_RUN) {
  let log = {};
  try {
    log = JSON.parse(readFileSync(RECHECK_PATH, "utf8"));
  } catch {}
  const targets = [];
  for (const p of products) {
    const coupang = p.links.find((l) => l.platform === "coupang");
    const toss = p.links.find((l) => l.platform === "toss");
    if (!coupang || !toss) continue;
    const pageKey = coupang.url.match(/[?&]pageKey=(\d+)/)?.[1];
    if (!pageKey) continue;
    const oldPrice = coupang.price ?? p.price ?? null;
    const saving = oldPrice && toss.price ? oldPrice - toss.price : 0;
    targets.push({ p, coupang, pageKey, oldPrice, saving, last: log[p.id] ?? 0 });
  }
  targets.sort((a, b) => a.last - b.last || b.saving - a.saving);

  let updated = 0;
  let tried = 0;
  for (const t of targets.slice(0, max)) {
    tried++;
    log[t.p.id] = Date.now();
    const keyword = tokenize(t.p.title).slice(0, 6).join(" ");
    try {
      const { products: found } = await siteApi(
        config,
        "GET",
        `/api/admin/coupang/search?keyword=${encodeURIComponent(keyword)}&limit=10`
      );
      // 같은 productId 아래 옵션(용량·수량)이 여럿일 수 있다 — itemId까지 같으면 확정,
      // productId만 같으면 아래 가격 변동 가드를 거친다
      const itemId = t.coupang.url.match(/[?&]itemId=(\d+)/)?.[1];
      const sameItem = (f) => itemId && f.productUrl?.match(/[?&]itemId=(\d+)/)?.[1] === itemId;
      const exact = (found || []).find(sameItem);
      const hit = exact || (found || []).find((f) => String(f.productId) === t.pageKey);
      if (!hit || !hit.productPrice) {
        console.log(`  ↷ [${t.p.title.slice(0, 34)}] 검색 결과에 같은 쿠팡 상품 없음 — 가격 유지`);
        continue;
      }
      if (hit.productPrice === t.oldPrice) {
        console.log(`  = [${t.p.title.slice(0, 34)}] 쿠팡 ${hit.productPrice.toLocaleString("ko-KR")}원 그대로`);
        continue;
      }
      if (!exact && priceRatioSuspicious(hit.productPrice, t.oldPrice)) {
        console.log(
          `  ⚠ [${t.p.title.slice(0, 34)}] 가격 변동 과다로 보류 (${t.oldPrice?.toLocaleString("ko-KR")}원 → ${hit.productPrice.toLocaleString("ko-KR")}원)`
        );
        continue;
      }
      await siteApi(config, "POST", "/api/admin/links", {
        productId: t.p.id,
        platform: "coupang",
        url: t.coupang.url,
        price: hit.productPrice,
      });
      updated++;
      console.log(
        `  ↻ 쿠팡 가격 갱신: ${t.p.title.slice(0, 34)} ${t.oldPrice?.toLocaleString("ko-KR") ?? "?"}원 → ${hit.productPrice.toLocaleString("ko-KR")}원`
      );
    } catch (e) {
      console.log(`  ✘ [${t.p.title.slice(0, 30)}] ${e.message}`);
      if (String(e.message).includes("429") || String(e.message).includes("제한")) break;
    }
  }
  try {
    writeFileSync(RECHECK_PATH, JSON.stringify(log, null, 2));
  } catch (e) {
    console.log(`  ⚠ 재확인 이력 저장 실패: ${e.message}`);
  }
  console.log(`[쿠팡 재확인] ${tried}건 확인, ${updated}건 갱신 (대상 ${targets.length}개)`);
  return updated;
}

/** 토스 단계가 실패한 회차에서 갱신한 쿠팡 가격 수 — 실패 [요약] 줄에 싣는다 */
let failedRunUpdated = 0;

/**
 * 토스 단계가 실패해도(로그인 끊김·카탈로그 수집 실패) 쿠팡 가격 재확인은 돌린다.
 * 재확인은 사이트 API 만 쓰고 토스 로그인이 필요 없는데, 전에는 토스 단계 끝에 붙어 있어
 * 세션이 끊긴 2026-12-19 부터 가격비교 상품의 쿠팡 가격까지 함께 굳었다.
 * 여기서 난 오류는 던지지 않는다 — 원래 실패 원인이 그대로 알림·[요약]에 남아야 한다.
 */
async function recheckAfterTossFailure() {
  try {
    const config = JSON.parse(readFileSync(CONFIG_PATH, "utf8"));
    const { products } = await siteApi(config, "GET", "/api/admin/products?limit=10000");
    failedRunUpdated = await runCoupangRecheck(config, products);
  } catch (e) {
    console.log(`[쿠팡 재확인] 실패: ${String(e?.message || e).split("\n")[0]}`);
  }
}

/* ---------- 자동 모드 3단계: 기존 토스 링크 가격 갱신 ---------- */

/**
 * 이미 토스 링크가 붙은 상품의 가격을 오늘 카탈로그 기준으로 갱신.
 * (오래된 가격은 방문자 신뢰를 떨어뜨림 — 링크 URL은 그대로 유지, 가격만 교체)
 */
async function runPriceRefresh(config, catalog, products) {
  let updated = 0;
  for (const p of products) {
    const tossLink = p.links.find((l) => l.platform === "toss");
    if (!tossLink) continue;
    // 갱신은 오매칭 방지를 위해 더 엄격한 유사도(60%)로만
    let best = null;
    let bestScore = 0;
    for (const c of catalog) {
      const s = similarity(p.title, c.title);
      if (s > bestScore) {
        bestScore = s;
        best = c;
      }
    }
    if (!best || bestScore < 0.6 || best.price == null) continue;
    if (tossLink.price === best.price) continue;
    if (priceRatioSuspicious(p.price, best.price)) continue;
    try {
      await siteApi(config, "POST", "/api/admin/links", {
        productId: p.id,
        platform: "toss",
        url: tossLink.url,
        price: best.price,
      });
      updated++;
      console.log(
        `  ↻ 가격 갱신: ${p.title.slice(0, 34)} 토스 ${tossLink.price?.toLocaleString("ko-KR") ?? "?"}원 → ${best.price.toLocaleString("ko-KR")}원`
      );
    } catch (e) {
      console.log(`  ✘ 갱신 실패 [${p.title.slice(0, 30)}]: ${e.message}`);
    }
  }
  console.log(`[가격 갱신] 토스 가격 ${updated}개 업데이트`);
  return updated;
}

/* ---------- 모드 2: 카탈로그 신규 등록 ---------- */

async function runImport(config, page) {
  console.log("\n쉐어링크 어드민 카탈로그를 수집하는 중...");
  const catalog = await crawlCatalog(page);
  if (catalog.length === 0) {
    console.log("수집된 상품이 없습니다.");
    return;
  }
  console.log("");
  catalog.slice(0, 60).forEach((c, i) => {
    console.log(
      `  ${i + 1}) ${c.title.slice(0, 44)} — ${c.price ? c.price.toLocaleString("ko-KR") + "원" : "?"}` +
        (c.rating ? ` ⭐${c.rating}(${c.ratingCount ?? "?"})` : "") +
        ` [${c.pageName}]`
    );
  });
  const sel = (await rl.question("\n등록할 번호를 쉼표로 입력 (예: 1,3,5 / 상위 10개는 t10): ")).trim();
  let chosen = [];
  const tm = sel.toLowerCase().match(/^t(\d+)$/);
  if (tm) chosen = catalog.slice(0, Number(tm[1]));
  else {
    for (const s of sel.split(",")) {
      const n = Number(s.trim());
      if (Number.isInteger(n) && n >= 1 && n <= Math.min(catalog.length, 60))
        chosen.push(catalog[n - 1]);
    }
  }
  if (chosen.length === 0) {
    console.log("선택된 상품이 없습니다.");
    return;
  }

  console.log("");
  CATEGORIES.forEach((c, i) => console.log(`  ${i + 1}) ${c}`));
  let cat = "기타";
  while (true) {
    const s = (await rl.question("카테고리 번호 선택: ")).trim();
    const n = Number(s);
    if (Number.isInteger(n) && n >= 1 && n <= CATEGORIES.length) {
      cat = CATEGORIES[n - 1];
      break;
    }
  }
  const dealAns = (await rl.question("'오늘의 딜'로 표시할까요? (y/N): ")).trim().toLowerCase();

  // 페이지(+필터)별로 묶어서 발급
  const byPage = new Map();
  for (const c of chosen) {
    const key = pageKey(c);
    const arr = byPage.get(key) || [];
    arr.push(c);
    byPage.set(key, arr);
  }
  const items = [];
  for (const [, group] of byPage) {
    const rows = await openCatalogPage(page, group[0]);
    for (const c of group) {
      const row = rows.find((r) => r.title === c.title);
      if (!row) {
        console.log(`  ✘ [${c.title.slice(0, 30)}] 행을 다시 찾지 못함`);
        continue;
      }
      const link = await issueLinkByIndex(page, row.btnIndex);
      if (!link) {
        console.log(`  ✘ [${c.title.slice(0, 30)}] 링크 발급 실패`);
        continue;
      }
      const v = await verifyIssuedLink(link, c.title);
      if (!v.ok) {
        console.log(
          `  ✘ [${c.title.slice(0, 30)}] 링크 검증 실패 — 실제 상품: ${v.actual?.slice(0, 35) ?? "확인 불가"} (건너뜀)`
        );
        continue;
      }
      console.log(`  ✔ ${c.title.slice(0, 40)} → ${link}`);
      items.push({
        title: c.title,
        imageUrl: c.imageUrl,
        price: c.price,
        rating: c.rating,
        ratingCount: c.ratingCount,
        category: cat,
        isDeal: dealAns === "y",
        description: c.pageName === "홈(하루특가)" ? "토스쇼핑 하루특가" : "토스쇼핑 추천 상품",
        links: [{ platform: "toss", url: link, price: c.price }],
      });
      await page.waitForTimeout(800);
    }
  }
  if (items.length === 0) {
    console.log("\n등록할 상품이 없습니다.");
    return;
  }
  const data = await siteApi(config, "POST", "/api/admin/products", items);
  console.log(`\n✔ ${data.created}개 상품 등록 완료!`);
}

/**
 * 회차 한 줄 요약. 로그가 회차당 40줄씩 쌓여 이상을 눈으로 찾기 어려워서,
 * 이 줄만 grep하면 회차 상태를 한눈에 볼 수 있게 한다.
 *   grep "\[요약\]" scripts/toss-auto.log
 */
function printRunSummary(mode, r, created, updated, status = "정상") {
  const sec = Math.round((Date.now() - RUN_STARTED_AT) / 1000);
  const { collected, reportedTotal } = lastCrawlMeta;
  console.log(
    `[요약] 모드=${mode} 상태=${status} 카탈로그=${collected}/${reportedTotal} ` +
      `매칭=${r?.added ?? 0} 신규=${created} 가격갱신=${updated} 소요=${sec}초`
  );
}

/** 실행 모드 이름 (회차 헤더·요약·알림에 공통으로 쓴다) */
function runMode() {
  if (process.argv.includes("--auto")) return "auto";
  if (process.argv.includes("--match-only")) return "match-only";
  if (process.argv.includes("--crawl-test")) return "crawl-test";
  if (process.argv.includes("--toss-only")) return "toss-only";
  return "interactive";
}

/** 한국시간 15시 이후 회차는 '저녁' — 텔레그램 브리핑을 아침과 다르게 보낸다 */
function notifySlot() {
  const kstHour = (new Date().getUTCHours() + 9) % 24;
  return kstHour >= 15 ? "evening" : "morning";
}

/* ---------- 메인 ---------- */

async function main() {
  // 전체 실행 감시 타이머.
  // 크로미움이 응답하지 않으면 스크립트가 통째로 매달려 작업 스케줄러의
  // 1시간 제한에 걸려 강제 종료되고, 로그도 남지 않고 다음 회차까지 막는다
  // (실제로 09:30·17:30 회차가 267014=TERMINATED, 11:30 회차가 미완료 상태였다).
  // 제한 시간 전에 스스로 끝내 로그를 남기고 다음 회차에 자리를 넘긴다.
  if (!process.argv.includes("--no-watchdog")) {
    const wd = setTimeout(() => {
      console.error(
        `\n[감시] ${RUN_BUDGET_MIN}분을 초과했습니다 — 어딘가에서 실제로 매달려 있습니다.\n` +
          "       (2026-09-02에 종료 경로를 고쳤으므로 이 줄이 보이면 진짜 이상 신호다)"
      );
      // 이전에는 exit 0이라 '일 다 하고 잔류한 회차'와 구분이 안 됐다.
      // 잔류가 사라진 지금은 발화 자체가 이상이므로 스케줄러에도 실패로 남긴다.
      process.exit(1);
    }, RUN_BUDGET_MIN * 60 * 1000);
    wd.unref(); // 정상 종료를 막지 않도록
  }

  let chromium;
  try {
    ({ chromium } = await import("playwright"));
  } catch {
    console.error(
      "\nPlaywright가 설치되어 있지 않습니다:\n  npm i -D playwright && npx playwright install chromium\n"
    );
    process.exit(1);
  }

  const crawlTest = process.argv.includes("--crawl-test");
  const auto = process.argv.includes("--auto");
  const matchOnly = process.argv.includes("--match-only");
  // 토스 전용 등록만 (블로그·텔레그램 없음): node scripts/toss-playwright.mjs --toss-only [개수]
  const tossOnlyCli = process.argv.includes("--toss-only");

  if (auto && !existsSync(CONFIG_PATH)) {
    console.error(
      "자동 모드는 설정 파일(.toss-config.json)이 필요합니다. 먼저 대화형으로 1회 실행해 비밀번호를 저장하세요."
    );
    process.exit(1);
  }

  const context = await chromium.launchPersistentContext(PROFILE_DIR, {
    headless: crawlTest || auto || matchOnly || tossOnlyCli, // 테스트·자동 모드는 헤드리스, 대화형은 창 표시
    viewport: { width: 1280, height: 900 },
    args: ["--lang=ko-KR"],
    permissions: ["clipboard-read", "clipboard-write"],
  });
  const page = context.pages()[0] || (await context.newPage());

  try {
    // 회차 헤더는 로그인 확인보다 먼저 — 로그인 실패 회차가 헤더도 없이 '오류:' 한 줄만
    // 남아 언제 어떤 회차가 죽었는지 grep으로 잡히지 않았다.
    if (crawlTest || auto || matchOnly || tossOnlyCli) {
      const label = auto ? "자동 실행" : matchOnly ? "매칭 전용 실행" : tossOnlyCli ? "토스 전용 등록" : "카탈로그 수집 테스트";
      console.log(`\n[${label}] ${new Date().toLocaleString("ko-KR")}`);
    }
    // 실패 시 알림·마커 처리는 main().then 거부 핸들러에서 (반쯤 만료된 경우까지 한 곳에서)
    // 자동(--auto) 회차는 로그인 실패도 '토스 단계 실패'로 넘겨 블로그 발행·텔레그램 브리핑을 이어 간다.
    // 전에는 여기서 바로 던져 아래 auto 블록에 닿지 못했다 — 세션이 끊긴 2026-12-19~21 사흘간
    // 저녁 브리핑이 통째로 빠지고 아침 것은 GitHub 안전망(시각이 들쭉날쭉)에만 기댔다.
    // 매칭 전용 회차도 넘긴다 — 쿠팡 가격 재확인을 돌린 뒤 같은 오류로 끝낸다.
    let loginError = null;
    try {
      await ensureLoggedIn(page);
    } catch (e) {
      if (!auto && !matchOnly) throw e;
      loginError = e;
    }

    if (tossOnlyCli) {
      const config = JSON.parse(readFileSync(CONFIG_PATH, "utf8"));
      const n = Number(process.argv[process.argv.indexOf("--toss-only") + 1]);
      const { products } = await siteApi(config, "GET", "/api/admin/products?limit=10000");
      console.log("\n쉐어링크 어드민 카탈로그를 수집하는 중...");
      const catalog = await crawlCatalog(page);
      assertCatalogHealthy(catalog);
      const created = await runTossOnly(config, page, catalog, products, Number.isFinite(n) && n > 0 ? n : TOSS_ONLY_PER_RUN);
      printRunSummary("toss-only", null, created, 0);
      return;
    }

    if (crawlTest) {
      console.log("\n[카탈로그 수집 테스트]");
      const catalog = await crawlCatalog(page);
      console.log(`\n총 ${catalog.length}개. 샘플 5개:`);
      catalog.slice(0, 5).forEach((c) =>
        console.log(
          `  · ${c.title} — ${c.price?.toLocaleString("ko-KR")}원` +
            (c.rating ? ` ⭐${c.rating}(${c.ratingCount})` : "") +
            ` [${c.pageName}]`
        )
      );
      return;
    }

    if (matchOnly) {
      // 매칭·역매칭·가격갱신만 실행 (블로그 발행·텔레그램 발송 없음).
      // 하루 중 여러 번 돌려 가격비교 상품을 늘리는 용도.
      let config;
      let r = null;
      let created = 0;
      let updated = 0;
      try {
        if (loginError) throw loginError;
        config = JSON.parse(readFileSync(CONFIG_PATH, "utf8"));
        r = await runMatch(config, page, { auto: true });
        if (r) {
          created = await runDiscover(config, page, r.catalog, r.products, DISCOVER_PER_RUN);
          updated = await runPriceRefresh(config, r.catalog, r.products);
          updated += await runCoupangRecheck(config, r.products);
        }
      } catch (e) {
        console.log(`[토스 단계 실패] ${String(e.message || e).split("\n")[0]} — 쿠팡 가격 재확인은 계속 진행`);
        await recheckAfterTossFailure();
        throw e; // exit 1·만료 알림·[요약] 실패 기록은 그대로
      }
      printRunSummary("match-only", r, created, updated);
      if (r) await siteApi(config, "POST", "/api/admin/heartbeat", { job: "toss-local" }).catch((e) =>
        console.log(`[도장] 실패: ${e.message}`)
      );
      console.log("[매칭 전용 실행] 완료\n");
      return;
    }

    if (auto) {
      // 완전 자동: ① 기존 쿠팡 상품 매칭 → ② 토스 인기상품 쿠팡 역매칭 신규 등록
      const config = JSON.parse(readFileSync(CONFIG_PATH, "utf8"));
      // 토스 단계가 (세션 만료 등으로) 죽어도 블로그 발행·텔레그램 브리핑은 서버 DB만
      // 읽으므로 그대로 돌린다. 전에는 세션이 죽은 날 아침·저녁 브리핑이 모두 끊겼다.
      let r = null;
      let created = 0;
      let updated = 0;
      let tossError = null;
      try {
        if (loginError) throw loginError;
        r = await runMatch(config, page, { auto: true });
        if (r) {
          created = await runDiscover(config, page, r.catalog, r.products, DISCOVER_PER_RUN);
          created += await runTossOnly(config, page, r.catalog, r.products);
          updated = await runPriceRefresh(config, r.catalog, r.products);
          updated += await runCoupangRecheck(config, r.products);
        }
      } catch (e) {
        tossError = e;
        console.log(`[토스 단계 실패] ${String(e.message || e).split("\n")[0]} — 쿠팡 재확인·블로그·알림은 계속 진행`);
        await recheckAfterTossFailure(); // 블로그·브리핑이 새 가격을 읽도록 먼저
      }
      // 그날 데이터로 블로그 리포트 자동 발행 (하루 1개, 이미 있으면 건너뜀)
      try {
        const b = await siteApi(config, "GET", "/api/cron/blogpost");
        console.log(`[블로그] ${b.message}`);
      } catch (e) {
        console.log(`[블로그] 발행 실패: ${e.message}`);
      }
      // 텔레그램 다이제스트 + 역대최저가 푸시 (저녁 회차는 바뀐 것만, 없으면 발송 안 함)
      try {
        const n = await siteApi(config, "GET", `/api/cron/notify?slot=${notifySlot()}`);
        console.log(`[알림] ${n.message}`);
      } catch (e) {
        console.log(`[알림] 실패: ${e.message}`);
      }
      if (tossError) throw tossError; // exit 1 유지 — 스케줄러·[요약]에 실패로 남긴다
      printRunSummary("auto", r, created, updated);
      if (r) await siteApi(config, "POST", "/api/admin/heartbeat", { job: "toss-local" }).catch((e) =>
        console.log(`[도장] 실패: ${e.message}`)
      );
      console.log("[자동 실행] 완료\n");
      return;
    }

    const config = await loadConfig();
    const mode = (
      await rl.question(
        "\n모드 선택 — 1) 쿠팡 상품과 매칭해 토스 가격비교 링크 붙이기(기본)  2) 카탈로그에서 신규 등록: "
      )
    ).trim();
    if (mode === "2") await runImport(config, page);
    else await runMatch(config, page);
  } finally {
    // context.close()가 간혹 응답 없는 크로미움 프로세스 때문에 무한 대기하는 경우가 있어
    // 타임아웃을 두고 강제로 넘어간다 (실제 사고: 9:30 회차가 5시간 동안 좀비 프로세스로 남아
    // 다음 회차의 로그 파일 append를 막아 13:30 회차가 통째로 실패함).
    await Promise.race([
      context.close().catch(() => {}),
      new Promise((resolve) => setTimeout(resolve, 15000)),
    ]);
    // close가 실패했으면 크로미움이 고아로 남아 상속받은 로그 파일 핸들을 계속 잡는다
    // (실제 사고: 17:30 회차의 고아 크로미움이 21:30 회차의 로그 append를 막아 실패).
    // .toss-profile을 쓰는 프로세스만 정리하므로 사용자의 실제 크롬은 건드리지 않는다.
    spawnSync("powershell.exe", [
      "-NoProfile",
      "-Command",
      "Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like '*.toss-profile*' -and $_.ProcessId -ne $PID } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }",
    ], { timeout: 20000 });
    rl.close(); // 대화형에서 물어봤다면 stdin을 놓아준다
  }
  process.exit(0);
}

// 실패 회차에서 곧장 process.exit 하면 플레이라이트 연결 핸들이 닫히는 중이라 윈도우 Node 가
// "Assertion failed: !(handle->flags & UV_HANDLE_CLOSING)" 로 죽으며 로그를 어지럽혔다(2026-11-14 확인).
// 종료 코드만 정해 두고 스스로 끝나게 하되, 잔류 핸들이 있으면 3초 뒤 강제 종료한다.
function finish(code) {
  process.exitCode = code;
  setTimeout(() => process.exit(code), 3000).unref();
}

// --auto·--match-only·--crawl-test는 try 블록 안에서 return하므로 main() 말미의
// process.exit(0)에 도달하지 않는다. 어느 경로로 끝나든 여기서 명시적으로 끝낸다.
main().then(
  () => process.exit(0),
  async (e) => {
    console.error("오류:", e.message || e);
    const mode = runMode();
    // 세션 만료 계열(로그인 안 됨·카탈로그 0개·총계 못 읽음)은 텔레그램으로 최초 1회 알림
    if (e?.sessionExpired && mode !== "interactive") {
      await alertLoginExpired(e.message);
    }
    // 실패도 [요약] 한 줄로 — grep "\[요약\]" 하나로 성공률·실패 사유를 볼 수 있게
    const reason = String(e?.message || e).split("\n")[0].slice(0, 80);
    printRunSummary(mode, null, 0, failedRunUpdated, `실패(${reason})`);
    finish(1);
  }
);
