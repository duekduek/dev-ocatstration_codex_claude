// 이 PC의 CPU·메모리 사용량과 Tailscale 접속 주소 (GUI 상단 표시용)
// - CPU: os.cpus() 누적 시간을 2초마다 비교 (부담 거의 없음)
// - Tailscale: `tailscale serve status --json`에서 이 GUI 포트로 연결된 https 주소를 찾는다 (60초 캐시)
const os = require("os");
const fs = require("fs");
const { execFile } = require("child_process");

let prev = null, cpu = null;
function sample() {
  const now = os.cpus().reduce((a, c) => { const t = c.times; a.idle += t.idle; a.total += t.user + t.nice + t.sys + t.irq + t.idle; return a; }, { idle: 0, total: 0 });
  if (prev && now.total > prev.total) cpu = Math.round(100 * (1 - (now.idle - prev.idle) / (now.total - prev.total)));
  prev = now;
}
sample();
setInterval(sample, 2000).unref();

const TS_EXE = process.platform === "win32" && fs.existsSync("C:\\Program Files\\Tailscale\\tailscale.exe") ? "C:\\Program Files\\Tailscale\\tailscale.exe" : "tailscale";
let ts = { at: 0, links: [] }, tsBusy = false;
function refreshTs(guiPort) {
  if (tsBusy || Date.now() - ts.at < 60000) return;
  tsBusy = true;
  execFile(TS_EXE, ["serve", "status", "--json"], { timeout: 8000, windowsHide: true }, (err, out) => {
    tsBusy = false; ts.at = Date.now();
    if (err) { ts.links = []; return; }
    try {
      const j = JSON.parse(out || "{}"), funnel = j.AllowFunnel || {}, links = [];
      for (const [hp, w] of Object.entries(j.Web || {})) {
        for (const h of Object.values(w.Handlers || {})) {
          const m = /:(\d+)\/?$/.exec(h.Proxy || ""); if (!m) continue;
          const port = +m[1], url = "https://" + hp.replace(/:443$/, "");
          const kind = port === guiPort ? "gui" : port === 5173 ? "preview" : port === 3000 ? "pilot" : "other";
          links.push({ kind, url, port, public: !!funnel[hp] });
        }
      }
      ts.links = links;
    } catch { ts.links = []; }
  });
}

function sysinfo(guiPort) {
  refreshTs(guiPort);
  const total = os.totalmem(), used = total - os.freemem();
  return { cpu, cores: os.cpus().length, memUsed: used, memTotal: total, ts: ts.links };
}
module.exports = { sysinfo };
