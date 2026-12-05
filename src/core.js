// devagent 핵심 동작: 설정 파일, 파일 생성, Docker/로그인/저장소/실행
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync, spawn } = require("child_process");
const { DEFAULT_CONFIG, TOOLS, PLANNER_DOC, files, slug } = require("./templates");
const { PLATFORMS } = require("./platforms");

const CONFIG_FILE = "devagent.config.json";
const COAUTHOR = "Co-Authored-By: devagent (Codex + Claude)";

const MODEL_HINTS = {
  developer: ["sonnet", "opus", "haiku", "fable", "(전체 모델 ID도 가능, 예: claude-sonnet-5-5)"],
  // 실제 목록은 'devagent models' (codex debug models) 로 확인
  planner: ["(빈 값 = Codex 기본 모델)"],
  reasoning: ["low", "medium", "high", "xhigh", "max", "ultra"],
};

// ---------- 설정 ----------
function merge(a, b) {
  const out = { ...a };
  for (const [k, v] of Object.entries(b || {})) out[k] = v && typeof v === "object" && !Array.isArray(v) ? merge(a[k] || {}, v) : v;
  return out;
}
function loadConfig(dir) {
  const f = path.join(dir, CONFIG_FILE);
  if (!fs.existsSync(f)) return null;
  return merge(DEFAULT_CONFIG, JSON.parse(fs.readFileSync(f, "utf8")));
}
function saveConfig(dir, cfg) {
  fs.writeFileSync(path.join(dir, CONFIG_FILE), JSON.stringify(cfg, null, 2) + "\n");
}
function validate(cfg) {
  if (!PLATFORMS[cfg.platform]) throw new Error(`알 수 없는 플랫폼: ${cfg.platform} (가능: ${Object.keys(PLATFORMS).join(", ")})`);
  if (!["private", "public"].includes(cfg.git.visibility)) throw new Error("git.visibility는 private 또는 public");
  if (!["phase", "never"].includes(cfg.git.pushOn)) throw new Error("git.pushOn은 phase 또는 never");
  if (!cfg.name) throw new Error("name(프로젝트 이름)이 필요합니다");
  for (const r of ["planner", "developer"]) if (!TOOLS[cfg[r].tool]) throw new Error(`${r}.tool은 ${Object.keys(TOOLS).join(" 또는 ")}`);
  return cfg;
}
function setKey(cfg, key, value) {
  const parts = key.split(".");
  let o = cfg;
  for (const p of parts.slice(0, -1)) o = o[p] = o[p] || {};
  const last = parts.at(-1);
  o[last] = value === "true" ? true : value === "false" ? false : /^\d+$/.test(value) ? Number(value) : value;
  return cfg;
}

// ---------- 파일 생성 ----------
const sha = (s) => require("crypto").createHash("sha256").update(String(s).replace(/\r\n/g, "\n")).digest("hex").slice(0, 16);
function apply(dir, cfg, log = console.log, { force = false } = {}) {
  validate(cfg);
  saveConfig(dir, cfg);
  const lockFile = path.join(dir, "devagent.lock.json");
  let lock = {}; try { lock = JSON.parse(fs.readFileSync(lockFile, "utf8")).files || {}; } catch {}
  for (const [rel, content, overwrite] of files(cfg)) {
    const f = path.join(dir, rel);
    if (rel === ".gitignore" && fs.existsSync(f)) {
      // 기존 내용은 유지하고 플랫폼에 필요한 항목만 추가
      const cur = fs.readFileSync(f, "utf8");
      const have = new Set(cur.split(/\r?\n/).map((l) => l.trim()));
      const add = content.split("\n").filter((l) => l && !have.has(l));
      if (add.length) { fs.writeFileSync(f, cur.replace(/\s*$/, "\n") + add.join("\n") + "\n"); log(`  추가  .gitignore (+${add.length})`); }
      else log("  유지  .gitignore");
      continue;
    }
    if (fs.existsSync(f) && !overwrite) { log(`  유지  ${rel}`); continue; }
    if (fs.existsSync(f)) {
      const cur = fs.readFileSync(f, "utf8");
      if (cur === content) { lock[rel] = sha(content); log(`  같음  ${rel}`); continue; }
      // devagent가 마지막으로 만든 내용과 다르면(사람/AI가 수정) 덮어쓰지 않는다
      const modified = lock[rel] ? sha(cur) !== lock[rel] : true;
      if (modified && !force) {
        const p = path.join(dir, ".devagent", "proposed", rel);
        fs.mkdirSync(path.dirname(p), { recursive: true });
        fs.writeFileSync(p, content);
        log(`  건너뜀 ${rel} (수정된 파일 — 새 버전은 .devagent/proposed/${rel}, 덮어쓰려면 --force)`);
        continue;
      }
    }
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, content);
    lock[rel] = sha(content);
    log(`  생성  ${rel}`);
  }
  fs.writeFileSync(lockFile, JSON.stringify({ note: "devagent가 마지막으로 생성한 파일 해시 — 수정된 파일은 apply가 덮어쓰지 않음", files: lock }, null, 2) + "\n");
  // 플랫폼 변경 등으로 필요 없어진 빌드 워크플로 제거
  const wf = path.join(dir, ".github/workflows/build-check.yml");
  if (!(cfg.git.buildCheck && cfg.git.pushOn !== "never") && fs.existsSync(wf)) { fs.unlinkSync(wf); log("  삭제  .github/workflows/build-check.yml"); }
  if (!fs.existsSync(path.join(dir, ".git"))) {
    run("git", ["init", "-q", "-b", "main"], { cwd: dir });
    log("  git init (main)");
  }
}

function init(dir, opts, log = console.log) {
  fs.mkdirSync(dir, { recursive: true });
  const cfg = merge(loadConfig(dir) || DEFAULT_CONFIG, opts);
  if (!cfg.name) cfg.name = path.basename(path.resolve(dir));
  apply(dir, cfg, log);
  return cfg;
}

// ---------- 프로세스 ----------
function run(cmd, args, { cwd, input, inherit } = {}) {
  const r = spawnSync(cmd, args, { cwd, input, encoding: "utf8", stdio: inherit ? "inherit" : "pipe", maxBuffer: 64 * 1024 * 1024 });
  if (r.error) throw new Error(`${cmd} 실행 실패: ${r.error.message}`);
  return { code: r.status, out: (r.stdout || "").trim(), err: (r.stderr || "").trim() };
}
// 공유 로그인 볼륨(external)이 없으면 만든다
let volumesReady = false;
function ensureVolumes() {
  if (volumesReady) return;
  for (const v of ["devagent-claude-home", "devagent-codex-home", "devagent-gh-config"]) spawnSync("docker", ["volume", "create", v], { encoding: "utf8" });
  volumesReady = true;
}
const dc = (dir, args, o = {}) => { ensureVolumes(); return run("docker", ["compose", ...args], { cwd: dir, ...o }); };
const inContainer = (dir, script, o = {}) => dc(dir, ["run", "--rm", ...(o.extra || []), "dev", "bash", "-lc", script], o);

function dockerOk() {
  try { return run("docker", ["info", "--format", "{{.ServerVersion}}"]).code === 0; } catch { return false; }
}
function requireDocker() {
  if (!dockerOk()) throw new Error("Docker가 실행 중이 아닙니다. Docker Desktop을 켜고 다시 시도하세요.");
}
function requireConfig(dir) {
  const cfg = loadConfig(dir);
  if (!cfg) throw new Error(`${CONFIG_FILE}이 없습니다. 먼저 'devagent init'을 실행하세요.`);
  return cfg;
}

function build(dir, log = console.log) {
  requireDocker(); requireConfig(dir);
  log("Docker 이미지 빌드 중… (처음엔 몇 분 걸립니다)");
  const r = dc(dir, ["build"], { inherit: true });
  if (r.code !== 0) throw new Error("이미지 빌드 실패");
}

function loginStatus(dir) {
  const r = inContainer(dir, `
    claude auth status 2>/dev/null | grep -q '"loggedIn": true' && echo claude=yes || echo claude=no
    codex login status >/dev/null 2>&1 && echo codex=yes || echo codex=no
    gh auth status >/dev/null 2>&1 && echo gh=yes || echo gh=no`);
  const s = {};
  for (const m of r.out.matchAll(/(claude|codex|gh)=(yes|no)/g)) s[m[1]] = m[2] === "yes";
  return s;
}

// PC에 이미 로그인된 정보를 컨테이너(공유 볼륨)로 가져온다. 값은 출력하지 않는다.
const HOST_FILES = {
  codex: { file: () => path.join(os.homedir(), ".codex", "auth.json"), dest: "~/.codex/auth.json" },
  // Claude는 가져오지 않는다: 로그인 토큰이 사용처마다 갱신(회전)돼서 복사본은 곧 만료되고 갱신도 안 됨 → 컨테이너에서 직접 로그인
};
// PC의 Codex 로그인이 컨테이너 것보다 최근이면(플랜 변경·다시 로그인 등) 컨테이너로 다시 가져온다.
// 비교는 auth.json의 last_refresh만 본다(토큰 값은 읽어 출력하지 않음). 이전 파일은 auth.json.bak 로 남긴다.
let lastLoginSync = 0;
function syncCodexLogin({ force = false, log = () => {} } = {}) {
  if (!force && Date.now() - lastLoginSync < 10 * 60000) return false;
  lastLoginSync = Date.now();
  const src = HOST_FILES.codex.file();
  if (!fs.existsSync(src)) return false;
  let hostAt;
  try { hostAt = Date.parse(JSON.parse(fs.readFileSync(src, "utf8")).last_refresh); } catch { return false; }
  if (!hostAt) return false;
  ensureVolumes();
  const r = spawnSync("docker", ["run", "--rm", "-v", "devagent-codex-home:/h", "alpine", "sh", "-c",
    "grep -o '\"last_refresh\": *\"[^\"]*\"' /h/auth.json 2>/dev/null | head -1"], { encoding: "utf8", timeout: 30000 });
  const m = /"last_refresh": *"([^"]+)"/.exec(r.stdout || "");
  const boxAt = m ? Date.parse(m[1]) : 0;
  if (boxAt && hostAt <= boxAt) return false;
  const c = spawnSync("docker", ["run", "--rm", "-v", "devagent-codex-home:/h", "-v", `${src}:/tmp/host-login:ro`, "alpine", "sh", "-c",
    "[ -f /h/auth.json ] && cp /h/auth.json /h/auth.json.bak; cp /tmp/host-login /h/auth.json && chown 1000:1000 /h/auth.json && chmod 600 /h/auth.json"], { encoding: "utf8", timeout: 30000 });
  const ok = c.status === 0;
  log(ok ? "PC의 Codex 로그인이 더 최근이라 컨테이너로 다시 가져왔습니다 (플랜 변경·재로그인 반영)" : "Codex 로그인 다시 가져오기 실패");
  return ok;
}
function hostLogins() {
  const out = {};
  for (const [k, v] of Object.entries(HOST_FILES)) out[k] = fs.existsSync(v.file());
  try { out.gh = run("gh", ["auth", "token"]).code === 0; } catch { out.gh = false; }
  return out;
}
function importLogin(dir, tool, log) {
  if (HOST_FILES[tool]) {
    const src = HOST_FILES[tool].file();
    if (!fs.existsSync(src)) return false;
    const r = inContainer(dir, `cp /tmp/host-login ${HOST_FILES[tool].dest} && chmod 600 ${HOST_FILES[tool].dest}`, { extra: ["-v", `${src}:/tmp/host-login:ro`] });
    log(r.code === 0 ? `PC의 ${tool} 로그인 정보를 가져왔습니다.` : `${tool} 로그인 정보 가져오기 실패`);
    return r.code === 0;
  }
  if (tool === "gh") {
    let token;
    try { const t = run("gh", ["auth", "token"]); if (t.code === 0) token = t.out; } catch {}
    if (!token) return false;
    // 토큰은 표준입력으로만 전달 (명령줄/로그에 남기지 않음)
    const r = dc(dir, ["run", "--rm", "-T", "dev", "gh", "auth", "login", "-h", "github.com", "--with-token"], { input: token + "\n" });
    log(r.code === 0 ? "PC의 GitHub 로그인을 가져왔습니다." : "GitHub 로그인 가져오기 실패");
    return r.code === 0;
  }
  return false;
}

// 로그인: PC 로그인 가져오기 → 그래도 없으면 대화형 로그인 (터미널 필요)
function login(dir, log = console.log, { importHost = true } = {}) {
  build(dir, log);
  let s = loginStatus(dir);
  log(`현재 로그인: Claude ${s.claude ? "O" : "X"} / Codex ${s.codex ? "O" : "X"} / GitHub ${s.gh ? "O" : "X"}`);

  if (importHost && (!s.claude || !s.codex || !s.gh)) {
    for (const t of ["claude", "codex", "gh"]) if (!s[t]) importLogin(dir, t, log);
    s = loginStatus(dir);
  }
  if (!s.codex) {
    log("Codex 로그인: 브라우저에서 링크를 열고 코드를 입력하세요. (ChatGPT 보안 설정에서 기기 코드 로그인 허용 필요 — 또는 PC에서 먼저 'codex login' 후 다시 실행)");
    inContainer(dir, "codex login --device-auth", { inherit: true });
  }
  if (!s.claude) { log("Claude 로그인: 링크를 열어 로그인한 뒤 코드를 붙여넣으세요."); inContainer(dir, "claude auth login", { inherit: true }); }
  if (!s.gh) { log("GitHub 로그인: 코드를 github.com/login/device 에 입력하세요."); inContainer(dir, "gh auth login -h github.com -p https -w", { inherit: true }); }

  const f = loginStatus(dir);
  log(`최종 로그인: Claude ${f.claude ? "O" : "X"} / Codex ${f.codex ? "O" : "X"} / GitHub ${f.gh ? "O" : "X"}`);
  return f;
}

// GitHub 저장소 생성 + 첫 커밋/푸시
function repo(dir, log = console.log) {
  requireDocker();
  const cfg = requireConfig(dir);
  const name = slug(cfg.name);
  const r = inContainer(dir, `set -e
    if git remote get-url origin >/dev/null 2>&1; then echo "REMOTE=$(git remote get-url origin)"; exit 0; fi
    LOGIN=$(gh api user -q .login); ID=$(gh api user -q .id)
    git config user.name "$LOGIN"; git config user.email "$ID+$LOGIN@users.noreply.github.com"
    git add -A
    git diff --cached --quiet || git commit -q -m "Initial setup by devagent" -m "${COAUTHOR}"
    gh repo create "${name}" --${cfg.git.visibility} --source=. --remote=origin --push >/dev/null
    echo "REMOTE=$(git remote get-url origin)"`);
  if (r.code !== 0) throw new Error(`저장소 생성 실패: ${r.err || r.out}`);
  const remote = (r.out.match(/REMOTE=(.*)/) || [])[1];
  log(`원격 저장소: ${remote}`);
  return remote;
}

// 기획 담당을 대화형으로 시작하는 명령 (도구별)
function plannerArgs(cfg, prompt) {
  const p = cfg.planner;
  let a;
  if (p.tool === "claude") {
    a = ["claude", "--permission-mode", "bypassPermissions"];
    if (p.model) a.push("--model", p.model);
    if (p.reasoning) a.push("--effort", p.reasoning);
  } else {
    a = ["codex", "--dangerously-bypass-approvals-and-sandbox"];
    if (p.model) a.push("-m", p.model);
    if (p.reasoning) a.push("-c", `model_reasoning_effort="${p.reasoning}"`);
  }
  if (prompt) a.push(prompt);
  return a;
}
const shq = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
function startScript(cfg, prompt) { return plannerArgs(cfg, prompt).map(shq).join(" "); }
const DEFAULT_PROMPT = (cfg) => `너는 기획자/리뷰어다. ${PLANNER_DOC}를 읽고 그 워크플로대로 ${cfg.specFile} 요구사항 분석부터 시작해. 이미 진행 중이면 docs/PLAN.md를 읽고 이어서 진행해.`;

// 컨테이너 안에서 Codex 실행 (대화형)
function start(dir, { prompt, shell } = {}) {
  requireDocker();
  const cfg = requireConfig(dir);
  const script = shell ? "bash" : startScript(cfg, prompt === undefined ? DEFAULT_PROMPT(cfg) : prompt);
  return dc(dir, ["run", "--rm", "dev", "bash", "-lc", script], { inherit: true }).code;
}

function status(dir) {
  const cfg = loadConfig(dir);
  const out = { dir: path.resolve(dir), config: cfg, docker: dockerOk(), login: null, remote: null, lastCommit: null };
  if (fs.existsSync(path.join(dir, ".git"))) {
    out.remote = run("git", ["remote", "get-url", "origin"], { cwd: dir }).out || null;
    out.lastCommit = run("git", ["log", "--oneline", "-1"], { cwd: dir }).out || null;
  }
  if (cfg && out.docker && run("docker", ["image", "inspect", `devagent-${slug(cfg.name)}`]).code === 0) out.login = loginStatus(dir);
  return out;
}

// 새 터미널 창에서 devagent 명령 실행 (GUI용)
function openTerminal(dir, args) {
  const bin = path.join(__dirname, "..", "bin", "devagent.js");
  const node = process.execPath;
  if (process.platform === "win32") {
    const line = [node, bin, ...args].map((a) => `"${a}"`).join(" ");
    spawn("cmd.exe", ["/c", `start "devagent" cmd /k "${line}"`], { cwd: dir, detached: true, stdio: "ignore", windowsVerbatimArguments: true }).unref();
  } else if (process.platform === "darwin") {
    const line = `cd ${shq(dir)} && ${[node, bin, ...args].map(shq).join(" ")}`;
    spawn("osascript", ["-e", `tell application "Terminal" to do script ${JSON.stringify(line)}`, "-e", 'tell application "Terminal" to activate'], { detached: true, stdio: "ignore" }).unref();
  } else {
    const line = `cd ${shq(dir)} && ${[node, bin, ...args].map(shq).join(" ")}; exec bash`;
    spawn("x-terminal-emulator", ["-e", "bash", "-lc", line], { detached: true, stdio: "ignore" }).unref();
  }
}

module.exports = {
  CONFIG_FILE, MODEL_HINTS, PLATFORMS, DEFAULT_CONFIG, TOOLS,
  startScriptFor: (cfg, p) => startScript(cfg, p === undefined ? DEFAULT_PROMPT(cfg) : p),
  hostLogins, importLogin, ensureVolumes, syncCodexLogin,
  loadConfig, saveConfig, setKey, validate, init, apply, build, login, loginStatus, repo, start, status, openTerminal, dockerOk, DEFAULT_PROMPT,
};
