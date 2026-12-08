export type TokenAgent = 'claude'
export type Agent = 'codex'|TokenAgent|'antigravity'
export type AccountAgent = 'codex' | 'claude' | 'antigravity'
export type HookReason = 'codexMissing'|'orcaManagedHome'
export type HookStatus = {
  state:'missing'|'approval'|'ready'|'unknown'
  /** 기본 사용자 설정 파일에 Project Budget 핸들러가 하나라도 남아 있는지 여부입니다. */
  installed?:boolean
  /** 훅을 등록하거나 제거할 기본 사용자 설정 파일입니다. */
  file?:string|null
  /** Project Budget 핸들러가 실제로 들어 있는 설정 파일 목록입니다. 제거 확인창에 그대로 표시합니다. */
  files?:string[]
  reason?:HookReason
}
export type HookRemovalResult = {removed:number; failed:number; revoked:number; trustLeft:number}
export type AccountUsage = {
  state: 'ok' | 'pending' | 'unavailable'
  windows: {percent:number;minutes:number;reset:number | null;group:string | null}[]
}
export type WindowLimitRule = {enabled:boolean; limit:number}
export type WindowBudget = {
  key:string
  minutes:number
  group:string|null
  used:number|null
  limit:number
  enabled:boolean
  blocked:boolean
  reset:number
}
export type CodexHookReview = {
  token:string|null; command:string; target:string; failed:number
  profiles:{file:string;hooks:{event:string;matcher:string|null}[]}[]
}
export type Budget = {
  enabledAgents:Record<Agent,boolean>
  /** 현재 연동이 확인된 에이전트 목록입니다. 아직 판별 전이면 생략됩니다. */
  connectedAgents?:Agent[]
  ready:boolean
  error:string
  reset:number
  account:number|null
  accountUsage?:Partial<Record<AccountAgent,AccountUsage>>
  projects:{
    id:string
    name:string
    used:number
    limit:number
    blocked:boolean
    agents?:Partial<Record<TokenAgent,{used:number|null;reset:number;limit:number;blocked:boolean;error:string}>>
    antigravity?:{used:number|null;limit:number;blocked:boolean;reset?:number}
    /** 에이전트별 활성 한도 창(5시간·주간·모델 그룹 등)의 사용률과 제한 상태입니다. */
    windows?:Partial<Record<Agent,WindowBudget[]>>
    /** 에이전트별 세부 한도 설정 활성화 여부입니다. */
    customLimits?:Partial<Record<Agent,boolean>>
  }[]
}
declare module 'orca' {
  interface PluginRequests {
    'budget.focus': {input:{language:'en'|'ko'};output:{id:string|null}}
    'budget.toggle': {input:{agent:Agent;value:boolean};output:Budget}
    'budget.get': {output:Budget}
    'budget.installHooks': {input:{agent:Agent};output:{registered:number;failed:number;reason?:HookReason}}
    'budget.removeHooks': {input:{agents?:Agent[]};output:HookRemovalResult}
    'budget.hookStatus': {input:{agent:Agent};output:HookStatus}
    'budget.reviewCodexHooks': {output:CodexHookReview}
    'budget.approveCodexHooks': {input:{token:string};output:{approved:number;failed:number}}
    'budget.limit': {input:{id:string;limit:number;agent?:Agent};output:Budget}
    'budget.windowLimits': {
      input:{id:string;agent:Agent;custom:boolean;windows?:Record<string,WindowLimitRule>}
      output:Budget
    }
  }
  interface PluginPanelEvents { 'budget.changed': Budget }
}
