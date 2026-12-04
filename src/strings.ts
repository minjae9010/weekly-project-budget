const en = {
  project: 'Project', choose: 'Select a project', agent: 'AI agent',
  weekly: 'This project this week', remaining: 'Remaining', allocated: 'Project limit',
  account: 'Account usage', reset: 'Resets', progress: 'Share of project limit used',
  weeklyQuota: 'Weekly limit', sessionQuota: '5-hour limit', otherQuota: 'Usage limit',
  usedQuota: 'Used', remainingQuota: 'Remaining',
  accountPending: 'Waiting for Orca to report account usage.',
  accountUnavailable: 'Orca could not read account usage.',
  antigravityEstimate: 'Estimated share of the most-used weekly quota pool since hook setup.',
  within: 'Within limit', reached: 'Limit reached', paused: 'Tracking only', overTracking: 'Over limit · not blocking',
  openSettings: 'Set weekly budget', chatHooks: 'Chat blocking hooks',
  pending: 'Awaiting data', noTotal: 'No budget set',
  estimated: 'Est. share of weekly account allowance', configuredShare: 'Share of your configured weekly budget',
  noQuota: 'Waiting for the weekly account reading.',
  allProjects: 'All local projects',
  setupTotal: 'Set a weekly budget to see usage percentages',
  settings: 'Budget settings', limit: 'Project share (%)', save: 'Save share',
  total: 'Weekly tokens across all projects', saveTotal: 'Save token budget',
  tokenHint: 'Resets Monday at local midnight. Enter 0 to track usage without blocking.',
  invalidLimit: 'Enter a whole number from 1 to 100.', invalidTotal: 'Enter a whole number of 0 or more.',
  saved: 'Project share saved.', totalSaved: 'Token budget saved.',
  savePaused: 'Saving the share keeps tracking only. Turn on enforcement to block requests.',
  enforce: 'Enforce {agent} limits', on: 'Limits enabled.', off: 'Limits paused.',
  hook: 'Orca already blocks new CLI launches and prompts it sends to over-budget terminals. Hooks extend this to prompts typed directly. Registers the selected agent’s hooks in the local default and existing Orca-managed profiles.',
  registerChatHooks: 'Register chat blocking hooks',
  hookRegistrationScope: 'Block prompts typed directly in chats and terminals.',
  hooksRegistered: 'Hooks registered in {count} local profile(s).',
  hookSetupFailed: 'Some local hook settings could not be updated. Check the configuration files and permissions.',
  reviewCodexHooks: 'Review and approve these hooks below or in /hooks in the matching Codex terminal, then reopen the chat.',
  inspectCodexHooks: 'Review Codex hooks',
  reviewScope: 'This approves only the Project Budget hooks shown for these local Codex profiles.',
  approveCodexHooks: 'Approve shown hooks',
  noPendingCodexHooks: 'No Project Budget hooks are awaiting approval. Register them first if needed.',
  codexApprovalFailed: 'Some hooks could not be verified or approved. Review again, or use /hooks in the matching Codex terminal.',
  codexHooksApproved: 'Codex hooks approved in {count} local profile(s).',
  reopenAgentChat: 'Reopen the chat or terminal so the agent loads the hooks.',
  enableChatLimits: 'Turn on enforcement in the project card to block requests at the limit.',
  loading: 'Reading usage…', empty: 'No local projects', pick: 'Select a local project to see its budget.',
  delayed: 'Account usage is taking longer to update.', logs: 'Usage logs could not be read.',
  partial: 'Orca returned an incomplete workspace list.', retry: 'Retrying session stop',
  unsupported: 'Unsupported agent.', invalidToggle: 'Select an enforcement state.',
}

type Copy = typeof en
const ko: Copy = {
  project: '프로젝트', choose: '프로젝트 선택', agent: 'AI 에이전트',
  weekly: '이번 주 프로젝트 사용량', remaining: '남은 예산', allocated: '프로젝트 한도',
  account: '계정 전체 사용량', reset: '초기화', progress: '프로젝트 한도 소진율',
  weeklyQuota: '주간 한도', sessionQuota: '5시간 한도', otherQuota: '사용 한도',
  usedQuota: '사용률', remainingQuota: '남은 한도',
  accountPending: 'Orca의 계정 사용량 갱신을 기다리고 있습니다.',
  accountUnavailable: 'Orca에서 계정 사용량을 가져오지 못했습니다.',
  antigravityEstimate: '훅 설치 후 집계한 주간 모델 그룹별 추정 사용률 중 가장 높은 값입니다.',
  within: '한도 이내', reached: '한도 도달', paused: '집계만 켜짐', overTracking: '한도 초과 · 차단 꺼짐',
  openSettings: '주간 예산 설정', chatHooks: '채팅 차단 훅',
  pending: '집계 대기', noTotal: '예산 미설정',
  estimated: '계정 주간 총량 중 이 프로젝트의 추정 사용률', configuredShare: '설정한 주간 예산 중 이 프로젝트의 사용률',
  noQuota: '계정의 주간 사용률을 기다리고 있습니다.',
  allProjects: '로컬 프로젝트 전체',
  setupTotal: '주간 예산을 설정하면 사용률이 표시됩니다',
  settings: '예산 설정', limit: '프로젝트 배분율 (%)', save: '배분율 저장',
  total: '전체 프로젝트의 주간 토큰 예산', saveTotal: '토큰 예산 저장',
  tokenHint: '매주 월요일 0시(현지 시간)에 초기화됩니다. 0을 입력하면 사용량만 집계합니다.',
  invalidLimit: '1~100 사이의 정수를 입력하세요.', invalidTotal: '0 이상의 정수를 입력하세요.',
  saved: '배분율을 저장했습니다.', totalSaved: '토큰 예산을 저장했습니다.',
  savePaused: '배분율을 저장해도 집계만 계속됩니다. 요청을 차단하려면 한도 적용을 켜세요.',
  enforce: '{agent} 한도 적용', on: '한도 적용을 켰습니다.', off: '한도 적용을 껐습니다.',
  hook: '한도에 도달하면 Orca가 새 CLI 실행과 터미널로 보내는 요청을 막습니다. 직접 입력한 요청까지 막으려면 훅을 등록하세요. 선택한 에이전트의 로컬 기본 계정과 기존 Orca 관리 계정에 등록됩니다.',
  registerChatHooks: '채팅 차단 훅 등록',
  hookRegistrationScope: '채팅·터미널에 직접 입력한 요청까지 차단합니다.',
  hooksRegistered: '로컬 프로필 {count}개에 훅을 등록했습니다.',
  hookSetupFailed: '일부 로컬 훅 설정을 업데이트하지 못했습니다. 설정 파일과 권한을 확인하세요.',
  reviewCodexHooks: '아래에서 또는 같은 계정의 Codex 터미널에서 /hooks로 훅을 검토·승인한 뒤 채팅을 다시 여세요.',
  inspectCodexHooks: 'Codex 훅 검토',
  reviewScope: '아래 로컬 Codex 프로필에 표시된 Project Budget 훅만 승인합니다.',
  approveCodexHooks: '표시된 훅 승인',
  noPendingCodexHooks: '승인 대기 중인 Project Budget 훅이 없습니다. 아직 등록하지 않았다면 먼저 등록하세요.',
  codexApprovalFailed: '일부 훅을 확인하거나 승인하지 못했습니다. 다시 검토하거나 같은 계정의 Codex 터미널에서 /hooks를 사용하세요.',
  codexHooksApproved: '로컬 Codex 프로필 {count}개에서 훅을 승인했습니다.',
  reopenAgentChat: '훅을 불러오도록 채팅이나 터미널을 다시 여세요.',
  enableChatLimits: '한도에 도달한 요청을 차단하려면 프로젝트 카드의 한도 적용을 켜세요.',
  loading: '사용량을 읽는 중…', empty: '로컬 프로젝트가 없습니다', pick: '예산을 확인할 로컬 프로젝트를 선택하세요.',
  delayed: '계정 사용률 업데이트가 지연되고 있습니다.', logs: '사용 기록을 읽을 수 없습니다.',
  partial: '워크스페이스 목록이 일부만 반환됐습니다.', retry: '세션 중단 재시도 중',
  unsupported: '지원하지 않는 에이전트입니다.', invalidToggle: '한도 적용 여부를 선택하세요.',
}

export function languageOf(locale: string) {
  return /^ko(?:-|$)/i.test(locale) ? 'ko' : 'en'
}
export function copyFor(locale: string) {
  return languageOf(locale) === 'ko' ? ko : en
}
export function errorText(error: string, copy: Copy) {
  const [code, ...details] = error.split(' | ')
  if (['partial','logs','delayed','retry','invalidLimit','invalidTotal','invalidToggle','unsupported'].includes(code)) {
    return [copy[code as keyof Copy], ...details].join(' · ')
  }
  return error
}
