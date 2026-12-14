import type { AppEntry } from "@castman/shared";

export const ALPHA_INDEX_LETTERS = [
  "A", "B", "C", "D", "E", "F", "G",
  "H", "I", "J", "K", "L", "M", "N",
  "O", "P", "Q", "R", "S", "T", "U",
  "V", "W", "X", "Y", "Z", "#",
] as const;

export interface AppLetterGroup {
  letter: string;
  apps: AppEntry[];
}

export interface AlphaIndexItemRect {
  letter: string;
  top: number;
  bottom: number;
}

/**
 * Picks the exact letter at pointer Y coordinate using the actual rendered
 * bounding rectangles of the `.alpha-item` elements, eliminating offset bugs
 * caused by container padding, flex centering, or height clamping.
 */
export function pickAlphaIndexLetter(
  clientY: number,
  items: ReadonlyArray<AlphaIndexItemRect>,
): string | null {
  if (items.length === 0) return null;
  if (clientY <= items[0].top) return items[0].letter;
  const last = items[items.length - 1];
  if (clientY >= last.bottom) return last.letter;

  let bestLetter = items[0].letter;
  let bestDist = Infinity;
  for (const item of items) {
    if (clientY >= item.top && clientY <= item.bottom) {
      return item.letter;
    }
    const center = (item.top + item.bottom) / 2;
    const dist = Math.abs(clientY - center);
    if (dist < bestDist) {
      bestDist = dist;
      bestLetter = item.letter;
    }
  }
  return bestLetter;
}

// ICU zh-CN Pinyin collation boundary characters for each Chinese initial letter
const PINYIN_BOUNDARIES: ReadonlyArray<readonly [string, string]> = [
  ["A", "阿"],
  ["B", "八"],
  ["C", "嚓"],
  ["D", "哒"],
  ["E", "妸"],
  ["F", "发"],
  ["G", "旮"],
  ["H", "哈"],
  ["J", "讥"],
  ["K", "咔"],
  ["L", "垃"],
  ["M", "妈"],
  ["N", "拿"],
  ["O", "噢"],
  ["P", "啪"],
  ["Q", "七"],
  ["R", "然"],
  ["S", "撒"],
  ["T", "他"],
  ["W", "挖"],
  ["X", "夕"],
  ["Y", "压"],
  ["Z", "匝"],
];

const pinyinCollator = new Intl.Collator("zh-CN-u-co-pinyin", {
  sensitivity: "base",
  numeric: true,
});

const asciiCollator = new Intl.Collator("en", {
  sensitivity: "base",
  numeric: true,
});

/**
 * Computes the A-Z (or '#') index letter for an app name:
 * - Latin/English names use their uppercase first letter.
 * - Chinese names use their Pinyin initial via ICU zh-CN Pinyin collation.
 * - Digits/symbols fall into '#'.
 */
export function getAppSortLetter(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) return "#";
  const ch = trimmed.charAt(0);
  if (/[A-Za-z]/.test(ch)) {
    return ch.toUpperCase();
  }
  if (pinyinCollator.compare(ch, PINYIN_BOUNDARIES[0][1]) < 0) {
    return "#";
  }
  for (let i = PINYIN_BOUNDARIES.length - 1; i >= 0; i--) {
    if (pinyinCollator.compare(ch, PINYIN_BOUNDARIES[i][1]) >= 0) {
      return PINYIN_BOUNDARIES[i][0];
    }
  }
  return "#";
}

function isLatinStart(name: string): boolean {
  return /^[A-Za-z]/.test(name.trim());
}

/**
 * Groups apps into A -> Z -> '#' sections, sorted alphabetically within each section
 * (English by Latin order, Chinese by Pinyin order).
 */
export function groupAppsAlphabetically(apps: AppEntry[]): AppLetterGroup[] {
  const buckets = new Map<string, AppEntry[]>();
  for (const app of apps) {
    const letter = getAppSortLetter(app.name || app.packageName);
    const list = buckets.get(letter);
    if (list) {
      list.push(app);
    } else {
      buckets.set(letter, [app]);
    }
  }

  const groups: AppLetterGroup[] = [];
  for (const letter of ALPHA_INDEX_LETTERS) {
    const list = buckets.get(letter);
    if (!list || list.length === 0) continue;
    list.sort((a, b) => {
      const aName = a.name.trim();
      const bName = b.name.trim();
      const aLatin = isLatinStart(aName);
      const bLatin = isLatinStart(bName);
      if (aLatin && bLatin) {
        return asciiCollator.compare(aName, bName);
      }
      return pinyinCollator.compare(aName, bName);
    });
    groups.push({ letter, apps: list });
  }
  return groups;
}
