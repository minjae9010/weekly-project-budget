export type TokenAgent = 'claude'|'gemini'
export type Agent = 'codex'|TokenAgent
export type Budget = {enabledAgents:Record<Agent,boolean>; ready:boolean; error:string; reset:number; account:number|null; budgets?:Partial<Record<TokenAgent,number>>; projects:{id:string;name:string;used:number;limit:number;blocked:boolean;agents?:Partial<Record<TokenAgent,{tokens:number;reset:number;limit:number;blocked:boolean;error:string}>>}[]}
declare module 'orca' {
  interface PluginRequests {
    'budget.focus': {input:{language:'en'|'ko'};output:{id:string|null}}
    'budget.toggle': {input:{agent:Agent;value:boolean};output:Budget}
    'budget.get': {output:Budget}
    'budget.limit': {input:{id:string;limit:number;agent?:Agent};output:Budget}
    'budget.total': {input:{agent:TokenAgent;total:number};output:Budget}
  }
  interface PluginPanelEvents { 'budget.changed': Budget }
}
