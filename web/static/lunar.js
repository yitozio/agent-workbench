"use strict";

const lunarFormat = new Intl.DateTimeFormat("zh-CN-u-ca-chinese", {
  timeZone: "UTC", year: "numeric", month: "long", day: "numeric",
});
const lunarMonthNames = {"一月": "正月", "十一月": "冬月", "十二月": "腊月"};
const lunarFestivals = {
  "正月初一": "春节", "正月十五": "元宵", "五月初五": "端午", "七月初七": "七夕",
  "七月十五": "中元", "八月十五": "中秋", "九月初九": "重阳", "腊月初八": "腊八",
};

function lunarDayName(number) {
  if (number === 10) return "初十";
  if (number === 20) return "二十";
  if (number === 30) return "三十";
  return ["初", "十", "廿"][Math.floor(number / 10)] + "一二三四五六七八九"[number % 10 - 1];
}

function lunarMonthDay(date) {
  const parts = Object.fromEntries(lunarFormat.formatToParts(date).map(part => [part.type, part.value]));
  const leap = parts.month.startsWith("闰") ? "闰" : "";
  const name = parts.month.slice(leap.length);
  return {month: leap + (lunarMonthNames[name] || name), day: lunarDayName(Number.parseInt(parts.day, 10))};
}

// day is an ISO date such as "2026-12-02". label is the short text shown next to the day number.
function lunarDate(day) {
  const date = new Date(day + "T00:00:00Z");
  const {month, day: name} = lunarMonthDay(date);
  const full = month + name;
  // The last lunar month has 29 or 30 days, so New Year's Eve is the day before the first day.
  const next = lunarMonthDay(new Date(date.getTime() + 86400000));
  const festival = next.month === "正月" && next.day === "初一" ? "除夕" : lunarFestivals[full] || "";
  return {full, festival, label: festival || (name === "初一" ? month : name)};
}
