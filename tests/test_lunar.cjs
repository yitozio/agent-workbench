const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");

const lunarDate = vm.runInThisContext(fs.readFileSync("web/static/lunar.js", "utf8") + "\n lunarDate");
const check = (day, full, label, festival = "") => assert.deepEqual({...lunarDate(day)}, {full, festival, label}, day);

check("2026-02-16", "腊月廿九", "除夕", "除夕");
check("2024-02-09", "腊月三十", "除夕", "除夕");
check("2026-02-17", "正月初一", "春节", "春节");
check("2026-03-03", "正月十五", "元宵", "元宵");
check("2026-06-19", "五月初五", "端午", "端午");
check("2026-08-19", "七月初七", "七夕", "七夕");
check("2026-08-27", "七月十五", "中元", "中元");
check("2026-09-25", "八月十五", "中秋", "中秋");
check("2026-10-18", "九月初九", "重阳", "重阳");
check("2026-01-26", "腊月初八", "腊八", "腊八");
check("2026-12-02", "十月廿四", "廿四");
check("2026-12-03", "十月廿五", "廿五");
check("2026-12-09", "冬月初一", "冬月");
check("2025-07-25", "闰六月初一", "闰六月");
check("2025-08-01", "闰六月初八", "初八");
check("2025-08-22", "闰六月廿九", "廿九");
check("2025-08-23", "七月初一", "七月");
check("2028-06-27", "闰五月初五", "初五");

// Every day for 12 years must continue the previous lunar day or start a month.
const names = "初一 初二 初三 初四 初五 初六 初七 初八 初九 初十 十一 十二 十三 十四 十五 十六 十七 十八 十九 二十 廿一 廿二 廿三 廿四 廿五 廿六 廿七 廿八 廿九 三十".split(" ");
let previous;
for (let time = Date.UTC(2020, 0, 1); time < Date.UTC(2032, 0, 1); time += 86400000) {
  const {full} = lunarDate(new Date(time).toISOString().slice(0, 10));
  const index = names.indexOf(full.slice(-2));
  assert.match(full, /^闰?(正|二|三|四|五|六|七|八|九|十|冬|腊)月/);
  assert(index === previous + 1 || index === 0 && previous >= 28 || previous === undefined, full);
  previous = index;
}
