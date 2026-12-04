const en = {
  project: 'Project', choose: 'Select a project', agent: 'AI agent',
  weekly: 'Weekly usage', remaining: 'Remaining', allocated: 'Project limit',
  account: 'Account usage', reset: 'Resets', progress: 'Share of project limit used',
  weeklyQuota: 'Weekly limit', sessionQuota: '5-hour limit', otherQuota: 'Usage limit',
  usedQuota: 'Used', remainingQuota: 'Remaining',
  accountPending: 'Waiting for Orca to report account usage.',
  accountUnavailable: 'Orca could not read account usage.',
  antigravityEstimate: 'Estimated share of the most-used weekly quota pool since hook setup.',
  within: 'Within limit', reached: 'Limit reached', paused: 'Tracking only',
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
  hook: 'To block new requests in existing sessions, install the optional agent hooks.',
  loading: 'Reading usage…', empty: 'No local projects', pick: 'Select a local project to see its budget.',
  delayed: 'Account usage is taking longer to update.', logs: 'Usage logs could not be read.',
  partial: 'Orca returned an incomplete workspace list.', retry: 'Retrying session stop',
  unsupported: 'Unsupported agent.', invalidToggle: 'Select an enforcement state.',
}

type Copy = typeof en
const ko: Copy = {
  project: '프로젝트', choose: '프로젝트 선택', agent: 'AI 에이전트',
  weekly: '이번 주 사용량', remaining: '남은 예산', allocated: '프로젝트 한도',
  account: '계정 전체 사용량', reset: '초기화', progress: '프로젝트 한도 소진율',
  weeklyQuota: '주간 한도', sessionQuota: '5시간 한도', otherQuota: '사용 한도',
  usedQuota: '사용률', remainingQuota: '남은 한도',
  accountPending: 'Orca의 계정 사용량 갱신을 기다리고 있습니다.',
  accountUnavailable: 'Orca에서 계정 사용량을 가져오지 못했습니다.',
  antigravityEstimate: '훅 설치 후 집계한 주간 모델 그룹별 추정 사용률 중 가장 높은 값입니다.',
  within: '한도 이내', reached: '한도 도달', paused: '집계만 켜짐',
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
  hook: '기존 세션의 다음 요청도 차단하려면 해당 에이전트의 예산 훅을 설치하세요.',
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
