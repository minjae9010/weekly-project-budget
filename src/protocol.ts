export type TokenAgent = 'claude'
export type Agent = 'codex'|TokenAgent|'antigravity'
export type AccountAgent = 'claude' | 'antigravity'
export type HookStatus = {state:'missing'|'approval'|'ready'|'unknown'}
export type AccountUsage = {
  state: 'ok' | 'pending' | 'unavailable'
  windows: {percent:number;minutes:number;reset:number | null;group:string | null}[]
}
export type CodexHookReview = {
  token:string|null; command:string; target:string; failed:number
  profiles:{file:string;hooks:{event:string;matcher:string|null}[]}[]
}
export type Budget = {enabledAgents:Record<Agent,boolean>; ready:boolean; error:string; reset:number; account:number|null; accountUsage?:Partial<Record<AccountAgent,AccountUsage>>; budgets?:Partial<Record<TokenAgent,number>>; projects:{id:string;name:string;used:number;limit:number;blocked:boolean;agents?:Partial<Record<TokenAgent,{tokens:number;reset:number;limit:number;blocked:boolean;error:string}>>;antigravity?:{used:number|null;limit:number;blocked:boolean;reset?:number}}[]}
declare module 'orca' {
  interface PluginRequests {
    'budget.focus': {input:{language:'en'|'ko'};output:{id:string|null}}
    'budget.toggle': {input:{agent:Agent;value:boolean};output:Budget}
    'budget.get': {output:Budget}
    'budget.installHooks': {input:{agent:Agent};output:{registered:number;failed:number}}
    'budget.hookStatus': {input:{agent:Agent};output:HookStatus}
    'budget.reviewCodexHooks': {output:CodexHookReview}
    'budget.approveCodexHooks': {input:{token:string};output:{approved:number;failed:number}}
    'budget.limit': {input:{id:string;limit:number;agent?:Agent};output:Budget}
    'budget.total': {input:{agent:TokenAgent;total:number};output:Budget}
  }
  interface PluginPanelEvents { 'budget.changed': Budget }
}
