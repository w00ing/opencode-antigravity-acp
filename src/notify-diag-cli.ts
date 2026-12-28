#!/usr/bin/env bun
import { buildNotifyDiagReport, formatNotifyDiagReport, getNotifyDiagStatus, readNotifyDiagEvents, setNotifyDiagFlagFile } from './notify-diag.js'
import { buildSteerDiagReport, formatSteerDiagReport, readSteerDiagEvents } from './steer-diag.js'

const help = `모바일 알림 진단
  bun src/notify-diag-cli.ts [--limit N] [--json]  최근 N건 (기본 20, 1~200), 최신순
  bun src/notify-diag-cli.ts --steer               진행 중인 턴의 후속 입력 진단
  bun src/notify-diag-cli.ts --all                 알림과 후속 입력 진단 모두 보기
  bun src/notify-diag-cli.ts --status              상태 확인
  bun src/notify-diag-cli.ts --enable              진단 켜기
  bun src/notify-diag-cli.ts --disable             진단 끄기
  bun src/notify-diag-cli.ts --help | -h           도움말
환경 변수 ANTIGRAVITY_ACP_NOTIFY_DIAG=1 (켜기) 또는 0 (끄기)이 파일 설정보다 우선합니다.
기본 위치: ~/.local/state/opencode/antigravity-acp-notify-diag/
mode: fork 또는 replay, stage: 마지막 단계, elapsedMs: 총 소요 시간(ms)
stage: pending은 진행 중이거나 종료 기록이 없는 시도, pre_start는 첫 단계 진입 전에 종료된 시도입니다.
stageMismatchReason: fallbackReason=stage_mismatch일 때 허용된 세부 사유만 표시합니다. 정보가 없으면 none입니다.
origin: 입력 출처, human: 사용자 입력 여부, writeState: 전송 상태, replyState: 응답 상태
failureStage: 실패 단계, peerRpcCode: 허용 목록에 있는 상대 RPC 코드. write_confirmed ≠ completed
generated/valid_notification: ACP 생성 성공이며 iOS 전달 확인이 아닙니다.
suspected_consumer_timeout: 30초 마감 부근 취소 추정이며 확정 타임아웃이 아닙니다.`

export function runNotifyDiagCli(argv: readonly string[], env: NodeJS.ProcessEnv = process.env): number {
  if (argv.includes('--help') || argv.includes('-h')) { console.log(help); return 0 }
  if (argv.includes('--steer') && argv.includes('--all')) return 2
  let limit = 20, json = false, statusOnly = false, toggle: boolean | undefined
  for (let i = 0; i < argv.length; i++) {
    switch (argv[i]) {
      case '--steer': case '--all': break
      case '--json': json = true; break
      case '--status': statusOnly = true; break
      case '--enable': case '--disable':
        if (toggle !== undefined) return 2
        toggle = argv[i] === '--enable'
        break
      case '--limit':
        if (!/^[1-9]\d*$/.test(argv[++i])) return 2
        limit = Number(argv[i])
        if (!Number.isSafeInteger(limit)) return 2
        break
      default: return 2
    }
  }
  const ok = toggle === undefined || setNotifyDiagFlagFile(toggle, env).ok
  const { enabled, source } = getNotifyDiagStatus(env)
  if (statusOnly || toggle !== undefined) {
    console.log(json ? JSON.stringify({ enabled, source, ok }) : `enabled=${enabled} source=${source}`)
    return ok ? 0 : 1
  }
  const status = { enabled, source }
  function notifyReport() {
    const { events, skippedMalformedLines } = readNotifyDiagEvents({ env })
    return buildNotifyDiagReport(events, { limit, skippedMalformedLines })
  }
  if (argv.includes('--steer') || argv.includes('--all')) {
    const { events, skippedMalformedLines } = readSteerDiagEvents({ env })
    const steer = buildSteerDiagReport(events, { limit, skippedMalformedLines })
    if (argv.includes('--all')) {
      const notify = notifyReport()
      console.log(json ? JSON.stringify({ status, notify, steer }) : `${formatNotifyDiagReport(notify, status)}\n\n${formatSteerDiagReport(steer, status)}`)
    } else console.log(json ? JSON.stringify({ status, report: steer }) : formatSteerDiagReport(steer, status))
  } else {
    const report = notifyReport()
    console.log(json ? JSON.stringify({ status, report }) : formatNotifyDiagReport(report, status))
  }
  return 0
}

if (import.meta.main) process.exitCode = runNotifyDiagCli(process.argv.slice(2))
