const assert = require("node:assert/strict");
const {readFileSync} = require("node:fs");
const {runInThisContext} = require("node:vm");

const source = readFileSync("web/static/app.js", "utf8");
const {historySuggestions, historyDraft, itemDraft} = runInThisContext(
  source.slice(source.indexOf("function historySuggestions"), source.indexOf("async function copyEvent")) +
  "\n({historySuggestions, historyDraft, itemDraft})"
);

const event = {kind: "event", title: "Weekly review", start_at: "2026-11-01T22:30:00",
  end_at: "2026-11-02T00:00:00", location: "Room A", notes: "Agenda", categories: ["Work"],
  container_id: "calendar", all_day: false, remote_id: "remote", local_id: "local",
  is_readonly: true, series_master_id: "series", reminder_id: "reminder"};
const latest = {...event, title: "WEEKLY REVIEW", remote_modified: "2026-11-04T00:00:00Z"};
const removed = {...latest, title: "Weekly removed", sync_state: "deleted"};
const todo = {kind: "todo", title: "Weekly follow-up", due_date: "2026-11-09",
  container_id: "list", notes: "Follow up", importance: "high", status: "completed"};
assert.deepEqual(historySuggestions([event, latest, removed, todo], "event", "weekly"), [latest]);
assert.deepEqual(historySuggestions([event, latest, removed, todo], "todo", " follow "), [todo]);
assert.deepEqual(historySuggestions([latest], "event", " "), []);
assert.equal(historySuggestions(Array.from({length: 8}, (_, i) => ({...event, title: "Weekly " + i})),
  "event", "weekly").length, 6);
assert.deepEqual(itemDraft(event), {kind: "event", title: event.title, start_at: event.start_at,
  end_at: event.end_at, location: event.location, notes: event.notes, categories: ["Work"],
  container_id: "calendar", all_day: false});
assert.notEqual(itemDraft(event).categories, event.categories);
assert.equal(historyDraft(event, "2026-12-03T23:30").start_at, "2026-12-03T23:30");
assert.equal(historyDraft(event, "2026-12-03T23:30").end_at, "2026-12-04T01:00");
const allDay = {...event, all_day: true, start_at: "2026-11-01T00:00:00", end_at: "2026-11-03T00:00:00"};
assert.equal(historyDraft(allDay, "2026-12-03T23:30").start_at, "2026-12-03T00:00");
assert.equal(historyDraft(allDay, "2026-12-03T23:30").end_at, "2026-12-05T00:00");
assert.deepEqual(historyDraft(todo), {kind: "todo", title: todo.title, container_id: "list",
  notes: todo.notes, categories: [], importance: "high"});
console.log("History suggestions, prefill and clean copy draft passed");
