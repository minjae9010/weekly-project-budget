export type TokenAgent = 'claude'
export type Agent = 'codex'|TokenAgent|'antigravity'
export type AccountAgent = 'claude' | 'antigravity'
export type HookReason = 'codexMissing'|'codexPathInvalid'|'orcaManagedHome'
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
export type CodexPathInfo = {path:string|null; resolved:string|null; error?:string}
export type AccountUsage = {
  state: 'ok' | 'pending' | 'unavailable'
  windows: {percent:number;minutes:number;reset:number | null;group:string | null}[]
}
export type CodexHookReview = {
  token:string|null; command:string; target:string; failed:number
  profiles:{file:string;hooks:{event:string;matcher:string|null}[]}[]
}
export type Budget = {enabledAgents:Record<Agent,boolean>; ready:boolean; error:string; reset:number; account:number|null; accountUsage?:Partial<Record<AccountAgent,AccountUsage>>; projects:{id:string;name:string;used:number;limit:number;blocked:boolean;agents?:Partial<Record<TokenAgent,{used:number|null;reset:number;limit:number;blocked:boolean;error:string}>>;antigravity?:{used:number|null;limit:number;blocked:boolean;reset?:number}}[]}
declare module 'orca' {
  interface PluginRequests {
    'budget.focus': {input:{language:'en'|'ko'};output:{id:string|null}}
    'budget.toggle': {input:{agent:Agent;value:boolean};output:Budget}
    'budget.get': {output:Budget}
    'budget.installHooks': {input:{agent:Agent};output:{registered:number;failed:number;reason?:HookReason}}
    'budget.removeHooks': {input:{agents?:Agent[]};output:HookRemovalResult}
    'budget.codexPath': {input:{path?:string|null};output:CodexPathInfo}
    'budget.hookStatus': {input:{agent:Agent};output:HookStatus}
    'budget.reviewCodexHooks': {output:CodexHookReview}
    'budget.approveCodexHooks': {input:{token:string};output:{approved:number;failed:number}}
    'budget.limit': {input:{id:string;limit:number;agent?:Agent};output:Budget}
  }
  interface PluginPanelEvents { 'budget.changed': Budget }
}
