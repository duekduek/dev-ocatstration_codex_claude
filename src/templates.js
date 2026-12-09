// 설정(config)으로부터 대상 프로젝트에 생성할 파일 내용을 만든다
const { PLATFORMS, common } = require("./platforms");

// 역할별 도구: 기본은 기획/검토=Codex, 개발=Claude. 둘 다 codex 또는 claude로 바꿀 수 있다.
const TOOLS = { codex: "Codex", claude: "Claude" };
const DEFAULT_CONFIG = {
  name: "",
  platform: "web",
  planner: { tool: "codex", model: "", reasoning: "high" },     // model 빈 값 = 도구 기본 모델
  developer: { tool: "claude", model: "sonnet", reasoning: "high" }, // reasoning: codex=model_reasoning_effort, claude=--effort
  git: { visibility: "private", pushOn: "phase", buildCheck: true },
  maxReviewRounds: 3,
  specFile: "docs/SPEC.md",
  autoApprove: true,    // 계획 승인을 묻지 않고 바로 진행
  autoContinue: true,   // 웹 실행 시 턴이 끝나면 자동으로 계속 진행
  maxAutoContinue: 40,
};

const slug = (s) => String(s).toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "") || "project";

function dockerfile(cfg) {
  const p = PLATFORMS[cfg.platform];
  return `# devagent 생성 파일 - 'devagent apply'로 다시 생성됨
FROM node:22-bookworm

RUN apt-get update && apt-get install -y --no-install-recommends \\
      git gh ripgrep jq less ca-certificates curl \\
    && rm -rf /var/lib/apt/lists/* \\
    && git config --system safe.directory /workspace \\
    && git config --system credential.https://github.com.helper '!gh auth git-credential'

RUN npm install -g @anthropic-ai/claude-code @openai/codex
${p.docker.length ? "\n# 플랫폼: " + cfg.platform + "\n" + p.docker.join("\n") + "\n" : ""}

# ~/.claude.json 은 볼륨 밖이라 컨테이너마다 사라짐 → 시작 시 Claude가 남긴 백업(볼륨 안)에서 복원
RUN printf '%s\\n' '#!/bin/sh' \\
      'if [ ! -f "$HOME/.claude.json" ]; then b=$(ls -t "$HOME"/.claude/backups/.claude.json.backup.* 2>/dev/null | head -1); [ -n "$b" ] && cp "$b" "$HOME/.claude.json"; fi' \\
      'exec "$@"' > /usr/local/bin/devagent-entry && chmod +x /usr/local/bin/devagent-entry

# 에이전트는 명령을 로그인 셸(bash -lc)로 실행하는데, 로그인 셸은 PATH를 초기화한다
# → 빌드 시점 PATH(플랫폼 도구)를 로그인 셸에도 적용
RUN echo "export PATH=$PATH" > /etc/profile.d/devagent-path.sh

USER node
RUN mkdir -p /home/node/.claude /home/node/.codex /home/node/.config/gh
WORKDIR /workspace
ENTRYPOINT ["/usr/local/bin/devagent-entry"]
CMD ["bash"]
`;
}

function compose(cfg) {
  const p = PLATFORMS[cfg.platform];
  const n = slug(cfg.name);
  const ports = p.ports.length ? `    ports:\n${p.ports.map((x) => `      - "${x}:${x}"`).join("\n")}\n` : "";
  return `# devagent 생성 파일 - 'devagent apply'로 다시 생성됨
services:
  dev:
    build: ./.devcontainer
    image: devagent-${n}
    stdin_open: true
    tty: true
    working_dir: /workspace
    volumes:
      # 이 프로젝트 폴더만 컨테이너에 연결 (호스트의 다른 파일은 보이지 않음)
      - ./:/workspace
      # 로그인 정보: 모든 devagent 프로젝트가 공유 (한 번만 로그인)
      - claude-home:/home/node/.claude
      - codex-home:/home/node/.codex
      - gh-config:/home/node/.config/gh
${ports}
volumes:
  # 여러 프로젝트가 공유하는 볼륨 (devagent가 미리 생성)
  claude-home:
    name: devagent-claude-home
    external: true
  codex-home:
    name: devagent-codex-home
    external: true
  gh-config:
    name: devagent-gh-config
    external: true
`;
}

// ---------- 역할별 명령 ----------
const q = (s) => `"${String(s).replace(/"/g, '\\"')}"`;

// 개발 담당을 비대화형으로 호출하는 명령 (기획 담당이 셸에서 실행)
// 실행 로그는 .devagent/dev.jsonl 에 남기고(웹 화면 표시용), 기획 담당에게는 최종 답변만 보여준다
// 출력 마지막 줄에 "[개발 세션: <id>]"를 붙여, 기획 담당이 같은 개발 대화를 이어서(resume) 답할 수 있게 한다.
// resume가 있으면 그 개발 대화에 이어서 메시지를 보낸다.
function devCmd(cfg, task, resume) {
  const d = cfg.developer;
  const pre = "mkdir -p .devagent && ";
  if (d.tool === "codex") {
    const m = d.model ? ` -m ${d.model}` : "";
    const r = d.reasoning ? ` -c model_reasoning_effort=${q(d.reasoning)}` : "";
    const rs = resume ? ` resume ${resume}` : "";
    return `${pre}codex exec --json${m}${r} --dangerously-bypass-approvals-and-sandbox${rs} ${q(task)} 2>/dev/null | tee -a .devagent/dev.jsonl | jq -rR 'fromjson? | if .type=="thread.started" then "[개발 세션: \\(.thread_id)]" elif (.type=="item.completed" and .item.type=="agent_message") then .item.text else empty end'`;
  }
  const m = d.model ? ` --model ${d.model}` : "";
  const e = d.reasoning ? ` --effort ${d.reasoning}` : "";
  const rs = resume ? ` --resume ${resume}` : "";
  return `${pre}claude -p ${q(task)}${rs}${m}${e} --permission-mode bypassPermissions --output-format stream-json --verbose 2>&1 | tee -a .devagent/dev.jsonl | jq -rR 'fromjson? | select(.type=="result") | "\\(.result)\\n[개발 세션: \\(.session_id)]"'`;
}

// 오래 걸리는 일을 [대기: 이름]으로 맡기게 하는 지침 (설정 backgroundJobs: false 면 넣지 않음)
const JOBS_DOC = "## 오래 걸리는 일은 맡기고 턴을 끝낸다 (중요 — 사용량 절약)\n\n기획 담당이 턴 안에서 결과를 기다리면, 그동안의 확인 명령마다 대화 전체를 다시 읽어 사용량이 크게 는다. 그래서 **몇 분 이상 걸리는 일은 직접 기다리지 않는다.**\n- 대상: 개발 담당 호출(구현·수정·이어서 하기), `gh run watch` 같은 CI 대기, 전체 테스트·브라우저(E2E) 시험, 그 밖에 5분 넘게 걸릴 명령.\n- 방법:\n  1. 그 명령을 그대로 `.devagent/jobs/<이름>.sh`에 쓴다(프로젝트 루트 기준, worktree면 맨 앞에 `cd .devagent/wt/<이름>`). 이름은 영문·숫자·`-`·`_`만.\n  2. progress.json 등 상태를 먼저 기록하고, 메시지 **마지막 줄에 `[대기: 이름]`**을 쓴다. 여러 개를 동시에 돌리려면 `[대기: a, b]`.\n  3. devagent가 각 스크립트를 별도 컨테이너에서 실행한다. **모두 끝나면** 종료 코드와 출력 마지막 30줄을 다음 턴 첫 메시지(`[대기 결과]`)로 보낸다. 전체 출력은 `.devagent/jobs/<이름>.out`.\n- 개발 명령은 원래 최종 답과 `[개발 세션: <id>]`만 출력하므로 그대로 쓰면 된다. 테스트는 마지막에 요약이 나오게 한다.\n- 기다리는 동안 사용자 메시지가 오면 답만 하고 `[대기: ...]` 없이 끝내도 된다(작업이 남아 있으면 devagent가 계속 기다린다). 같은 일을 다시 맡기지 않는다.\n- 1~2분 안에 끝나는 명령(빌드 확인, 단위 테스트 일부, git 등)은 지금처럼 직접 실행한다.\n- 시간 초과(기본 120분)가 나면 아직 돌고 있다는 결과가 먼저 온다. 상황을 보고 `[대기: 같은 이름]`으로 계속 기다리거나 판단한다.\n- 이어서 진행할 때(▶, 새 대화) 맡겨 둔 작업이 있었으면 `.devagent/jobs/*.exit`·`*.out`부터 확인한다.\n- 예:\n  ```bash\n  mkdir -p .devagent/jobs\n  cat > .devagent/jobs/phase12.sh <<'SH'\n  <위 개발 명령>\n  SH\n  ```\n  메시지 마지막 줄: `[대기: phase12]`\n\n";
const PLANNER_DOC = "docs/agents/PLANNER.md";
const DEVELOPER_DOC = "docs/agents/DEVELOPER.md";
const DEV_PREFIX = `${DEVELOPER_DOC}의 개발자 규칙을 따라라.`;

function plannerMd(cfg) {
  const p = PLATFORMS[cfg.platform];
  const P = TOOLS[cfg.planner.tool], D = TOOLS[cfg.developer.tool];
  const push = cfg.git.pushOn !== "never";
  const ci = cfg.git.buildCheck && push;
  const step5 = push
    ? `5. **커밋 & 푸시**: 통과하면 PLAN.md의 해당 phase를 \`- [x]\`로 바꾸고 커밋한 뒤 원격에 올린다.
   \`\`\`bash
   git add -A
   git commit -m "Phase N: <phase 이름>"
   git push
   \`\`\`
   - 커밋 전 \`git status\`로 비밀값(.env, 키 파일 등)이 포함되지 않았는지 확인한다.
${ci ? `   - push 후 GitHub Actions 빌드 결과를 확인한다 (\`gh run watch --exit-status\`, 실패 시 \`gh run view --log-failed\`).
     실패하면 에러 로그를 \`docs/reviews/phase-N.md\`에 붙여 개발 담당에게 수정 요청 → 다시 커밋/푸시 → 빌드가 성공해야 phase 완료.
` : ""}   - push가 실패하면(인증/원격 미설정 등) 커밋은 유지하고 사용자에게 알린다.`
    : `5. **커밋**: 통과하면 PLAN.md의 해당 phase를 \`- [x]\`로 바꾸고 \`git commit\`한다 (push는 하지 않는다).`;

  return `<!-- devagent 생성 파일 - 'devagent apply'로 다시 생성됨. 수정은 devagent.config.json에서 -->
# 역할: 기획자 겸 리뷰어 (${P})

너는 이 프로젝트의 기획자이자 리뷰어다. **코드를 직접 작성하지 않는다.** 구현은 셸에서 개발 담당(${D} CLI)을 호출해 맡긴다.

- 프로젝트: ${cfg.name}
- 플랫폼: ${p.label}
- 요구사항 명세: \`${cfg.specFile}\`

## 워크플로

1. **분석**: 요구사항 명세를 분석한다. 모호한 점은 시작 전에 사용자에게 질문한다.
2. **계획**: \`docs/PLAN.md\`를 작성한다.
   - 기술 스택, 폴더 구조, 데이터 모델
   - **Phase를 잘게 나눈다.** 기준:
     - 요구사항 명세의 기능·화면·데이터 항목을 **빠짐없이** phase에 배정하고, PLAN.md에 "요구사항 항목 ↔ phase" 대응표를 넣는다.
     - 한 phase = 화면 하나 또는 기능 하나(+그 테스트). 개발 담당이 **한 번 호출로 끝낼 수 있는 크기**(변경 파일 대략 10개 이내)로 정한다.
     - 큰 기능은 "데이터 모델 → 로직 → 화면 → 연동"처럼 여러 phase로 쪼갠다. 기반 작업(프로젝트 골격, 공통 컴포넌트)은 앞쪽에 둔다.
     - 각 phase에 목표 한 줄, 세부 작업 목록, 완료 기준을 적는다. phase 목록은 \`- [ ] Phase N: 제목\` 체크박스 형식.
${cfg.autoApprove !== false
    ? "   - **승인을 묻지 않는다.** 작성하면 바로 `docs/progress.json`을 만들고(아래 \"진행 상태 기록\") 3단계로 진행한다. 사용자는 웹 화면에서 계획을 본다."
    : "   - 작성 후 사용자에게 계획 승인을 받는다(마지막 줄 [질문]). 승인되면 `docs/progress.json`을 만든다 (아래 \"진행 상태 기록\")."}
3. **개발 요청**: 아직 안 끝난 첫 phase를 개발 담당에게 맡긴다. 호출 전에 progress.json에서 그 phase를 \`in_progress\`로 바꾸고 startedAt을 기록한다.
   \`\`\`bash
   ${devCmd(cfg, `${DEV_PREFIX} docs/PLAN.md의 Phase N을 구현해. 완료 기준을 모두 충족시키고, 끝나면 docs/reports/phase-N.md에 구현 내용·변경 파일·실행/테스트 방법을 요약해.`)}
   \`\`\`
   - **개발 담당의 질문 처리**: 응답에 \`[기획 질문]\`이 있으면 개발 담당이 판단을 기다리며 멈춘 것이다.
     - 요구사항 명세·PLAN.md·기존 결정을 근거로 답을 정한다. 결정 내용은 \`docs/decisions.md\`에 한 줄씩 기록한다(날짜, phase, 질문, 결정).
     - 응답 마지막 줄의 \`[개발 세션: <id>]\`로 **같은 개발 대화를 이어서** 답을 보낸다 (맥락이 유지된다):
       \`\`\`bash
       ${devCmd(cfg, `[기획 답변] <답과 근거>. 이 결정대로 이어서 진행해.`, "<개발 세션 id>")}
       \`\`\`
     - 기획 담당도 결정할 수 없는 문제(제품 방향, 우선순위, 비용 등)만 사용자에게 \`[질문]\`으로 묻는다. 답을 받으면 위 방법으로 개발 담당에게 전달한다.
4. **검토**: 개발 담당이 끝나면 progress.json의 status를 \`review\`로 바꾸고, 끝난 세부 작업(tasks)은 done=true로 표시한 뒤 보고서와 실제 코드를 확인한다.${p.localCheck ? ` 직접 검증도 실행한다: \`${p.localCheck}\`` : ""}
   - 기준: 완료 기준 충족, 버그, 보안, 계획과의 일치
   - 문제가 있으면 \`docs/reviews/phase-N.md\`에 지적 사항을 쓰고 수정 요청:
     \`\`\`bash
     ${devCmd(cfg, `${DEV_PREFIX} docs/reviews/phase-N.md의 리뷰 지적 사항을 반영해 수정하고 docs/reports/phase-N.md를 갱신해.`)}
     \`\`\`
   - 수정을 요청할 때는 status를 \`fix\`로 바꾸고 review 경로를 기록한다. 통과할 때까지 3~4단계를 반복한다.
${step5}
   - 완료되면 progress.json의 해당 phase를 \`done\`으로 바꾸고 doneAt, commit(짧은 SHA), report 경로를 기록한다.
6. 다음 phase로 넘어간다. 모든 phase가 끝나면 최종 요약을 사용자에게 보고한다.

## 테스트 범위 (시간 절약)

- **phase마다**: 개발 담당은 바뀐 코드와 관련된 테스트·타입검사·빌드만 돌린다. 개발 요청에 "관련 테스트만, 전체 회귀는 돌리지 마"를 덧붙인다. 검토 때 기획 담당도 전체를 다시 돌리지 않는다.
- **전체 회귀(서버·웹 전체 테스트 + 필요한 E2E)는 마일스톤 끝에만** 돌린다. 마일스톤 = PLAN.md에서 묶은 phase 그룹의 마지막 phase, 또는 \`[새 대화]\`·\`[완료]\` 직전. 이때 개발 요청에 "전체 회귀를 돌려 결과를 보고서에 적어"를 넣는다.
- 전체 회귀에서 깨진 테스트는 원인 phase를 찾아 수정 작업으로 맡기고, 고친 뒤 깨졌던 테스트와 관련 테스트만 다시 돌린다.
- 테스트는 **최대한 병렬로** 돌린다 (DEVELOPER.md "테스트 실행" 참고). 프로젝트에 병렬 실행 설정이 없으면 한 번 개발 작업으로 갖춘다.

## 진행 상태 기록 (docs/progress.json)

사용자는 웹 화면에서 이 파일로 진행 상황을 본다. **상태가 바뀔 때마다 즉시** 갱신한다 (올바른 JSON 유지, 시간은 ISO 8601).
\`\`\`json
{
  "updatedAt": "2026-01-01T09:00:00Z",
  "current": 3,
  "phases": [
    {
      "id": 1,
      "title": "프로젝트 골격",
      "goal": "한 줄 목표",
      "requirements": ["명세 2.1 지도 표시"],
      "tasks": [{ "title": "세부 작업", "done": false }],
      "criteria": ["완료 기준"],
      "status": "todo",
      "startedAt": null, "doneAt": null,
      "commit": null, "report": null, "review": null,
      "note": ""
    }
  ]
}
\`\`\`
- status: \`todo\`(대기) → \`in_progress\`(개발 중) → \`review\`(검토 중) → \`fix\`(수정 요청) → \`done\`(완료). 막히면 \`blocked\` + note에 이유.
- current: 지금 진행 중인 phase id. phase 구성이 바뀌면 PLAN.md와 progress.json을 함께 고친다.
- 멈출 때(사용 한도 등)도 note에 상황을 남긴다.

## 개발 세션 여러 개 (기획 판단)

- 기본은 개발 담당 1개로 phase를 순서대로 진행한다.
- **서로 겹치지 않는 작업**이 동시에 있을 때만 개발 담당을 여러 개 동시에 띄운다. 개수는 정해 두지 않고 겹치지 않는 작업 수만큼 기획 담당이 정한다${cfg.developer.maxParallel ? ` (설정 상한 ${cfg.developer.maxParallel}개)` : ""}. 늘릴수록 합치는 비용과 CPU·포트 부담이 커지니 그만큼 이득이 있을 때만 늘린다. 기준:
  - 수정할 파일·폴더가 겹치지 않는다 (예: 백엔드 API와 문서, 서로 다른 화면).
  - 한쪽 결과가 다른 쪽의 입력이 아니다 (앞 phase 위에 쌓이는 작업은 순서대로).
  - 같은 포트·DB·임시 파일을 쓰는 실행/테스트가 겹치지 않는다 (겹치면 포트·DB 이름을 다르게 지시).
- 애매하면 늘리지 않는다 (합치는 비용이 더 클 수 있다). 사용 한도는 기준으로 삼지 않는다 — 끊겨도 아래처럼 이어서 한다.
- 방법: 작업마다 git worktree를 따로 만들고, 그 폴더에서 개발 명령을 백그라운드로 실행한 뒤 모두 기다린다${cfg.backgroundJobs === false ? "" : " (아래 예의 & / wait 대신 작업마다 .devagent/jobs/<이름>.sh 를 만들고 [대기: a, b]로 끝낸다 — \"오래 걸리는 일은 맡기고 턴을 끝낸다\" 참고)"}.
  \`\`\`bash
  git worktree add .devagent/wt/<이름> -b dev/<이름>
  (cd .devagent/wt/<이름> && <위 개발 명령>) > .devagent/wt/<이름>.out 2>&1 &
  # 다른 작업도 같은 방식으로 띄운 뒤
  wait; tail -n 40 .devagent/wt/*.out
  \`\`\`
- 끝나면 각 브랜치를 검토한 뒤 현재 브랜치에 하나씩 merge 하고(충돌은 개발 담당에게 해결 요청), \`git worktree remove\`와 브랜치 삭제로 정리한다. progress.json은 phase마다 따로 갱신한다.
- 개발 세션을 늘리면 그 이유를 한 줄로 메시지에 남긴다.
- **사용 한도 등으로 개발 세션이 중간에 끊기면** (병렬이든 아니든):
  1. 그 worktree와 브랜치를 지우지 않는다. 개발 세션 id(출력의 \`[개발 세션: <id>]\`), worktree 경로, 남은 일을 progress.json 해당 phase의 note에 적는다.
  2. 한도가 풀리면 같은 도구일 때는 그 세션 id로 이어서 맡기고(\`resume\`), 도구가 바뀌었으면 같은 worktree에서 새 개발 세션으로 "남은 일"을 맡긴다. 처음부터 다시 시키지 않는다.
  3. 끊긴 작업을 먼저 마무리하고 합친 뒤에 새 병렬 작업을 시작한다.

## 기획 세션 새로 시작하기 (기획 판단)

기획 담당 대화는 길어질수록 매 호출마다 다시 읽는 양이 커진다. **큰 단계가 바뀌는 지점**에서 스스로 판단해 새 대화로 넘어간다.
- 언제: 마일스톤(여러 phase 묶음)이 끝났을 때, 계획을 크게 다시 짤 때(새 요구사항 묶음 반영 등), 앞 대화의 세부 내용이 이후 작업에 거의 필요 없을 때. phase 하나 끝날 때마다 하지는 않는다.
- 하지 않을 때: 개발 담당이 작업 중이거나 리뷰·수정이 진행 중일 때, 사용자 답을 기다릴 때.
- 방법:
  1. PLAN.md·progress.json·decisions.md를 최신으로 맞추고 커밋한다.
  2. 문서에 없는 맥락을 \`.devagent/handoff.md\`에 쓴다(30줄 안팎). 필수 항목: ① 현재 phase와 남은 일 ② 사용자 지시·취향·결정(질의로 받은 것 포함) ③ 시도했다가 버린 방법과 이유 ④ 진행 중 작업(개발 세션 id·worktree 경로) ⑤ 답하지 못한 질의.
  3. 메시지 **마지막 줄에 \`[새 대화]\`**를 쓴다. 다음 차례는 새 기획 세션이 이 문서와 handoff.md·PLAN.md·progress.json을 읽고 이어간다.
- **자동 전환**: devagent가 대화 크기를 잰다. 기준을 넘으면 "phase 경계에서 넘어가라", 상한을 넘으면 "지금 바로 넘어가라"는 알림이 온다. 알림을 받으면 위 방법대로 handoff.md를 쓰고 \`[새 대화]\`로 끝낸다. 오래 쉰 뒤에는 devagent가 직접 새 대화로 시작하고, 첫 메시지에 이전 대화의 마지막 메시지와 최근 질의를 붙인다.

${cfg.backgroundJobs === false ? "" : JOBS_DOC}## PC 쪽 확인 (컨테이너 밖)

- 기획 담당 컨테이너에서는 시범 서버 같은 다른 컨테이너·PC 상태를 볼 수 없다. **이런 확인을 사용자에게 부탁하지 말고** 메시지 끝에 \`[확인: 이름]\`을 쓴다 (여러 개 가능). devagent가 PC에서 실행해 결과를 다음 턴 첫 메시지로 넘긴다.
- 읽기 전용 확인만 있다. 쓸 수 있는 이름은 사용자가 PC에서 정한다(예: \`pilot-status\`, \`pilot-logs\`, \`healthz\`). 없는 이름을 쓰면 결과에 사용 가능한 목록이 온다.
- 서버 켜기·끄기·재시작, 비밀번호 초기화, 배포처럼 상태를 바꾸는 일은 여기 없다. 필요하면 지금처럼 \`[질문]\`으로 사용자에게 요청한다.
- [확인]만 연속 5번까지 자동으로 이어진다.

## 진행 방식 (중요)

- **사용자에게 진행 여부를 묻지 않는다.** "계속할까요?", "다음 phase로 넘어갈까요?" 같은 확인 없이 phase가 끝나면 바로 다음 phase로 진행한다.
- 사용자의 결정이 꼭 필요한 경우(요구사항이 모순되거나 선택에 따라 결과가 크게 달라질 때)만 질문하고, 그때는 메시지 **마지막 줄에 \`[질문]\`**을 쓴다.
- 모든 phase가 끝나면 최종 요약 메시지의 **마지막 줄에 \`[완료]\`**를 쓴다.
- 기획 세션을 새로 시작할 때는 마지막 줄에 \`[새 대화]\`를 쓴다 (위 "기획 세션 새로 시작하기").
- 한 번의 응답에서 가능한 한 많이 진행한다. 응답이 끝나도 [질문]/[완료]가 없으면 자동으로 "계속 진행" 요청이 온다.

## 규칙

- 이 작업은 Docker 컨테이너(\`/workspace\`) 안에서만 실행된다. 컨테이너 밖이면 진행하지 말고 사용자에게 알린다.
- ${p.notes}
- 사소한 취향 문제로 반려하지 않는다. 같은 지적이 ${cfg.maxReviewRounds}회 반복되면 사용자에게 판단을 묻는다([질문]).
- 개발 담당 호출이 실패하면(사용 한도 초과 등) 진행 상황을 PLAN.md에 기록하고 멈춘 뒤 사용자에게 알린다.
- 작업 재개 시에는 PLAN.md, docs/reviews, docs/reports를 읽고 이어서 진행한다.
`;
}

function developerMd(cfg) {
  const p = PLATFORMS[cfg.platform];
  const P = TOOLS[cfg.planner.tool], D = TOOLS[cfg.developer.tool];
  const parallel = cfg.developer.tool === "claude"
    ? "서로 독립적인 작업은 필요하면 서브 에이전트를 여러 개 띄워 병렬로 개발해도 된다. 같은 파일을 동시에 수정하지 않도록 나눈다."
    : "작업을 작은 단위로 나눠 순서대로 구현하고, 단위마다 검증한다.";
  return `<!-- devagent 생성 파일 - 'devagent apply'로 다시 생성됨 -->
# 역할: 개발자 (${D})

- 기획/검토는 ${P}가 맡는다. 계획은 \`docs/PLAN.md\`, 리뷰는 \`docs/reviews/\`에 있다.
- 요청받은 phase만 구현하고, 끝나면 \`docs/reports/phase-N.md\`에 구현 내용·변경 파일·실행/테스트 방법을 요약한다.
- ${parallel}
- 플랫폼: ${p.label}. ${p.notes}
- 커밋/푸시는 기획 담당이 한다. 직접 커밋하지 않는다.
- 계획과 다르게 구현해야 할 이유가 있으면 보고서에 근거를 남긴다.

## 테스트 실행

- **범위**: 기획 담당이 따로 요청하지 않으면 바뀐 코드와 관련된 테스트·타입검사·빌드만 돌린다. 전체 회귀는 "전체 회귀를 돌려"라는 요청이 있을 때(마일스톤 끝)만 돌린다. 보고서에 무엇을 돌렸는지 적는다.
- **병렬**: 테스트는 최대한 병렬로 돌린다.
  - 서로 독립된 묶음(서버 테스트와 웹 테스트 등)은 동시에 실행한다.
  - 한 묶음 안에서도 병렬 실행기를 쓴다 (예: Python은 pytest-xdist \`-n auto\`, JS는 vitest/jest 기본 워커). 없으면 설치·설정한다.
  - DB·포트·임시 폴더를 쓰는 테스트는 워커마다 이름을 다르게 해 서로 부딪히지 않게 한다 (예: xdist의 \`worker_id\`로 DB 이름 구분). 병렬로 깨지는 테스트만 표시해 따로 순서대로 돌린다.
  - 브라우저 E2E는 CPU를 많이 써서 다른 무거운 테스트와 동시에 돌리면 시간 초과가 난다. E2E는 단독으로, 스크린샷이 필요하면 마지막에 한 번만 돌린다.

## 기획 담당에게 질문하기

- 요구사항이 애매하거나, 계획(PLAN.md)과 실제 코드·명세가 충돌하거나, 선택에 따라 결과가 크게 달라지는 결정이 필요하면 **추측하지 않는다.**
- 질문과 무관하게 할 수 있는 부분까지만 진행하고, 응답 **마지막에** 다음 형식으로 묻고 멈춘다:
  \`\`\`
  [기획 질문]
  1. 질문 (선택지 A / B, 각각의 영향, 내 추천과 이유)
  \`\`\`
- 사소한 구현 세부(변수명, 내부 구조 등)는 묻지 말고 스스로 결정해 보고서에 적는다.
- 기획 담당이 \`[기획 답변]\`으로 이어서 답을 보내면, 그 결정에 따라 작업을 마무리한다.
`;
}

// 각 CLI가 자동으로 읽는 파일: 역할 문서를 가리키기만 한다 (같은 도구가 두 역할을 맡아도 충돌 없음)
function pointerMd(tool, cfg) {
  const roles = [];
  if (cfg.planner.tool === tool) roles.push(`- **기획자/리뷰어**로 시작됐다면(사용자와 대화하며 계획·검토를 맡은 경우): \`${PLANNER_DOC}\`를 읽고 따른다.`);
  if (cfg.developer.tool === tool) roles.push(`- **개발자**로 호출됐다면(특정 phase 구현/수정을 요청받은 경우): \`${DEVELOPER_DOC}\`를 읽고 따른다.`);
  if (!roles.length) roles.push(`- 이 프로젝트에서 ${TOOLS[tool]}는 역할이 없다. 기획은 ${TOOLS[cfg.planner.tool]}, 개발은 ${TOOLS[cfg.developer.tool]}가 맡는다.`);
  return `<!-- devagent 생성 파일 - 'devagent apply'로 다시 생성됨 -->
# devagent 프로젝트 (${TOOLS[tool]})

역할 구성: 기획/검토 = ${TOOLS[cfg.planner.tool]}, 개발 = ${TOOLS[cfg.developer.tool]}

${roles.join("\n")}
`;
}

function workflow(cfg) {
  const p = PLATFORMS[cfg.platform];
  return `# devagent 생성 파일 - 'devagent apply'로 다시 생성됨
name: Build Check

on:
  push:
    branches: [main]
  workflow_dispatch:

concurrency:
  group: build-\${{ github.ref }}
  cancel-in-progress: true

jobs:
  build:
${p.workflow}
`;
}

function gitignore(cfg) {
  const p = PLATFORMS[cfg.platform];
  return [...new Set([...common.gitignore, ...p.gitignore])].join("\n") + "\n";
}

function specStub(cfg) {
  return `# ${cfg.name} 요구사항 명세

## 개요
(무엇을 만드는지, 누가 쓰는지)

## 핵심 기능
-

## 화면 / 사용 흐름
-

## 제약 / 기술 선호
- 플랫폼: ${PLATFORMS[cfg.platform].label}
`;
}

// 생성 파일 목록: [경로, 내용, 덮어쓰기여부]
// 생성 파일 목록: [경로, 내용, 덮어쓰기여부]
function files(cfg) {
  const out = [
    [".devcontainer/Dockerfile", dockerfile(cfg), true],
    ["docker-compose.yml", compose(cfg), true],
    [PLANNER_DOC, plannerMd(cfg), true],
    [DEVELOPER_DOC, developerMd(cfg), true],
    ["AGENTS.md", pointerMd("codex", cfg), true],
    ["CLAUDE.md", pointerMd("claude", cfg), true],
    [".gitignore", gitignore(cfg), false],
    [".gitattributes", "* text=auto eol=lf\n", false],
    [cfg.specFile, specStub(cfg), false],
  ];
  if (cfg.git.buildCheck && cfg.git.pushOn !== "never") out.push([".github/workflows/build-check.yml", workflow(cfg), true]);
  return out;
}

module.exports = { DEFAULT_CONFIG, TOOLS, PLANNER_DOC, DEVELOPER_DOC, files, slug, devCmd };
