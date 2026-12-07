import type { Collector, SourceSeed } from "../collectors/types.ts";

/**
 * Fork 專屬自訂採集驅動（預留掛鉤）。
 *
 * 未來若需支援無原生 RSS 之站點（如 PTT Web），於此陣列註冊新 Collector，
 * 無須再修改上游 collectors/index.ts。
 */
export const CUSTOM_COLLECTORS: Collector[] = [];

/**
 * Fork 版控採集源（Fork Source）清單。
 *
 * 契約：
 * - 所有 ID 強制採用 `tw-*` 或 `custom-*` 前綴，永不與上游 SEEDS 撞名；
 * - Feed URL 嚴禁與上游 SEEDS 重複（由 tests/custom-sources.test.ts 守衛）；
 * - 執行時一律經過 egressGuard（SSRF 防護），介面僅可停用不可硬刪。
 */
export const CUSTOM_SEEDS: SourceSeed[] = [
  {
    id: "tw-briian",
    name: "重灌狂人 · 免費軟體與工具",
    kind: "rss",
    enabled: true,
    intervalSec: 3600,
    config: {
      kindHint: "info",
      categoryHint: "software",
      feeds: [
        {
          id: "tw-briian",
          url: "https://briian.com/feed",
          limit: 20,
          categoryHint: "software",
        },
      ],
    },
  },
  {
    id: "tw-mrmad",
    name: "瘋先生 · Apple 與軟體情報",
    kind: "rss",
    enabled: false,
    intervalSec: 3600,
    config: {
      kindHint: "info",
      categoryHint: "software",
      feeds: [
        {
          id: "tw-mrmad",
          url: "https://mrmad.com.tw/feed",
          limit: 20,
          categoryHint: "software",
        },
      ],
    },
  },
  {
    id: "tw-ithome",
    name: "iThome · 台灣 IT 與資安",
    kind: "rss",
    enabled: false,
    intervalSec: 3600,
    config: {
      kindHint: "news",
      categoryHint: "tech",
      feeds: [
        {
          id: "tw-ithome",
          url: "https://www.ithome.com.tw/rss",
          limit: 20,
          categoryHint: "tech",
        },
      ],
    },
  },
  {
    id: "tw-technews",
    name: "TechNews · 科技新報",
    kind: "rss",
    enabled: false,
    intervalSec: 3600,
    config: {
      kindHint: "news",
      categoryHint: "tech",
      feeds: [
        {
          id: "tw-technews",
          url: "https://technews.tw/feed/",
          limit: 20,
          categoryHint: "tech",
        },
      ],
    },
  },
];
