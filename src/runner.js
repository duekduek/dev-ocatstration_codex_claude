// 웹에서 기획 담당을 실행/대화하는 실행기
// - Codex: codex exec --json (+ resume <thread_id>)
// - Claude: claude -p --output-format stream-json (+ --resume <session_id>)
// 턴이 끝나면: [완료] → 종료, [질문] → 사용자 답변 대기, 그 외 → 자동으로 "계속 진행"
const fs = require("fs");
const path = require("path");
const { spawn, spawnSync } = require("child_process");
const fallback = require("./fallback");
const { devCmd } = require("./templates");

const MAX_EVENTS = 600;
const runs = new Map(); // dir → state

const devDir = (dir) => { const d = path.join(dir, ".devagent"); fs.mkdirSync(d, { recursive: true }); return d; };
const readJson = (f, def) => { try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch { return def; } };
const slug = (s) => String(s).toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "") || "project";
const trim = (s, n = 4000) => { s = String(s ?? ""); return s.length > n ? s.slice(0, n) + "…" : s; };

const keyOf = (dir) => { const r = path.resolve(dir); return process.platform === "win32" ? r.toLowerCase() : r; };
function state(dir) {
  const key = keyOf(dir);
  if (!runs.has(key)) {
    const sess = readJson(path.join(devDir(dir), "session.json"), {});
    const st = { dir, status: "idle", proc: null, seq: 0, events: [], queue: [], continues: 0, session: sess, lastMessage: "", error: null, startedAt: null, current: null, usage: readJson(path.join(devDir(dir), "usage.json"), {}) };
    // 이전 기록 일부 불러오기
    const log = path.join(devDir(dir), "activity.jsonl");
    if (fs.existsSync(log)) {
      const lines = fs.readFileSync(log, "utf8").trim().split("\n").slice(-200);
      for (const l of lines) { try { const e = JSON.parse(l); e.seq = ++st.seq; st.events.push(e); } catch {} }
    }
    runs.set(key, st);
  }
  return runs.get(key);
}

// ---------- 소요시간·토큰 집계 (.devagent/stats.json) ----------
const ROLE_KO = { planner: "기획", developer: "개발" };
const blankTot = () => ({ ms: 0, in: 0, out: 0, cached: 0, n: 0 });
function loadStats(st) {
  if (!st.stats) { const s = readJson(path.join(devDir(st.dir), "stats.json"), {}); st.stats = { planner: { ...blankTot(), ...s.planner }, developer: { ...blankTot(), ...s.developer }, since: s.since || Date.now() }; }
  return st.stats;
}
const saveStats = (st) => { try { fs.writeFileSync(path.join(devDir(st.dir), "stats.json"), JSON.stringify(st.stats)); } catch {} };
// 토큰 사용 보고: Claude result.usage / Codex turn.completed.usage
// Codex turn.completed.usage는 대화(thread) 누적값 → 같은 thread의 직전 값을 빼서 이번 턴 양만 센다
function codexDelta(st, threadId, u) {
  if (!threadId || !st) return u;
  const f = path.join(devDir(st.dir), "codex-cum.json"), cum = readJson(f, {}), p = cum[threadId];
  const now = { i: u.input_tokens || 0, c: u.cached_input_tokens || 0, o: u.output_tokens || 0 };
  cum[threadId] = { ...now, at: Date.now() };
  const ids = Object.keys(cum).sort((a, b) => cum[b].at - cum[a].at).slice(0, 200); // 오래된 thread 정리
  try { fs.writeFileSync(f, JSON.stringify(Object.fromEntries(ids.map((k) => [k, cum[k]])))); } catch {}
  if (!p && threadId === st.resumedThread) return { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0 };
  if (!p || now.i < p.i) return u;
  return { input_tokens: now.i - p.i, cached_input_tokens: Math.max(0, now.c - p.c), output_tokens: Math.max(0, now.o - p.o) };
}
function addTokens(cur, u, tool, st, threadId) {
  if (!cur || !u) return;
  if (tool === "codex") { u = codexDelta(st, threadId, u); const c = u.cached_input_tokens || 0; cur.in += Math.max(0, (u.input_tokens || 0) - c); cur.cached += c; }
  else { cur.in += (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0); cur.cached += u.cache_read_input_tokens || 0; }
  cur.out += u.output_tokens || 0; cur.counted = true;
}
const sessStart = (tool) => ({ t0: Date.now(), tool, in: 0, out: 0, cached: 0 });
function sessEnd(st, src, cur, ms, note) {
  if (!cur) return;
  ms = ms || Date.now() - cur.t0;
  const tot = loadStats(st)[src];
  tot.ms += ms; tot.in += cur.in; tot.out += cur.out; tot.cached += cur.cached; tot.n++;
  saveStats(st);
  push(st, { src, kind: "session", tool: cur.tool, ms, in: cur.in, out: cur.out, cached: cur.cached, counted: !!cur.counted, note, text: `${ROLE_KO[src]} 세션 종료` });
  if (cur.counted) try { tokenWatch(st, src, cur, ms); } catch {}
}

// ---------- 토큰 급증 감시 ----------
// 비용 환산: 새 입력(캐시 쓰기 포함) 1, 캐시 읽기 0.1, 출력 5
const weigh = (x) => Math.round(x.in + x.cached * 0.1 + x.out * 5);
const SPIKE_X = 3, SPIKE_MIN = 300000, HIST = 40;
function spikeCauses(st, src, cur, ms) {
  const c = [];
  const fresh = cur.in / Math.max(1, cur.in + cur.cached);
  if (src === "planner" && cur.idleMin != null && cur.idleMin >= 5 && fresh > 0.3) c.push(`${cur.idleMin}분 쉬다 재개 — 캐시가 사라져 맥락을 다시 올림`);
  else if (fresh > 0.5 && cur.in > 100000) c.push("캐시를 거의 못 씀(새 대화 시작·맥락 변경)");
  const ctx = src === "planner" ? st.ctxNow || loadCtx(st).tokens || 0 : 0;
  if (ctx >= 200000) c.push(`기획 대화 맥락이 큼(약 ${man(ctx)} 토큰)`);
  if (ms > 30 * 60000) c.push(`오래 돎(${Math.round(ms / 60000)}분) — 호출 횟수가 많음`);
  if (cur.out * 5 > weigh(cur) * 0.4) c.push("출력이 많음(긴 코드·문서 작성)");
  if (!c.length && cur.cached > 5000000) c.push("호출 횟수가 많음(테스트·빌드 로그 반복 확인, 재시도 등)");
  return c.length ? c : ["원인 추정 불가 — 세션 로그 확인 필요"];
}
function tokenWatch(st, src, cur, ms) {
  const w = weigh(cur), stats = loadStats(st);
  const hist = (stats.hist ||= {})[src] ||= [];
  const sorted = [...hist].sort((a, b) => a - b), med = sorted[sorted.length >> 1] || 0;
  const spike = hist.length >= 5 && w >= SPIKE_MIN && w >= med * SPIKE_X;
  hist.push(w); if (hist.length > HIST) hist.splice(0, hist.length - HIST);
  saveStats(st);
  const rec = { ts: Date.now(), src, tool: cur.tool, min: Math.round(ms / 60000), in: cur.in, cached: cur.cached, out: cur.out, w, med, spike };
  if (spike) {
    rec.causes = spikeCauses(st, src, cur, ms);
    push(st, { src: "system", kind: "system", text: `⚠ 토큰 급증: ${ROLE_KO[src]} 턴 환산 약 ${man(w)} (최근 중간값의 ${Math.round(w / Math.max(1, med))}배) · ${rec.causes.join(" / ")}` });
  }
  const f = path.join(devDir(st.dir), "token-log.jsonl");
  try { fs.appendFileSync(f, JSON.stringify(rec) + "\n"); } catch {}
  tokenReport(st, f);
}
// 오늘(로컬 날짜) 기준 요약 보고서 .devagent/token-report.md
function tokenReport(st, f) {
  const day = new Date().toDateString();
  let rows = [];
  try { rows = fs.readFileSync(f, "utf8").trim().split("\n").slice(-2000).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter((r) => r && new Date(r.ts).toDateString() === day); } catch { return; }
  const sum = (a, k) => a.reduce((s, r) => s + (r[k] || 0), 0);
  const by = (s) => rows.filter((r) => r.src === s);
  const line = (r) => `| ${new Date(r.ts).toTimeString().slice(0, 5)} | ${ROLE_KO[r.src]} | ${r.tool} | ${r.min}분 | ${man(r.w)} | ${r.spike ? "⚠ " : ""}${(r.causes || []).join(" / ")} |`;
  const md = [`# 토큰 사용 보고 (${new Date().toLocaleDateString("ko-KR")})`, "",
    "환산 = 새 입력 + 캐시 읽기×0.1 + 출력×5 (실제 사용량 비중에 가깝게 맞춘 값)", "",
    `- 전체 턴 ${rows.length}개 · 환산 합계 약 ${man(sum(rows, "w"))} · 급증 ${rows.filter((r) => r.spike).length}회`,
    ...["planner", "developer"].map((s) => `- ${ROLE_KO[s]}: ${by(s).length}턴 · 환산 약 ${man(sum(by(s), "w"))}`), "",
    "## 큰 턴 상위 10", "", "| 시각 | 담당 | 도구 | 시간 | 환산 | 급증·원인 |", "|---|---|---|---|---|---|",
    ...[...rows].sort((a, b) => b.w - a.w).slice(0, 10).map(line), ""].join("\n");
  try { fs.writeFileSync(path.join(devDir(st.dir), "token-report.md"), md); } catch {}
}
// 개발 담당 세션 추적 (dev.jsonl): 시작/끝
// 병렬 개발 담당은 로그 파일마다 작업자(worker) 하나로 따로 센다
function devTrack(st, j) {
  st.devTool = /^(system|assistant|user|result|rate_limit_event|stream_event)$/.test(j.type) ? "claude" : "codex";
  const name = st.devWorker || "개발";
  st.workers = st.workers || {};
  const w = st.workers[name] = st.workers[name] || { name, tool: st.devTool, busy: false, t0: 0, last: 0, n: 0 };
  // 도구는 파일 이름(claude-/codex-) 또는 처음 본 시작 줄로 정하고 바꾸지 않는다 (중간의 낯선 줄 하나로 바뀌지 않게)
  const byName = /^(claude|codex)[-_]/.exec(name);
  if (byName) w.tool = byName[1];
  else if (j.type === "system" || j.type === "thread.started") w.tool = st.devTool;
  st.devTool = w.tool;
  if (j.type === "thread.started") { st.devThread = j.thread_id; w.thread = j.thread_id; }
  if (j.type === "system" && j.session_id) w.thread = j.session_id;
  const startEv = (j.type === "system" && j.subtype === "init") || j.type === "turn.started";
  const endEv = j.type === "result" || j.type === "turn.completed" || j.type === "turn.failed";
  if (st.replaying) { if (!endEv) w.busy = true; if (endEv) { w.busy = false; w.n++; w.result = j.type === "turn.failed" || j.is_error ? "오류" : "완료"; } return; }
  st.devLast = w.last = Date.now();
  const tool = j.type === "system" || j.type === "result" ? "claude" : "codex";
  if (startEv && !w.cur) { w.cur = sessStart(tool); w.t0 = Date.now(); }
  if (startEv) w.busy = true;
  if (endEv) {
    if (!w.cur) w.cur = sessStart(tool);
    addTokens(w.cur, j.usage, tool, st, w.thread || st.devThread);
    const err = j.type === "turn.failed" || j.is_error;
    sessEnd(st, "developer", w.cur, j.duration_ms, err ? "오류" : null);
    w.cur = null; w.busy = false; w.n++; w.result = err ? "오류" : "완료";
  }
  devSync(st);
}
// 작업자 중 하나라도 일하면 개발 중으로 본다
function devSync(st) {
  const ws = Object.values(st.workers || {});
  st.devBusy = ws.some((w) => w.busy);
  const cur = ws.filter((w) => w.cur).sort((a, b) => a.cur.t0 - b.cur.t0)[0];
  st.devCur = cur ? cur.cur : null;
}

// ---------- 사용자 질의 / 답변 (.devagent/qa.json) ----------
// 답을 턴 끝까지 미루지 않게, 개발 지시 등 다른 일보다 먼저 [답변]을 쓰라고 메시지 앞에 붙인다
const QA_PRE = "[사용자 질의] 개발 지시나 다른 명령을 실행하기 전에, 아래 메시지에 대한 답(또는 어떻게 반영할지)을 `[답변]`으로 시작하는 메시지 하나로 사용자에게 먼저 짧게 써라. 그 메시지를 쓴 다음에 하던 작업을 이어가.\n\n";
const qaFile = (st) => path.join(devDir(st.dir), "qa.json");
// 파일을 밖에서 고친 경우(지난 기록 옮기기 등)도 반영되도록 수정 시각이 바뀌면 다시 읽는다
const mtimeOf = (f) => { try { return fs.statSync(f).mtimeMs; } catch { return 0; } };
function loadQa(st) {
  const m = mtimeOf(qaFile(st));
  if (!st.qa || m !== st.qaMtime) { st.qa = readJson(qaFile(st), []); st.qaMtime = m; }
  return st.qa;
}
const saveQa = (st) => { try { fs.writeFileSync(qaFile(st), JSON.stringify(st.qa.slice(-200))); st.qaMtime = mtimeOf(qaFile(st)); } catch {} };
function qaAdd(st, text, queued) {
  const e = { id: Date.now() + "-" + Math.random().toString(36).slice(2, 6), q: text, ts: Date.now(), status: queued ? "queued" : "asked" };
  loadQa(st).push(e); if (!queued) st.qaActive = e.id; saveQa(st); return e;
}
// 대기열에 있던 질의를 이번 턴으로 전달
function qaDeliver(st) {
  const e = loadQa(st).find((x) => x.status === "queued");
  if (e) { e.status = "asked"; e.askedAt = Date.now(); st.qaActive = e.id; saveQa(st); }
}
function qaAnswer(st, text, how) {
  const e = st.qaActive && loadQa(st).find((x) => x.id === st.qaActive);
  st.qaActive = null;
  if (!e) return;
  e.status = "answered"; e.answer = String(text || "").trim() || "(답변 없음)"; e.answeredAt = Date.now(); if (how) e.how = how;
  saveQa(st);
  push(st, { src: "system", kind: "qa-answer", id: e.id, text: "질의에 대한 답변이 도착했습니다 (질의 탭)" });
}

function push(st, ev) {
  if (ev.src === "planner" && ev.kind === "command" && ev.status === "running") devToolCheck(st, ev.text);
  // 질의에 대한 [답변] 메시지는 진행 피드가 아니라 질의 탭으로 보낸다
  if (st.qaActive && ev.src === "planner" && ev.kind === "message" && !ev.sub && /\[답변\]/.test(ev.text || "")) {
    return qaAnswer(st, ev.text.slice(ev.text.indexOf("[답변]") + 4));
  }
  // 실제로 말한 도구를 표시 (한도로 임시 전환된 경우 설정과 다를 수 있다)
  if (!ev.tool && ev.src === "planner") ev.tool = st.planCur?.tool || st.applied?.planner;
  else if (!ev.tool && ev.src === "developer") ev.tool = st.devTool;
  if (ev.src === "developer" && st.devWorker && !ev.worker) ev.worker = st.devWorker;
  const wk = ev.src === "developer" && ev.worker && st.workers && st.workers[ev.worker];
  if (wk && ["command", "file", "reading", "subagent", "message"].includes(ev.kind)) wk.doing = { kind: ev.kind, text: trim(ev.text || ev.path || "", 160), ts: ev.ts || Date.now() };
  // 지난 기록을 다시 읽을 때는 지금 시각이 아니라 그 로그 파일의 마지막 수정 시각을 붙인다
  ev.ts = ev.ts || (st.replaying && st.replayTs) || Date.now();
  ev.seq = ++st.seq;
  st.events.push(ev);
  if (st.events.length > MAX_EVENTS) st.events.splice(0, st.events.length - MAX_EVENTS);
  try { const { seq, ...rest } = ev; fs.appendFileSync(path.join(devDir(st.dir), "activity.jsonl"), JSON.stringify(rest) + "\n"); } catch {}
  if (["command", "file", "reading", "subagent"].includes(ev.kind)) st.current = { src: ev.src, kind: ev.kind, text: ev.text, path: ev.path, ts: ev.ts };
}

// 사용량은 계정 단위라 모든 프로젝트가 공유하도록 ~/.devagent/usage.json 에 저장
const GLOBAL_USAGE = path.join(require("os").homedir(), ".devagent", "usage.json");
function saveUsage(st, tool, five, week) {
  st.usage[tool] = { five, week, at: Date.now() };
  try { fs.mkdirSync(path.dirname(GLOBAL_USAGE), { recursive: true }); const g = readJson(GLOBAL_USAGE, {}); g[tool] = st.usage[tool]; fs.writeFileSync(GLOBAL_USAGE, JSON.stringify(g)); } catch {}
}

// ---------- 이벤트 정규화 ----------
function fromCodex(st, src, j) {
  const it = j.item || {};
  if (j.type === "thread.started" && src === "planner") { setSession(st, "codex", j.thread_id); return; }
  if (j.type === "turn.failed" || j.type === "error") {
    const text = j.error?.message || j.message || JSON.stringify(j);
    limitCheck(st, src, "codex", text);
    return push(st, { src, kind: "error", text: trim(text) });
  }
  if (!j.type || !j.type.startsWith("item.")) return;
  const done = j.type === "item.completed";
  switch (it.type) {
    case "agent_message": if (done) { if (src === "planner") st.lastMessage = it.text || ""; push(st, { src, kind: "message", text: trim(it.text) }); } break;
    case "reasoning": if (done && it.text) push(st, { src, kind: "thinking", text: trim(it.text, 600) }); break;
    case "command_execution":
      if (j.type === "item.started") push(st, { src, kind: "command", text: trim(it.command, 400), status: "running" });
      else if (done) push(st, { src, kind: "command-done", text: trim(it.command, 400), status: it.exit_code === 0 ? "ok" : "fail", output: trim(it.aggregated_output, 1500) });
      break;
    case "file_change": if (done) for (const c of it.changes || []) push(st, { src, kind: "file", path: c.path, text: `${c.kind || "update"} ${c.path}` }); break;
    case "todo_list": if (it.items) push(st, { src, kind: "todo", items: it.items.map((x) => ({ text: x.text, done: !!x.completed })) }); break;
    case "web_search": if (done) push(st, { src, kind: "command", text: `웹 검색: ${it.query || ""}` }); break;
    case "error": limitCheck(st, src, "codex", it.message); push(st, { src, kind: "error", text: trim(it.message) }); break;
  }
}
function fromClaude(st, src, j) {
  if (j.type === "system" && j.subtype === "init" && src === "planner") { setSession(st, "claude", j.session_id); return; }
  if (j.type === "rate_limit_event") {
    const info = j.rate_limit_info || {}, w = info.unifiedWindows || {};
    const conv = (x) => x ? { used: Math.round((x.utilization ?? 0) * 100), resetsAt: x.resetsAt ? x.resetsAt * 1000 : null } : null;
    if (info.status === "rejected") limitCheck(st, src, "claude", "rate limit rejected", info.resetsAt ? info.resetsAt * 1000 : null);
    else if (info.status && src !== "probe" && !st.replaying && fallback.exhaustedUntil("claude")) fallback.clear("claude"); // 실제 요청이 통과 → 한도 풀림
    return saveUsage(st, "claude", conv(w.five_hour), conv(w.seven_day));
  }
  if (j.type === "assistant") {
    // 맥락 크기: 기획 담당 본 대화(하위 에이전트 제외)의 마지막 호출 입력량
    const u = j.message?.usage;
    if (src === "planner" && !j.parent_tool_use_id && u && !st.replaying) st.ctxNow = (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0);
    for (const c of j.message?.content || []) {
      if (c.type === "text" && c.text?.trim()) { if (src === "planner" && !j.parent_tool_use_id) st.lastMessage = c.text; push(st, { src, kind: "message", text: trim(c.text), sub: !!j.parent_tool_use_id }); }
      else if (c.type === "thinking" && c.thinking) push(st, { src, kind: "thinking", text: trim(c.thinking, 600) });
      else if (c.type === "tool_use") {
        const i = c.input || {};
        if (["Edit", "Write", "MultiEdit", "NotebookEdit"].includes(c.name)) push(st, { src, kind: "file", path: i.file_path || i.notebook_path, text: `${c.name} ${i.file_path || ""}` });
        else if (c.name === "Read") push(st, { src, kind: "reading", path: i.file_path, text: `읽기 ${i.file_path || ""}` });
        else if (c.name === "Bash") push(st, { src, kind: "command", text: trim(i.command, 400), status: "running" });
        else if (c.name === "Task" || c.name === "Agent") push(st, { src, kind: "subagent", text: `서브 에이전트: ${trim(i.description || i.prompt, 200)}` });
        else if (c.name === "TodoWrite" && Array.isArray(i.todos)) push(st, { src, kind: "todo", items: i.todos.map((t) => ({ text: t.content, done: t.status === "completed" })) });
        else push(st, { src, kind: "command", text: `${c.name} ${trim(JSON.stringify(i), 160)}` });
      }
    }
  }
  if (j.type === "result") { if (j.is_error) { limitCheck(st, src, "claude", j.result); push(st, { src, kind: "error", text: trim(j.result) }); } if (src === "planner" && j.result) st.lastMessage = j.result; }
}
// 한도 소진 메시지면 그 도구를 소진으로 기록하고, 기획 담당 쪽이면 이번 턴이 한도로 끝났다고 표시
function limitCheck(st, src, tool, text, until) {
  if (st.replaying || (!until && !fallback.isLimitText(text))) return;
  if (!until) until = tool === "codex"
    ? parseRetry(text, Date.now(), true) // 컨테이너는 UTC 시간대로 메시지를 쓴다
    : (readJson(GLOBAL_USAGE, {}).claude?.five?.resetsAt || st.usage.claude?.five?.resetsAt);
  const known = fallback.exhaustedUntil(tool);
  const x = fallback.markExhausted(tool, until, text);
  if (src === "planner") st.limitHit = tool;
  if (!known) push(st, { src: "system", kind: "system", text: `${tool === "claude" ? "Claude" : "Codex"} 사용량 한도 소진 (${src === "developer" ? "개발" : src === "planner" ? "기획" : "측정"} 중) · ${fallback.hhmm(x.until)}에 초기화 예상` });
}
function feed(st, src, tool, line) {
  line = line.trim();
  if (!line.startsWith("{")) return;
  let j; try { j = JSON.parse(line); } catch { return; }
  if (src === "developer") devTrack(st, j);
  else if (src === "planner") {
    if (j.type === "result") addTokens(st.planCur, j.usage, "claude");
    else if (j.type === "turn.completed") addTokens(st.planCur, j.usage, "codex", st, sessionFor(st, "codex"));
    // 기획 담당이 개발 명령을 실행하기 시작 → 개발 담당 작업 중으로 본다 (dev.jsonl 첫 줄이 나오기 전 틈)
    if (/dev\.jsonl/.test(line) && /"(command_execution|tool_use)"/.test(line) && /item\.started|"assistant"/.test(line)) { st.devBusy = true; st.devLast = Date.now(); }
  }
  (tool === "claude" || j.type === "assistant" || j.type === "system" || j.type === "rate_limit_event" || j.type === "result" ? fromClaude : fromCodex)(st, src, j);
}
function saveSession(st) { try { fs.writeFileSync(path.join(devDir(st.dir), "session.json"), JSON.stringify(st.session)); } catch {} }
// 도구별 세션을 따로 기억해 둔다: 한도로 도구를 바꿨다가 돌아오면 원래 대화를 이어간다
function setSession(st, tool, id) {
  const byTool = { ...(st.session?.byTool || {}) };
  if (st.session?.tool && st.session.id && !byTool[st.session.tool]) byTool[st.session.tool] = st.session.id;
  byTool[tool] = id;
  st.session = { tool, id, byTool };
  saveSession(st);
}
const sessionFor = (st, tool) => st.session?.byTool?.[tool] || (st.session?.tool === tool && st.session.id) || null;

// ---------- 개발 담당 로그(.devagent/dev.jsonl) 추적 ----------
// 기획이 병렬 작업자 로그를 다른 이름(.devagent/claude-phase118.jsonl 등)으로 남겨도 각각 작업자로 따라간다
const devOffsets = new Map(); // 로그 파일 경로 → 읽은 위치
const DEV_SKIP = /^(activity|session|stats|qa|ctx|token-log)\b/;
const DEV_RECENT = 3 * 3600e3;
const DEV_REPLAY = 30 * 60000;
const workerName = (f) => { const b = path.basename(f, ".jsonl"); return b === "dev" ? "개발" : b; };
function devFiles(st) {
  const d = devDir(st.dir);
  let names = []; try { names = fs.readdirSync(d).filter((n) => n.endsWith(".jsonl") && !DEV_SKIP.test(n)); } catch {}
  const now = Date.now();
  return names.map((n) => path.join(d, n)).filter((f) => devOffsets.has(f) || path.basename(f) === "dev.jsonl" || now - mtimeOf(f) < DEV_RECENT);
}
function pollDev(st) {
  const init = !st.devInit; st.devInit = true;
  for (const f of devFiles(st)) {
    st.devWorker = workerName(f);
    try { pollDevFile(st, f, init); } finally { st.devWorker = null; }
  }
  maybeInterrupt(st);
}
function pollDevFile(st, f, init) {
  if (!fs.existsSync(f)) return;
  const size = fs.statSync(f).size;
  let off = devOffsets.get(f);
  // devagent를 켤 때 이미 있던 파일은 지난 기록(마지막 200KB만 다시 읽음), 켠 뒤 새로 생긴 파일은 처음부터 새 작업
  const first = off === undefined && init;
  const main = path.basename(f) === "dev.jsonl";
  // 켤 때 30분 넘게 조용한 작업자 로그는 다시 읽지 않는다 (끝난 일로 보고 다음 줄부터만 따라감)
  if (first && !main && Date.now() - mtimeOf(f) > DEV_REPLAY) { devOffsets.set(f, size); return; }
  if (off === undefined) off = init ? Math.max(0, size - (main ? 200 : 40) * 1024) : 0;
  if (size < off) off = 0;
  if (size === off) { devOffsets.set(f, off); return; }
  const fd = fs.openSync(f, "r");
  const buf = Buffer.alloc(size - off);
  fs.readSync(fd, buf, 0, buf.length, off);
  fs.closeSync(fd);
  const text = buf.toString("utf8");
  const lastNl = text.lastIndexOf("\n");
  if (lastNl < 0) return;
  devOffsets.set(f, off + Buffer.byteLength(text.slice(0, lastNl + 1)));
  st.replaying = first; // 처음 읽는 지난 기록의 한도 메시지는 이미 지난 일이라 무시
  st.replayTs = first ? mtimeOf(f) : 0;
  try { for (const l of text.slice(0, lastNl).split("\n")) feed(st, "developer", null, l); } finally { st.replaying = false; }
  const w = st.workers && st.workers[st.devWorker];
  // 마지막 출력 시각은 파일 기준 (지난 기록을 다시 읽은 경우에도 맞게)
  if (w) { w.last = mtimeOf(f) || Date.now(); if (first) { w.t0 = 0; if (Date.now() - w.last > DEV_STALE) w.busy = false; devSync(st); } }
}

// 실행 중에 사용자 메시지가 들어오면: 개발 담당이 일하는 중이 아닐 때 기획 턴을 멈추고 바로 전달한다
// (기획 턴 하나가 개발 지시를 여러 번 포함해 한 시간 넘게 이어질 수 있어서 턴 끝까지 기다리면 너무 늦다)
const DEV_STALE = 15 * 60000;
function maybeInterrupt(st) {
  if (!st.proc || !st.queue.length || st.interrupting || st.stopping) return;
  // 끊고 전달하는 턴 자체는 다시 끊지 않는다 — 대기 메시지가 여러 개면 같은 메시지를 무한히 되돌려 보내는 루프가 된다
  if (st.delivering) return;
  if (st.cfg && st.cfg.interruptOnMessage === false) return;
  if (st.devBusy && Date.now() - (st.devLast || 0) < DEV_STALE) return;
  st.interrupting = true;
  push(st, { src: "system", kind: "system", text: "새 메시지를 바로 전달하려고 진행 중인 기획 턴을 잠시 멈춥니다 (답변 뒤 이어서 진행)" });
  spawnSync("docker", ["stop", "-t", "5", st.containerName], { encoding: "utf8" });
  try { st.proc.kill(); } catch {}
}
const INTERRUPT_NOTE = "[사용자 메시지] 진행 중이던 네 턴을 사용자 메시지 전달을 위해 중간에 끊었다. 먼저 아래 메시지에 답하거나 반영하고, 끊긴 작업은 git status와 docs/progress.json을 확인해 이어서 진행해.\n\n";

// ---------- 실행 ----------
const CONTINUE_MSG = "계속 진행해. 사용자에게 진행 여부를 묻지 말고 다음 단계로 바로 진행해. 꼭 사용자 결정이 필요할 때만 마지막 줄에 [질문]을 붙여 물어보고, 모든 phase가 끝나면 마지막 줄에 [완료]를 써.";

// ---------- 백그라운드 작업 ([대기: 이름]) ----------
// 기획 담당이 개발 세션·CI 대기·긴 시험을 턴 안에서 기다리면 그동안 호출마다 대화 전체를 다시 읽어 사용량이 크게 는다.
// 그래서 오래 걸리는 명령은 .devagent/jobs/<이름>.sh 로 맡기고 [대기: 이름]으로 턴을 끝내게 한다.
// devagent는 그 스크립트를 기획 컨테이너와 별개인 컨테이너에서 돌리고, 모두 끝나면 결과를 들고 기획을 다시 깨운다.
const JOB_RE = /\[대기:\s*([^\]]+)\]/;
const jobNames = (msg) => { const m = JOB_RE.exec(String(msg || "")); return m ? [...new Set(m[1].split(/[,\s]+/).filter((n) => /^[\w.-]{1,40}$/.test(n)))].slice(0, 8) : []; };
const jobsDir = (dir) => path.join(devDir(dir), "jobs");
const jobCname = (cfg, n) => `devagent-job-${slug(cfg.name)}-${n}`.toLowerCase().replace(/[^a-z0-9_.-]/g, "-");
const jobsPending = (st) => !!(st.jobs && Object.values(st.jobs.items).some((j) => !j.done));
const JOB_POLL = 15000;
function startJobs(dir, cfg, st, names) {
  const jd = jobsDir(dir), started = [], missing = [];
  for (const n of names) {
    if (st.jobs && st.jobs.items[n] && !st.jobs.items[n].done) continue; // 이미 기다리는 중
    if (!fs.existsSync(path.join(jd, n + ".sh"))) { missing.push(`${n}(.devagent/jobs/${n}.sh 없음)`); continue; }
    for (const ext of [".exit", ".out"]) try { fs.unlinkSync(path.join(jd, n + ext)); } catch {}
    const c = jobCname(cfg, n);
    spawnSync("docker", ["rm", "-f", c], { encoding: "utf8" });
    const wrap = `bash .devagent/jobs/${n}.sh > .devagent/jobs/${n}.out 2>&1; echo $? > .devagent/jobs/${n}.exit`;
    const r = spawnSync("docker", ["compose", "run", "-d", "--rm", "-T", "--name", c, "dev", "bash", "-lc", wrap], { cwd: dir, encoding: "utf8" });
    if (r.status !== 0) { missing.push(`${n}(실행 실패: ${(r.stderr || "").trim().split("\n").pop()})`); continue; }
    st.jobs = st.jobs || { items: {} };
    st.jobs.items[n] = { t0: Date.now(), done: false };
    started.push(n);
  }
  if (started.length) push(st, { src: "system", kind: "system", text: `백그라운드 작업 시작: ${started.join(", ")}` });
  return { started, missing };
}
function jobTail(dir, n, lines = 30, max = 2500) {
  let t = ""; try { t = fs.readFileSync(path.join(jobsDir(dir), n + ".out"), "utf8"); } catch {}
  t = t.trimEnd().split("\n").slice(-lines).join("\n");
  return t.length > max ? "…" + t.slice(-max) : t;
}
function jobReport(dir, items) {
  const now = Date.now();
  const parts = Object.entries(items).map(([n, j]) => {
    const min = Math.round(((j.t1 || now) - j.t0) / 60000);
    const head = j.done ? `- ${n}: 끝남 · 종료 코드 ${j.code} · ${min}분` : `- ${n}: ⏱ ${min}분째 실행 중 (시간 초과로 먼저 알림, 계속 돌고 있음)`;
    const tail = jobTail(dir, n);
    return `${head}\n  출력 마지막 부분 (전체: .devagent/jobs/${n}.out):\n\`\`\`\n${tail || "(출력 없음)"}\n\`\`\``;
  });
  return `[대기 결과] 맡긴 백그라운드 작업 결과다.\n${parts.join("\n")}\n\n결과를 확인하고 이어서 진행해. 다시 오래 걸리는 일은 .devagent/jobs/<이름>.sh 로 맡기고 [대기: 이름]으로 턴을 끝낸다.`;
}
function waitJobs(dir, cfg) {
  const st = state(dir);
  st.status = "jobs"; st.answerOnly = null;
  const names = Object.entries(st.jobs.items).filter(([, j]) => !j.done).map(([n]) => n);
  push(st, { src: "system", kind: "system", text: `백그라운드 작업 대기: ${names.join(", ")} — 끝나면 기획을 다시 깨웁니다 (그동안 기획은 쉼)` });
  clearInterval(st.jobTimer);
  const limit = (cfg.jobTimeoutMin || 120) * 60000;
  st.jobTimer = setInterval(() => {
    if (st.proc) return; // 사용자 메시지로 기획이 돌고 있으면 그 턴이 끝난 뒤 다시 판단
    if (!st.jobs) { clearInterval(st.jobTimer); st.jobTimer = null; return; }
    try { pollDev(st); } catch {}
    const items = st.jobs.items; let pending = 0, timedOut = false;
    for (const [n, j] of Object.entries(items)) {
      if (j.done) continue;
      const ex = path.join(jobsDir(dir), n + ".exit");
      if (fs.existsSync(ex)) { j.done = true; j.code = fs.readFileSync(ex, "utf8").trim() || "?"; j.t1 = Date.now(); continue; }
      const ps = spawnSync("docker", ["ps", "--filter", "name=^/" + jobCname(cfg, n) + "$", "--format", "{{.State}}"], { encoding: "utf8" });
      if (!(ps.stdout || "").trim() && Date.now() - j.t0 > 30000) { j.done = true; j.code = "알 수 없음(컨테이너가 사라짐)"; j.t1 = Date.now(); continue; }
      if (Date.now() - j.t0 > limit && !j.reported) { timedOut = true; j.reported = true; }
      pending++;
    }
    if (pending && !timedOut) return;
    clearInterval(st.jobTimer); st.jobTimer = null;
    const report = jobReport(dir, items);
    for (const [n, j] of Object.entries(items)) if (j.done) delete items[n];
    if (!Object.keys(items).length) st.jobs = null;
    if (st.status !== "jobs") { st.pendingNote = (st.pendingNote ? st.pendingNote + "\n\n" : "") + report; return; } // 중지·질문 대기 중이면 다음 턴에 붙인다
    st.continues = 0; // 기다린 작업의 결과로 이어가는 턴은 자동 계속 횟수에 넣지 않는다
    push(st, { src: "system", kind: "system", text: "백그라운드 작업 끝 — 결과를 들고 기획을 다시 깨웁니다" });
    safeTurn(dir, cfg, report, false);
  }, JOB_POLL);
}
function stopJobs(dir, st) {
  clearInterval(st.jobTimer); st.jobTimer = null;
  if (!st.jobs) return;
  const cfg = st.cfg || {};
  for (const n of Object.keys(st.jobs.items)) if (cfg.name) spawnSync("docker", ["rm", "-f", jobCname(cfg, n)], { encoding: "utf8" });
  st.jobs = null;
}

function buildArgs(cfg, st, prompt, build) {
  const p = cfg.planner;
  const name = `devagent-planner-${slug(cfg.name)}`;
  // 시작할 때는 --build: Dockerfile이 바뀌었으면 이미지를 다시 만든다(안 바뀌었으면 캐시로 바로 진행)
  const base = ["compose", "run", "--rm", "-T", ...(build ? ["--build"] : []), "--name", name, "dev"];
  const resume = sessionFor(st, p.tool);
  if (p.tool === "claude") {
    const a = ["claude", "-p", prompt, "--output-format", "stream-json", "--verbose", "--permission-mode", "bypassPermissions"];
    if (p.model) a.push("--model", p.model);
    if (p.reasoning) a.push("--effort", p.reasoning);
    if (resume) a.push("--resume", resume);
    return { args: [...base, ...a], name };
  }
  const a = ["codex", "exec", "--json", "--dangerously-bypass-approvals-and-sandbox"];
  if (p.model) a.push("-m", p.model);
  if (p.reasoning) a.push("-c", `model_reasoning_effort="${p.reasoning}"`);
  if (resume) a.push("resume", resume);
  a.push(prompt);
  return { args: [...base, ...a], name };
}

// 역할 도구가 한도 때문에 바뀌었거나 원래대로 돌아왔으면 기획 담당에게 알릴 안내문
const TOOL_NAME = { claude: "Claude", codex: "Codex" };
// 기획이 개발 담당이 아닌 도구로 구현 작업자를 직접 띄우는지 감시한다 (문서의 개발 명령이 낡았거나 기획이 임의로 바꾼 경우)
const DEV_RUN = { codex: /\bcodex\s+(?:[^|;&]*\s)?exec\b/, claude: /\bclaude\s+(?:[^|;&]*\s)?(?:-p|--print)\b/ };
function devToolCheck(st, cmd) {
  if (!st.cfg || !cmd) return;
  const want = fallback.effective(st.cfg).developer.tool;
  const other = want === "claude" ? "codex" : "claude";
  if (!DEV_RUN[other].test(cmd) || DEV_RUN[want].test(cmd)) return;
  if (!st.wrongDev) push(st, { src: "system", kind: "system", text: `기획이 개발 담당(${TOOL_NAME[want]}) 대신 ${TOOL_NAME[other]}로 작업자를 직접 실행했습니다. 다음 기획 차례에 바로잡도록 알립니다.` });
  st.wrongDev = (st.wrongDev || 0) + 1;
}
// 설정의 개발 담당이 바뀌어도 기획 문서는 사람/AI가 고친 파일이라 다시 만들지 않는다.
// 그래서 문서 속 개발 명령 줄만 지금 설정(한도 교대 전 원래 값)에 맞게 바꿔 둔다.
const DEV_LINE = [
  /codex exec --json.*?--dangerously-bypass-approvals-and-sandbox (?:resume (<[^>]+>|\S+) )?"([^"]*)"/,
  /claude -p "([^"]*)"(?: --resume (<[^>]+>|\S+))?/,
];
function syncDevDoc(dir, st, cfg) {
  const f = path.join(dir, PLANNER_DOC_NAME);
  let text; try { text = fs.readFileSync(f, "utf8"); } catch { return; }
  let n = 0;
  const out = text.split("\n").map((l) => {
    if (!/^\s*mkdir -p \.devagent && /.test(l)) return l;
    let task, resume, m;
    if ((m = l.match(DEV_LINE[0]))) { resume = m[1]; task = m[2]; }
    else if ((m = l.match(DEV_LINE[1]))) { task = m[1]; resume = m[2]; }
    else return l;
    const next = l.match(/^\s*/)[0] + devCmd(cfg, task, resume);
    if (next !== l) n++;
    return next;
  });
  if (!n) return;
  fs.writeFileSync(f, out.join("\n"));
  push(st, { src: "system", kind: "system", text: `${PLANNER_DOC_NAME}의 개발 명령 ${n}곳을 현재 설정(개발 담당 ${TOOL_NAME[cfg.developer.tool]})에 맞게 고쳤습니다.` });
}
function wrongDevNote(st, eff) {
  if (!st.wrongDev) return "";
  const n = st.wrongDev; st.wrongDev = 0;
  const want = eff.developer.tool, other = want === "claude" ? "codex" : "claude";
  return `[알림] 지난 차례에 ${TOOL_NAME[other]} 작업자를 직접 실행했다(${n}회). 구현·수정은 반드시 개발 담당(${TOOL_NAME[want]})에게 아래 개발 명령으로 맡겨라. ${TOOL_NAME[other]} 실행 명령으로 작업자를 띄우지 마라. ${PLANNER_DOC_NAME}의 개발 명령이 이와 다르면 문서를 이 명령으로 고쳐라:
${devCmd(eff, "<작업 내용>")}`;
}
function swapNote(st, cfg, eff) {
  const prev = st.applied || { planner: cfg.planner.tool, developer: cfg.developer.tool };
  st.applied = { planner: eff.planner.tool, developer: eff.developer.tool };
  const lines = [];
  if (prev.planner !== eff.planner.tool) {
    lines.push(eff.planner.swappedFrom
      ? `[알림] ${TOOL_NAME[eff.planner.swappedFrom]} 사용량 한도가 차서 기획 담당을 ${TOOL_NAME[eff.planner.tool]}로 잠시 교대했다. 이전 대화 기록이 없으니 docs/PLAN.md, docs/progress.json, docs/reviews/, git log를 확인해 진행 상황을 파악하고 이어서 진행해.`
      : `[알림] ${TOOL_NAME[eff.planner.tool]} 사용량 한도가 초기화되어 원래 기획 담당으로 돌아왔다. 그동안 다른 도구가 진행했으니 docs/PLAN.md, docs/progress.json, git log를 확인하고 이어서 진행해.`);
  }
  if (eff.developer.swappedFrom) {
    lines.push(`[알림] ${TOOL_NAME[eff.developer.swappedFrom]} 사용량 한도로 개발 담당은 당분간 ${TOOL_NAME[eff.developer.tool]}다. ${PLANNER_DOC_NAME}의 개발 명령 대신 아래 명령을 쓰고, 기존 개발 세션 id로 resume하지 말고 새로 시작해 (작업 내용만 바꿔서):\n${devCmd(eff, "<작업 내용>")}`);
  } else if (prev.developer !== eff.developer.tool) {
    lines.push(`[알림] ${TOOL_NAME[eff.developer.tool]} 사용량 한도가 초기화되어 개발 담당이 원래대로 돌아왔다. 다시 ${PLANNER_DOC_NAME}의 개발 명령을 써라 (임시 도구의 세션 id는 쓰지 않는다).`);
  }
  return lines.join("\n");
}
const PLANNER_DOC_NAME = require("./templates").PLANNER_DOC;

// 상단 사용량 기록에 이미 소진으로 나온 도구도 반영 (실행 전에 한도에 걸려 있던 경우)
function syncLimits() {
  const g = readJson(GLOBAL_USAGE, {}), now = Date.now();
  if (g.codex?.exhausted && g.codex.retryAt > now && !fallback.exhaustedUntil("codex")) fallback.markExhausted("codex", g.codex.retryAt, g.codex.message);
  for (const t of ["codex", "claude"]) for (const w of ["five", "week"]) {
    const x = g[t]?.[w];
    if (x && x.used >= 100 && x.resetsAt > now && !fallback.exhaustedUntil(t)) fallback.markExhausted(t, x.resetsAt, `${w} 100%`);
  }
}

// ---------- 한도 실제 확인: 기록만 믿지 않고 아주 짧은 요청을 보내 진짜 막혔는지 본다 ----------
// (사용자가 한도를 초기화·충전해도 기록된 시각까지 계속 기다리던 문제)
const LIMIT_OUT = /usage[_ ]limit|hit your .{0,20}limit|limit reached|rate[_ ]limit|out of (extra )?usage|credit balance/i;
async function toolAvailable(dir, tool) {
  if (!hasCompose(dir)) return false;
  require("./core").ensureVolumes();
  const args = tool === "codex"
    ? ["compose", "run", "--rm", "-T", "dev", "bash", "-lc", 'cd /tmp && codex exec --json --skip-git-repo-check -s read-only "Reply with a single dot." 2>&1']
    : ["compose", "run", "--rm", "-T", "dev", "claude", "-p", "Reply with a single dot.", "--model", "haiku", "--max-turns", "1", "--output-format", "json"];
  const r = await runAsync(args, dir, 120000);
  if (r.code !== 0) return false;
  if (tool === "claude") { try { const j = JSON.parse(r.out.trim().split("\n").pop()); return !j.is_error && !LIMIT_OUT.test(String(j.result || "")); } catch { return false; } }
  return !LIMIT_OUT.test(r.out) && /"turn\.completed"|"type":"turn.completed"/.test(r.out);
}
// 한도 기록 지우기: limits.json + usage.json(시작할 때 limits.json을 다시 채우므로 둘 다)
function clearLimit(tool) {
  fallback.clear(tool);
  const g = readJson(GLOBAL_USAGE, {});
  if (g[tool]) { delete g[tool].exhausted; delete g[tool].retryAt; for (const w of ["five", "week"]) if (g[tool][w] && g[tool][w].used >= 100) g[tool][w] = { ...g[tool][w], used: 0 }; g[tool].at = Date.now(); writeGlobal(g); }
}
// 막힌 것으로 기록된 도구를 실제로 확인 → 풀린 도구 목록
async function verifyLimits(dir, st) {
  const freed = [];
  // 한도 확인 전에 PC의 더 최근 Codex 로그인(새 플랜 등)을 반영
  if (fallback.exhaustedUntil("codex")) require("./core").syncCodexLogin({ force: true, log: (t) => st && push(st, { src: "system", kind: "system", text: t }) });
  for (const t of ["codex", "claude"]) {
    if (!fallback.exhaustedUntil(t)) continue;
    if (await toolAvailable(dir, t)) { clearLimit(t); freed.push(t); push(st, { src: "system", kind: "system", text: `${TOOL_NAME[t]} 실제 확인: 사용 가능 → 한도 기록을 지우고 이어서 진행합니다` }); }
  }
  return freed;
}
const LIMIT_RECHECK = 15 * 60000;
// ---------- PC 쪽 읽기 전용 확인 명령 ----------
// 허용 목록은 저장소 밖 ~/.devagent/host-checks.json 에만 둔다 (기획 담당이 목록을 고칠 수 없게)
// 형식: { "<프로젝트 경로>": { "<이름>": { "cmd": ["docker", "exec", ...], "desc": "설명" } } }
const HOST_CHECKS_FILE = path.join(require("os").homedir(), ".devagent", "host-checks.json");
function hostChecks(dir) {
  const all = readJson(HOST_CHECKS_FILE, {});
  const key = Object.keys(all).find((k) => path.resolve(k).toLowerCase() === path.resolve(dir).toLowerCase());
  return key ? all[key] : {};
}
const hostCheckNames = (msg) => [...new Set([...String(msg || "").matchAll(/\[확인:\s*([\w-]+)\s*\]/g)].map((m) => m[1]))].slice(0, 5);
async function runHostChecks(dir, st, names) {
  const list = hostChecks(dir), parts = [];
  for (const n of names) {
    const c = list[n];
    if (!c || !Array.isArray(c.cmd) || !c.cmd.length) { parts.push(`[${n}] 허용 목록에 없는 확인이다. 쓸 수 있는 것: ${Object.keys(list).join(", ") || "(없음)"}`); continue; }
    push(st, { src: "system", kind: "system", text: `PC에서 확인 실행: ${n}` });
    const r = await new Promise((res) => {
      const p = spawn(c.cmd[0], c.cmd.slice(1), { cwd: dir, windowsHide: true });
      let out = ""; const add = (d) => { if (out.length < 20000) out += d; };
      p.stdout.on("data", add); p.stderr.on("data", add);
      const t = setTimeout(() => { try { p.kill(); } catch {} out += "\n(시간 초과 60초)"; }, 60000);
      p.on("close", (code) => { clearTimeout(t); res({ code, out }); });
      p.on("error", (e) => { clearTimeout(t); res({ code: -1, out: String(e.message) }); });
    });
    const text = r.out.split("\n").filter((l) => !/RuntimeDirWarning|user_runtime_dir/.test(l)).join("\n").trim();
    parts.push(`[${n}] 종료 코드 ${r.code}\n${trim(text, 6000)}`);
  }
  return `[devagent 확인 결과] 요청한 PC 쪽 확인을 실행했다. 결과를 보고 이어서 진행해.\n\n${parts.join("\n\n")}`;
}
// 2순위 도구로 교대 중일 때: 30분마다 원래 도구가 실제로 풀렸는지 백그라운드로 확인 → 풀렸으면 기록을 지워 다음 턴부터 원래대로
const SWAP_RECHECK = 30 * 60000;
function recheckSwapped(dir, st, eff) {
  const orig = [...new Set(["planner", "developer"].map((r) => eff[r].swappedFrom).filter(Boolean))];
  if (!orig.length) { st.swapCheckedAt = 0; return; }
  if (!st.swapCheckedAt) { st.swapCheckedAt = Date.now(); return; } // 막 교대한 직후는 건너뜀
  if (st.swapChecking ||Date.now() - (st.swapCheckedAt || 0) < SWAP_RECHECK) return;
  st.swapChecking = true; st.swapCheckedAt = Date.now();
  (async () => {
    if (orig.includes("codex")) require("./core").syncCodexLogin({ log: (t) => push(st, { src: "system", kind: "system", text: t }) });
    for (const t of orig) {
      if (!fallback.exhaustedUntil(t)) continue;
      if (await toolAvailable(dir, t)) { clearLimit(t); push(st, { src: "system", kind: "system", text: `${TOOL_NAME[t]} 한도가 기록보다 일찍 풀린 것을 확인 → 다음 턴부터 원래 도구로 돌아갑니다` }); }
    }
  })().catch(() => {}).finally(() => { st.swapChecking = false; });
}

// 기획 담당이 쓸 도구가 모두 한도에 걸려 있으면: 먼저 실제로 확인하고, 정말 막혀 있으면
// 풀리는 시각까지 기다리되 그 사이에도 15분마다 다시 확인해서 풀리면 바로 이어간다
function waitForReset(dir, cfg, until) {
  const st = state(dir);
  clearTimeout(st.resumeTimer);
  st.status = "limit"; st.resumeAt = until;
  const resume = () => { clearTimeout(st.resumeTimer); st.resumeTimer = null; st.resumeAt = null; if (st.status === "limit") { st.continues = 0; safeTurn(dir, cfg, nextPrompt(st), false); } };
  const dev = () => !fallback.waitUntil(cfg) && fallback.devWaitUntil(cfg);
  const check = async (first) => {
    cfg = liveCfg(dir, cfg);
    if (st.status !== "limit" || st.limitChecking) return;
    st.limitChecking = true;
    let freed = [];
    try { freed = await verifyLimits(dir, st); } catch {} finally { st.limitChecking = false; }
    if (st.status !== "limit") return;
    if (freed.length || !fallback.blockedUntil(cfg)) return resume();
    until = fallback.blockedUntil(cfg) || until;
    if (first) push(st, { src: "system", kind: "system", text: `${dev() ? "개발 담당 " + TOOL_NAME[cfg.developer.tool] + " 사용량 한도 소진 — 기획도 헛돌지 않고 대기" : cfg.limitFallback === false ? TOOL_NAME[cfg.planner.tool] + " 사용량 한도 소진(다른 도구로 넘기지 않음 설정)" : "Claude·Codex 모두 사용량 한도 소진"}(실제 확인함) → ${fallback.hhmm(until)}에 자동으로 이어서 진행합니다. 그 전에도 15분마다 다시 확인합니다` });
    const left = until - Date.now();
    if (left > LIMIT_RECHECK + 60000) st.resumeTimer = setTimeout(() => check(false), LIMIT_RECHECK);
    else st.resumeTimer = setTimeout(resume, Math.max(0, left) + 60000);
  };
  push(st, { src: "system", kind: "system", text: dev() ? "개발 담당 도구에 한도 기록이 있어 실제로 사용 가능한지 확인합니다(풀릴 때까지 기획도 대기)…" : cfg.limitFallback === false ? "한도 기록이 있어 실제로 사용 가능한지 확인합니다(다른 도구로 넘기지 않고 대기)…" : "Claude·Codex 모두 한도 기록이 있어 실제로 사용 가능한지 확인합니다…" });
  check(true);
}
// 한도로 끊긴 턴을 다시 돌릴 때: 답만 하던 중이었으면 그 메시지를 다시, 아니면 계속 진행
const nextPrompt = (st) => st.answerOnly || CONTINUE_MSG;
const NEW_SESSION_MSG = "새 기획 대화다. docs/agents/PLANNER.md를 읽고 따른다. 이전 기획 대화의 인계 메모 .devagent/handoff.md(있으면)와 docs/PLAN.md, docs/progress.json, docs/decisions.md를 확인한 뒤 남은 작업을 이어서 진행해.";

// ---------- 기획 대화 크기 관리: 커지면 자동으로 새 대화 ----------
// 설정 cfg.contextRotate = false 로 끔. 값은 토큰 / 분.
const ROTATE_DEF = { softTokens: 250000, hardTokens: 400000, idleMinutes: 60, idleMinTokens: 100000 };
const rotCfg = (cfg) => cfg.contextRotate === false ? null : { ...ROTATE_DEF, ...(cfg.contextRotate || {}) };
const ctxFile = (st) => path.join(devDir(st.dir), "context.json");
const loadCtx = (st) => readJson(ctxFile(st), {});
const saveCtx = (st, c) => { try { fs.writeFileSync(ctxFile(st), JSON.stringify(c)); } catch {} };
const man = (n) => n >= 10000 ? `${Math.round(n / 10000).toLocaleString()}만` : `${Math.round(n / 1000)}천`;
// Codex는 exec --json 스트림에 호출별 크기가 없어 세션 기록(rollout)의 마지막 token_count를 읽는다
function codexCtx(threadId) {
  if (!threadId || !/^[\w-]+$/.test(threadId)) return 0;
  const r = spawnSync("docker", ["run", "--rm", "-v", "devagent-codex-home:/h", "alpine", "sh", "-c",
    `f=$(find /h/sessions -name "*${threadId}*.jsonl" 2>/dev/null | head -1); [ -n "$f" ] && grep '"last_token_usage"' "$f" | tail -1`], { encoding: "utf8", timeout: 30000 });
  const m = /"last_token_usage":\{"input_tokens":(\d+)/.exec(r.stdout || "");
  return m ? +m[1] : 0;
}
// 턴이 끝날 때 크기 기록 (모르면 0 → 자동 전환 안 함, 기획 담당 판단에 맡김)
function recordCtx(st, tool) {
  const id = sessionFor(st, tool);
  const tokens = tool === "codex" ? codexCtx(id) : st.ctxNow || 0;
  const prev = loadCtx(st);
  const c = { tool, id, tokens: tokens || (prev.id === id ? prev.tokens : 0), at: Date.now(), last: trim(st.lastMessage || "", 3000) };
  saveCtx(st, c); st.ctxNow = 0;
  return c;
}
// 새 대화 첫 메시지: 인계 메모 + 직전 마지막 메시지 + 최근 질의
function newSessionMsg(st, why) {
  const c = loadCtx(st);
  const qa = loadQa(st).filter((e) => e.q).slice(-5)
    .map((e) => `- 질의: ${trim(e.q, 400)}\n  답: ${e.answer ? trim(e.answer, 600) : "(아직 답 없음 — 이번 대화에서 답해 줘)"}`).join("\n");
  return [NEW_SESSION_MSG, `(새 대화로 넘어온 이유: ${why})`,
    c.last ? `\n[이전 기획 대화의 마지막 메시지]\n${c.last}` : "",
    qa ? `\n[최근 사용자 질의와 답변 — 사용자 지시는 계속 지킨다]\n${qa}` : ""].filter(Boolean).join("\n");
}
function rotateSession(st, why) {
  st.session = {}; saveSession(st); st.continues = 0; st.rotateAsked = false; st.rotateForce = 0; st.pendingNote = "";
  const c = loadCtx(st); saveCtx(st, { ...c, id: null, tokens: 0 });
  push(st, { src: "system", kind: "system", text: `새 기획 대화로 전환: ${why}` });
}
const HANDOFF_ASK = (n, now) => `[devagent 알림] 기획 대화 맥락이 약 ${man(n)} 토큰으로 커졌다. 호출마다 이만큼 다시 읽어 사용량이 크다. ${now
  ? "**지금 바로** 새 대화로 넘어간다: 진행 중 작업 상태를 progress.json에 기록하고(개발 세션 id·worktree 경로·남은 일 포함)"
  : "지금 phase를 마치는 대로(개발 담당·worktree 작업이 끝난 경계에서) 새 대화로 넘어간다: PLAN.md·progress.json·decisions.md를 최신으로 맞추고 커밋한 뒤"} .devagent/handoff.md를 아래 항목으로 쓰고 메시지 마지막 줄에 [새 대화]를 써라.
handoff.md 필수 항목: 1) 현재 phase와 남은 일 2) 사용자 지시·취향·결정(질의로 받은 것 포함) 3) 시도했다가 버린 방법과 이유 4) 진행 중 작업(개발 세션 id, worktree) 5) 답하지 못한 질의.`;

function runTurn(dir, cfg, prompt, { user, build, qa } = {}) {
  const st = state(dir);
  if (st.proc) throw new Error("이미 실행 중입니다");
  if (qa === "deliver") qaDeliver(st);
  st.delivering = qa === "deliver";
  const raw = prompt;
  if (qa) { push(st, { src: "user", kind: "qa-sent", text: trim(prompt.replace(INTERRUPT_NOTE, ""), 200) }); prompt = QA_PRE + prompt; }
  else if (user) push(st, { src: "user", kind: "message", text: trim(prompt) });
  syncLimits();
  const wait = fallback.waitUntil(cfg);
  if (wait) { if (qa) { st.queue.unshift(raw); const e = st.qa.find((x) => x.id === st.qaActive); if (e) e.status = "queued"; st.qaActive = null; saveQa(st); } else if (user) st.queue.unshift(prompt); waitForReset(dir, cfg, wait); return st; }
  clearTimeout(st.resumeTimer); st.resumeTimer = null; st.resumeAt = null;
  const eff = fallback.effective(cfg);
  recheckSwapped(dir, st, eff);
  syncDevDoc(dir, st, cfg);
  // 오래 쉬어 캐시가 사라진 큰 대화는 다시 올리지 않고 새 대화로 시작 (인계: 마지막 메시지·최근 질의·문서)
  const rc = rotCfg(cfg);
  if (rc && sessionFor(st, eff.planner.tool)) {
    const c = loadCtx(st), idle = Date.now() - (c.at || Date.now());
    if (c.id === sessionFor(st, eff.planner.tool) && c.tokens >= rc.idleMinTokens && idle >= rc.idleMinutes * 60000) {
      const why = `${Math.round(idle / 60000)}분 쉬어 캐시가 사라진 큰 대화(약 ${man(c.tokens)} 토큰)`;
      rotateSession(st, why);
      prompt = `${newSessionMsg(st, why)}\n\n[이번 요청]\n${prompt}`;
    }
  }
  if (eff.planner.swappedFrom && eff.planner.tool !== (st.applied?.planner || cfg.planner.tool))
    push(st, { src: "system", kind: "system", text: `기획 담당: ${TOOL_NAME[eff.planner.swappedFrom]} 한도 소진 → ${TOOL_NAME[eff.planner.tool]}로 전환` });
  if (eff.developer.swappedFrom && eff.developer.tool !== (st.applied?.developer || cfg.developer.tool))
    push(st, { src: "system", kind: "system", text: `개발 담당: ${TOOL_NAME[eff.developer.swappedFrom]} 한도 소진 → ${TOOL_NAME[eff.developer.tool]}로 전환` });
  st.cfgTools = { planner: cfg.planner.tool, developer: cfg.developer.tool };
  const note = swapNote(st, cfg, eff);
  if (note) prompt = `${note}\n\n${prompt}`;
  if (st.pendingNote) { prompt = `${st.pendingNote}\n\n${prompt}`; st.pendingNote = ""; }
  st.limitHit = null;
  const { args, name } = buildArgs(eff, st, prompt, build);
  if (build) push(st, { src: "system", kind: "system", text: "컨테이너 준비 중 (Dockerfile이 바뀌었으면 이미지를 다시 빌드합니다)" });
  require("./core").ensureVolumes();
  if (eff.planner.tool === "codex" || eff.developer.tool === "codex") require("./core").syncCodexLogin({ log: (t) => push(st, { src: "system", kind: "system", text: t }) });
  const ps = spawnSync("docker", ["ps", "-a", "--filter", "name=^/" + name + "$", "--format", "{{.State}}"], { encoding: "utf8" });
  const existing = (ps.stdout || "").trim();
  if (existing === "running") throw new Error("이 프로젝트의 기획 담당이 이미 다른 곳(다른 GUI 서버나 창)에서 실행 중입니다. 그쪽에서 중지한 뒤 다시 시도하세요.");
  if (existing) spawnSync("docker", ["rm", "-f", name], { encoding: "utf8" }); // 끝난 채 남은 컨테이너만 정리
  st.status = "running"; st.error = null; st.startedAt = Date.now(); st.lastMessage = ""; st.containerName = name;
  st.cfg = cfg; st.planCur = sessStart(eff.planner.tool);
  st.resumedThread = sessionFor(st, "codex"); // 이어가는 Codex 대화: 기준값이 없으면 이번엔 기준만 잡는다
  { const c = loadCtx(st); st.planCur.idleMin = c.at ? Math.round((Date.now() - c.at) / 60000) : null; }
  // stdin을 닫아야 함: codex exec는 stdin이 파이프면 끝날 때까지 기다렸다가 프롬프트에 덧붙인다
  const proc = spawn("docker", args, { cwd: dir, stdio: ["ignore", "pipe", "pipe"] });
  st.proc = proc;
  let buf = "", errBuf = "";
  proc.stdout.on("data", (d) => {
    buf += d.toString("utf8");
    let i;
    while ((i = buf.indexOf("\n")) >= 0) { feed(st, "planner", eff.planner.tool, buf.slice(0, i)); buf = buf.slice(i + 1); }
  });
  proc.stderr.on("data", (d) => { errBuf = (errBuf + d.toString("utf8")).slice(-4000); });
  proc.on("close", (code) => {
    if (buf) feed(st, "planner", eff.planner.tool, buf);
    st.proc = null;
    pollDev(st); // 개발 담당의 한도 소진도 이번 턴 안에 반영
    refreshUsage(dir, { probe: false }); // 턴이 끝날 때마다 사용량 기록 다시 읽기
    const interrupted = st.interrupting; st.interrupting = false; st.delivering = false;
    if (st.qaActive && !st.limitHit && !st.stopping && !interrupted) qaAnswer(st, st.lastMessage, "턴 마지막 메시지");
    sessEnd(st, "planner", st.planCur, 0, st.stopping ? "중지" : interrupted ? "메시지로 중단" : null); st.planCur = null;
    for (const w of Object.values(st.workers || {})) if (w.cur) { sessEnd(st, "developer", w.cur, 0, "중단"); w.cur = null; w.busy = false; w.result = "중단"; }
    st.devCur = null;
    st.devBusy = false;
    // 끊긴 턴에서 아직 답하지 못한 질의는 대기열 맨 앞으로 되돌린다 (다음 질의에 밀려 묻히지 않게)
    if (interrupted && st.qaActive) {
      const e = loadQa(st).find((x) => x.id === st.qaActive);
      if (e && e.status === "asked") { e.status = "queued"; st.queue.unshift(e.q); }
      st.qaActive = null; saveQa(st);
    }
    if (interrupted && !st.stopping && st.queue.length) { const next = st.queue.shift(); return setImmediate(() => safeTurn(dir, cfg, INTERRUPT_NOTE + next, false, "deliver")); }
    if (st.stopping) { st.stopping = false; st.status = "idle"; push(st, { src: "system", kind: "system", text: "중지됨" }); return; }
    const msg = st.lastMessage || "";
    if (!st.limitHit && code !== 0) limitCheck(st, "planner", eff.planner.tool, errBuf);
    if (st.limitHit) {
      // 한도로 끝난 턴: 다른 도구로 바로 이어가거나, 둘 다 막혔으면 초기화까지 대기 (자동 계속 횟수에 넣지 않는다)
      const wait = fallback.waitUntil(cfg);
      if (wait) return waitForReset(dir, cfg, wait);
      return setTimeout(() => safeTurn(dir, cfg, nextPrompt(st), false), 1500);
    }
    if (code !== 0 && !msg) {
      const err = errBuf.split("\n").filter((l) => l && !/level=warning|Container /.test(l)).slice(-3).join(" ");
      st.status = "error"; st.error = err || `종료 코드 ${code}`;
      push(st, { src: "system", kind: "error", text: `기획 담당 실행 실패: ${st.error}` });
      return;
    }
    const ctx = code === 0 || msg ? recordCtx(st, eff.planner.tool) : loadCtx(st);
    if (/\[새 대화\]\s*$/.test(msg.trim()) || st.rotateForce) {
      // 기획 담당이 새 대화를 요청했거나, 상한을 넘어 강제로 인계를 시킨 턴 → 세션을 비우고 인계 메모로 새로 시작
      const why = st.rotateForce ? `맥락 상한 초과(약 ${man(st.rotateForce)} 토큰)` : `기획 담당 요청${ctx.tokens ? ` (맥락 약 ${man(ctx.tokens)} 토큰)` : ""}`;
      st.rotateForce = 0;
      rotateSession(st, `${why} · 인계 메모 .devagent/handoff.md`);
      return setTimeout(() => safeTurn(dir, cfg, newSessionMsg(st, why), false), 1500);
    }
    // 크기 기준: 넘으면 다음 계속 진행 때 phase 경계에서 넘어가라고 알리고, 상한이면 지금 바로 인계시킨다
    const rc2 = rotCfg(cfg);
    let ctxNote = "";
    if (rc2 && ctx.tokens >= rc2.hardTokens && !/\[(완료|질문)\]/.test(msg)) {
      st.rotateForce = ctx.tokens; ctxNote = HANDOFF_ASK(ctx.tokens, true);
      push(st, { src: "system", kind: "system", text: `기획 대화 맥락 약 ${man(ctx.tokens)} 토큰 — 상한 초과, 인계 메모를 쓰고 새 대화로 넘어갑니다` });
    } else if (rc2 && ctx.tokens >= rc2.softTokens && !st.rotateAsked) {
      st.rotateAsked = true; ctxNote = HANDOFF_ASK(ctx.tokens, false);
      push(st, { src: "system", kind: "system", text: `기획 대화 맥락 약 ${man(ctx.tokens)} 토큰 — phase 경계에서 새 대화로 넘어가도록 알림` });
    }
    if (ctxNote) st.pendingNote = ctxNote; // 다음 턴(계속 진행·질의) 앞에 붙인다
    // [확인: 이름] → PC에서 허용된 읽기 전용 확인 명령을 돌려 결과를 다음 턴에 넘긴다 (연속 5회까지)
    const asks = hostCheckNames(msg);
    if (asks.length && !/\[완료\]/.test(msg) && (st.hostCheckRuns || 0) < 5) {
      st.hostCheckRuns = (st.hostCheckRuns || 0) + 1;
      return runHostChecks(dir, st, asks).then((out) => { if (!st.stopping && !st.proc) safeTurn(dir, cfg, out, false); });
    }
    st.hostCheckRuns = 0;
    // [대기: 이름] → .devagent/jobs/<이름>.sh 를 별도 컨테이너에서 돌리고, 끝날 때까지 기획을 쉬게 한다
    { const jn = jobNames(msg);
      if (jn.length && !/\[완료\]/.test(msg)) {
        const { missing } = startJobs(dir, cfg, st, jn);
        if (missing.length) st.pendingNote = (st.pendingNote ? st.pendingNote + "\n\n" : "") + `[대기 실패] ${missing.join(", ")} — 스크립트를 .devagent/jobs/<이름>.sh 로 만든 뒤 다시 [대기: 이름]으로 끝내거나, 짧은 명령이면 직접 실행해.`;
      } }
    if (/\[완료\]/.test(msg)) { st.status = "done"; st.continues = 0; st.answerOnly = null; push(st, { src: "system", kind: "system", text: "모든 작업 완료" }); return; }
    if (st.queue.length) { const next = st.queue.shift(); return setImmediate(() => safeTurn(dir, cfg, next, true, "deliver")); }
    if (/\[질문\]/.test(msg)) { st.answerOnly = null; st.status = "waiting"; push(st, { src: "system", kind: "system", text: "기획 담당이 답변을 기다립니다" }); return; }
    // 맡긴 백그라운드 작업이 아직 돌고 있으면(새로 맡겼거나, 기다리는 중 사용자 메시지에 답한 턴) 자동 계속 대신 다시 기다린다
    if (jobsPending(st)) return waitJobs(dir, cfg);
    // 개발 담당 도구가 한도로 막혔으면 기획이 "못 한다"만 반복하며 자동 계속 횟수를 쓰지 않게, 풀릴 때까지 기다렸다가 자동 재개
    // 답만 하는 턴(멈춰 있을 때 보낸 메시지)도 개발 도구가 한도로 막혔으면 멈추지 않고 풀릴 때까지 기다렸다가 자동 재개한다
    { const dw = fallback.devWaitUntil(cfg); if (dw) { st.answerOnly = null; return waitForReset(dir, cfg, dw); } }
    // 멈춰 있을 때 보낸 메시지(진행 상황 질문 등)는 답만 하고 멈춘다 — 자동 "계속 진행"이 새 작업을 시작하지 않게
    if (st.answerOnly) { st.answerOnly = null; st.status = "idle"; push(st, { src: "system", kind: "system", text: "답변 완료 (이어서 진행하려면 ▶ 버튼)" }); return; }
    if (cfg.autoContinue !== false && st.continues < (cfg.maxAutoContinue || 40)) {
      st.continues++;
      push(st, { src: "system", kind: "system", text: `자동 계속 진행 (${st.continues})` });
      return setTimeout(() => safeTurn(dir, cfg, CONTINUE_MSG, false), 1500);
    }
    st.status = "idle";
  });
  return st;
}
// 화면 토글(자동 계속·한도 시 넘기기)은 실행 중에 바꿔도 다음 턴부터 바로 적용
function liveCfg(dir, cfg) {
  let live = null;
  try { live = require("./core").loadConfig(dir); } catch {}
  if (!live) return cfg;
  return { ...cfg, autoContinue: live.autoContinue, limitFallback: live.limitFallback };
}
function safeTurn(dir, cfg, prompt, user, qa) {
  cfg = liveCfg(dir, cfg);
  try { runTurn(dir, cfg, prompt, { user, qa }); }
  catch (e) { const st = state(dir); st.status = "error"; st.error = e.message; push(st, { src: "system", kind: "error", text: e.message }); }
}

// ---------- Docker 자동 실행: 꺼져 있으면 Docker Desktop을 켜고 준비될 때까지 기다린다 ----------
const dockerUp = () => new Promise((ok) => {
  const p = spawn("docker", ["info", "--format", "{{.ServerVersion}}"], { stdio: "ignore" });
  const t = setTimeout(() => { try { p.kill(); } catch {} ok(false); }, 15000);
  p.on("close", (c) => { clearTimeout(t); ok(c === 0); });
  p.on("error", () => { clearTimeout(t); ok(false); });
});
function launchDockerDesktop() {
  const opt = { stdio: "ignore", detached: true };
  if (process.platform === "win32") {
    const exe = [process.env.ProgramFiles, process.env.ProgramW6432, "C:\\Program Files"].filter(Boolean)
      .map((d) => path.join(d, "Docker", "Docker", "Docker Desktop.exe")).find((f) => fs.existsSync(f));
    if (!exe) return false;
    spawn(exe, [], opt).unref(); return true;
  }
  if (process.platform === "darwin") { spawn("open", ["-a", "Docker"], opt).unref(); return true; }
  spawn("systemctl", ["--user", "start", "docker-desktop"], opt).on("error", () => {}).unref?.(); return true;
}
const DOCKER_WAIT = 4 * 60000;
async function ensureDocker(st) {
  if (await dockerUp()) return true;
  st.status = "starting"; st.startingDocker = true;
  if (!launchDockerDesktop()) { push(st, { src: "system", kind: "error", text: "Docker Desktop을 찾지 못했습니다. 직접 실행한 뒤 다시 ▶을 눌러 주세요." }); return false; }
  push(st, { src: "system", kind: "system", text: "Docker가 꺼져 있어 Docker Desktop을 실행합니다 (WSL 포함, 보통 1~2분)" });
  const t0 = Date.now();
  while (Date.now() - t0 < DOCKER_WAIT) {
    await new Promise((r) => setTimeout(r, 4000));
    if (!st.startingDocker) return false; // 중지됨
    if (await dockerUp()) { push(st, { src: "system", kind: "system", text: `Docker 준비 완료 (${Math.round((Date.now() - t0) / 1000)}초)` }); return true; }
  }
  push(st, { src: "system", kind: "error", text: "Docker Desktop이 4분 안에 준비되지 않았습니다. Docker Desktop 창을 확인한 뒤 다시 ▶을 눌러 주세요." });
  return false;
}

// 시작/이어하기
function start(dir, cfg, prompt) {
  const st = state(dir);
  if (st.startingDocker) return st;
  st.startingDocker = true; st.status = "starting";
  ensureDocker(st).then((ok) => {
    const cancelled = !st.startingDocker;
    st.startingDocker = false;
    if (cancelled) return;
    if (!ok) { st.status = "error"; st.error = "Docker가 준비되지 않았습니다"; return; }
    st.status = "idle";
    try { startNow(dir, cfg, prompt); } catch (e) { st.status = "error"; st.error = e.message; push(st, { src: "system", kind: "error", text: e.message }); }
  });
  return st;
}
function startNow(dir, cfg, prompt) {
  const st = state(dir);
  st.continues = 0; st.answerOnly = null;
  const p = prompt || (st.session?.id ? "이어서 진행해. docs/PLAN.md와 docs/progress.json을 확인하고 남은 phase를 계속 진행해." : null);
  return runTurn(dir, cfg, p || require("./core").DEFAULT_PROMPT(cfg), { user: !!prompt, build: true });
}
// 사용자 메시지: 실행 중이면 이번 턴이 끝난 뒤 전달
function send(dir, cfg, text) {
  const st = state(dir);
  st.continues = 0;
  // 완료·대기·오류로 멈춰 있을 때 보낸 메시지는 답만 받는다 (작업 중이거나 [질문]에 답하는 경우는 이어서 진행)
  st.answerOnly = !st.proc && ["done", "idle", "error"].includes(st.status) ? text : null;
  if (st.proc || st.startingDocker) { st.queue.push(text); qaAdd(st, text, true); push(st, { src: "user", kind: "qa-sent", text: trim(text, 200), queued: true }); pollDev(st); maybeInterrupt(st); return st; }
  qaAdd(st, text, false);
  return runTurn(dir, cfg, text, { user: true, qa: true });
}
function stop(dir) {
  const st = state(dir);
  st.queue = [];
  for (const e of loadQa(st)) if (e.status === "queued") e.status = "cancelled";
  saveQa(st);
  clearTimeout(st.resumeTimer); st.resumeTimer = null; st.resumeAt = null;
  if (st.status === "limit") st.status = "idle";
  if (st.jobs || st.jobTimer) { stopJobs(dir, st); if (st.status === "jobs") st.status = "idle"; push(st, { src: "system", kind: "system", text: "백그라운드 작업 중지" }); }
  if (st.startingDocker) { st.startingDocker = false; st.status = "idle"; push(st, { src: "system", kind: "system", text: "중지됨 (Docker Desktop은 켜진 채로 둡니다)" }); }
  if (st.proc) { st.stopping = true; spawnSync("docker", ["stop", "-t", "3", st.containerName], { encoding: "utf8" }); try { st.proc.kill(); } catch {} }
  else st.status = "idle";
  return st;
}
function reset(dir) {
  const st = state(dir);
  if (st.proc) throw new Error("실행 중에는 새 대화를 시작할 수 없습니다");
  st.session = {}; saveSession(st); st.status = "idle"; st.continues = 0;
  st.rotateAsked = false; st.rotateForce = 0; st.pendingNote = ""; saveCtx(st, { ...loadCtx(st), id: null, tokens: 0 });
  push(st, { src: "system", kind: "system", text: "새 대화로 시작합니다 (진행 기록 파일은 유지)" });
  return st;
}

// ---------- 사용량 ----------

// Codex 사용량: 세션 기록(rollout-*.jsonl)의 token_count.rate_limits(limit_id "codex") 중 가장 최신 값
// + 그 뒤에 "usage_limit_exceeded" 오류가 있으면 소진으로 표시. 컨테이너와 PC 기록을 모두 본다(같은 계정).
const LIMIT_RE = /"rate_limits"|usage_limit_exceeded/;
function scanCodexLines(lines, acc, utc = false) {
  for (const l of lines) {
    if (!LIMIT_RE.test(l)) continue;
    let j; try { j = JSON.parse(l); } catch { continue; }
    const ts = Date.parse(j.timestamp) || 0, p = j.payload || {};
    const rl = p.rate_limits || p.info?.rate_limits;
    if (p.type === "token_count" && rl && rl.limit_id === "codex" && rl.primary) {
      if (ts > acc.ts) Object.assign(acc, { ts, primary: rl.primary, secondary: rl.secondary });
    }
    const err = p.error || (p.type === "error" ? p : null);
    if (err && /usage_limit_exceeded|usage limit/i.test(JSON.stringify(err)) && ts > acc.limitTs) {
      acc.limitTs = ts; acc.limitMsg = String(err.message || "").slice(0, 200); acc.limitUtc = utc;
    }
  }
}
function hostRolloutFiles(n = 6) {
  const root = path.join(require("os").homedir(), ".codex", "sessions");
  const out = [];
  (function walk(d, depth) {
    let ents; try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    // 날짜 폴더(YYYY/MM/DD)는 최신 것부터 2개씩만
    const dirs = ents.filter((e) => e.isDirectory()).map((e) => e.name).sort().reverse().slice(0, depth < 2 ? 2 : 3);
    for (const e of ents) if (e.isFile() && /^rollout-.*\.jsonl$/.test(e.name)) { const f = path.join(d, e.name); out.push({ f, m: fs.statSync(f).mtimeMs }); }
    for (const x of dirs) walk(path.join(d, x), depth + 1);
  })(root, 0);
  return out.sort((a, b) => b.m - a.m).slice(0, n).map((x) => x.f);
}
// ---------- 사용량 (비동기 갱신: 화면이 멈추지 않도록 백그라운드에서 측정) ----------
const runAsync = (args, cwd, timeout = 120000) => new Promise((resolve) => {
  let out = "", done = false;
  const p = spawn("docker", args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
  const t = setTimeout(() => { try { p.kill(); } catch {} }, timeout);
  p.stdout.on("data", (d) => { if (out.length < 32 * 1024 * 1024) out += d; });
  p.on("close", (code) => { if (!done) { done = true; clearTimeout(t); resolve({ code, out }); } });
  p.on("error", () => { if (!done) { done = true; clearTimeout(t); resolve({ code: -1, out }); } });
});
const hasCompose = (dir) => fs.existsSync(path.join(dir, "docker-compose.yml"));

// Codex: 세션 기록 스캔 결과를 계정 단위로 저장
function codexFromAcc(acc) {
  if (!acc.ts && !acc.limitTs) return null;
  const conv = (x) => x ? { used: Math.round(x.used_percent), resetsAt: x.resets_at ? x.resets_at * 1000 : null } : null;
  const data = { five: conv(acc.primary), week: conv(acc.secondary), at: Math.max(acc.ts, acc.limitTs) };
  if (acc.limitTs > acc.ts) {
    data.exhausted = true; data.message = acc.limitMsg;
    // 마지막 rate_limits 기록은 지난 창일 수 있다 → 오류 메시지의 "try again at ..." 시각을 기준으로 한다
    const retry = parseRetry(acc.limitMsg, acc.limitTs, acc.limitUtc);
    data.retryAt = retry;
    const w = retry ? (retry - acc.limitTs > 5 * 3600e3 ? "week" : "five") : (data.week && data.week.used >= 95 ? "week" : "five");
    data[w] = { used: 100, resetsAt: retry || (data[w] && data[w].resetsAt > Date.now() ? data[w].resetsAt : null) };
  }
  return data;
}
// "try again at 10:52 AM" / "try again at Nov 15th, 2026 10:52 AM" → ms (한도에 걸린 시각 이후의 가장 가까운 시점)
function parseRetry(msg, from, utc = false) {
  const m = /try again at ([^.]*?\d{1,2}:\d{2}\s*[AP]M)/i.exec(msg || "");
  if (!m) return null;
  const s = m[1].replace(/(\d)(st|nd|rd|th)/g, "$1");
  const tm = /(\d{1,2}):(\d{2})\s*([AP]M)/i.exec(s);
  let h = +tm[1] % 12 + (/p/i.test(tm[3]) ? 12 : 0);
  const datePart = s.slice(0, tm.index).replace(/,\s*$/, "").trim();
  let d = datePart ? new Date(`${datePart} 00:00${utc ? " UTC" : ""}`) : new Date(from);
  if (isNaN(d)) d = new Date(from);
  if (utc) d.setUTCHours(h, +tm[2], 0, 0); else d.setHours(h, +tm[2], 0, 0);
  if (!datePart) while (d.getTime() <= from) d.setDate(d.getDate() + 1);
  return d.getTime();
}
async function scanCodex(dir) {
  const acc = { ts: 0, limitTs: 0 };
  if (hasCompose(dir)) {
    require("./core").ensureVolumes();
    const r = await runAsync(["compose", "run", "--rm", "-T", "dev", "bash", "-lc",
      'fs=$(ls -t $(find ~/.codex/sessions -name "rollout-*.jsonl" 2>/dev/null) 2>/dev/null | head -6); [ -n "$fs" ] && grep -h -E "\\"rate_limits\\"|usage_limit_exceeded" $fs'], dir, 60000);
    scanCodexLines(r.out.split("\n"), acc, true); // 컨테이너는 UTC 시간대로 메시지를 쓴다
  }
  for (const f of hostRolloutFiles()) { try { scanCodexLines(fs.readFileSync(f, "utf8").split("\n"), acc); } catch {} }
  const data = codexFromAcc(acc);
  if (data) { const g = readJson(GLOBAL_USAGE, {}); if (!g.codex || data.at >= (g.codex.at || 0)) { g.codex = data; writeGlobal(g); } }
}
// Codex 현재 값: 아주 짧은 요청을 보내면 세션 기록에 최신 rate_limits가 남는다
async function probeCodex(dir) {
  if (!hasCompose(dir)) return;
  require("./core").ensureVolumes();
  await runAsync(["compose", "run", "--rm", "-T", "dev", "bash", "-lc", 'cd /tmp && codex exec --json --skip-git-repo-check -s read-only "Reply with a single dot." >/dev/null 2>&1; true'], dir, 120000);
}
// Claude 현재 값: haiku로 아주 짧은 요청 → rate_limit_event
async function probeClaude(dir) {
  if (!hasCompose(dir)) return;
  require("./core").ensureVolumes();
  const r = await runAsync(["compose", "run", "--rm", "-T", "dev", "claude", "-p", ".", "--model", "haiku", "--max-turns", "1", "--output-format", "stream-json", "--verbose"], dir, 90000);
  const st = state(dir);
  for (const l of r.out.split("\n")) if (l.includes('"rate_limit_event"')) feed(st, "probe", "claude", l);
}
function writeGlobal(g) { try { fs.mkdirSync(path.dirname(GLOBAL_USAGE), { recursive: true }); fs.writeFileSync(GLOBAL_USAGE, JSON.stringify(g)); } catch {} }

// 갱신 요청: 같은 작업이 겹치지 않게, 너무 자주 하지 않게
const refreshing = { codex: false, claude: false };
const lastRefresh = { codex: 0, claude: 0, scan: 0 };
function refreshUsage(dir, { probe = true } = {}) {
  const g = readJson(GLOBAL_USAGE, {});
  const now = Date.now();
  if (!refreshing.codex) {
    // 실제 측정(probe)은 1분 간격, 기록 스캔만은 언제든
    const doProbe = probe && now - lastRefresh.codex > 60000;
    refreshing.codex = true;
    (async () => { try { if (doProbe) { lastRefresh.codex = now; await probeCodex(dir); } await scanCodex(dir); } finally { refreshing.codex = false; } })();
  }
  if (!refreshing.claude && probe && now - lastRefresh.claude > 60000) {
    refreshing.claude = true; lastRefresh.claude = now;
    (async () => { try { await probeClaude(dir); } finally { refreshing.claude = false; } })();
  }
}

// 조회: 저장된 값을 바로 돌려주고, force거나 10분 넘게 오래됐으면 백그라운드 갱신 시작
function usage(dir, force) {
  const st = state(dir);
  pollDev(st);
  const g = readJson(GLOBAL_USAGE, {});
  const stale = (x) => !x || Date.now() - x.at > 10 * 60000;
  if (force || stale(g.codex) || stale(g.claude)) refreshUsage(dir, { probe: true });
  const fix = (x) => {
    if (!x) return null;
    const c = { ...x };
    if (c.exhausted && c.retryAt && c.retryAt <= Date.now()) c.exhausted = false; // 한도 풀림
    for (const k of ["five", "week"]) if (c[k] && c[k].resetsAt && c[k].resetsAt < Date.now()) c[k] = { ...c[k], used: 0, stale: true };
    return c;
  };
  const cl = [st.usage.claude, g.claude].filter(Boolean).sort((a, b) => b.at - a.at)[0];
  return { codex: fix(g.codex), claude: fix(cl), refreshing: refreshing.codex || refreshing.claude };
}


// ---------- 조회 ----------
function view(dir, since = 0) {
  const st = state(dir);
  pollDev(st);
  return {
    status: st.status, error: st.error, session: st.session, startedAt: st.startedAt, queue: st.queue.length, continues: st.continues,
    current: st.current, seq: st.seq, resumeAt: st.resumeAt || null,
    stats: loadStats(st), qa: loadQa(st).slice(-60), devBusy: !!st.devBusy, devStartedAt: st.devCur ? st.devCur.t0 : null,
    swapped: ["planner", "developer"].filter((r) => st.applied && st.applied[r] !== (st.cfgTools || {})[r]).map((r) => `${r === "planner" ? "기획" : "개발"}: ${TOOL_NAME[st.applied[r]]}로 임시 전환`).join(", "),
    // 15분 넘게 출력이 없는 작업자는 끝났거나 끊긴 것으로 본다 (재시작으로 죽은 작업자 등)
    workers: Object.values(st.workers || {}).filter((w) => Date.now() - (w.last || 0) < DEV_RECENT)
      .map(({ cur, ...w }) => ({ ...w, busy: w.busy && Date.now() - w.last < DEV_STALE, t0: cur ? cur.t0 : w.t0 })),
    events: st.events.filter((e) => e.seq > since).slice(-300),
  };
}

module.exports = { start, send, stop, reset, view, usage, toolAvailable, verifyLimits, runHostChecks, syncDevDoc, devToolCheck, _jobs: { jobNames, startJobs, jobReport, jobCname, jobsPending } };
