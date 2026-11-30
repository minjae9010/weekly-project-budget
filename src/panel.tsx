import {atom, read, set, plugin, Stack, Row, Heading, Text, Badge, Card, Button, Input, Select, Progress, type PanelContext} from 'orca'
import type {Agent,Budget} from './protocol'
import {Switch, on} from 'orca'
const data=atom<Budget|null>(null), project=atom(''), draft=atom(''), message=atom(''), busy=atom(false)
const format=(n:number)=>Number(n.toFixed(2)).toString()
const focusedProject=atom('')
const provider=atom<Agent>('codex'), totalDraft=atom<string|null>(null)
function followProject(id:string) {
  if (id===read(focusedProject)) return
  set(focusedProject,id)
  set(project,''); set(draft,''); set(message,'')
}
function selectedProject() {
  const projects=read(data)?.projects || []
  return projects.find(p=>p.id===read(project)) ||
    projects.find(p=>p.id===read(focusedProject))
}
export function setup(ctx:PanelContext){
  let revision=0
  async function syncFocus(){
    const current=++revision
    try {
      const {id}=await plugin.request('budget.focus')
      if(current===revision && !ctx.signal.aborted) followProject(id || '')
    } catch(e){if(current===revision && !ctx.signal.aborted) set(message,String(e))}
  }
  ctx.subscriptions.push(on('workspace.changed',syncFocus))
  void syncFocus()
  ctx.subscriptions.push(plugin.on('budget.changed',d=>set(data,d)))
  void plugin.request('budget.get').then(d=>set(data,d)).catch(e=>set(message,String(e.message||e)))
}
async function act(run:()=>Promise<Budget>,success:string){
  if(read(busy)) return
  set(busy,true); set(message,'')
  const origin=selectedProject()?.id
  try {set(data,await run());if(selectedProject()?.id===origin) set(message,success)} catch(e){if(selectedProject()?.id===origin) set(message,e instanceof Error?e.message:String(e))} finally {set(busy,false)}
}
export default function Panel(){
  const d=read(data), list=d?.projects || [], selected=selectedProject()
  const value=read(draft), limit=Number(value), working=read(busy)
  const agent=read(provider), other=agent==='codex'?undefined:selected?.agents?.[agent]
  const cap=other?.limit ?? selected?.limit ?? 20
  const total=agent==='codex'?0:d?.budgets?.[agent]||0
  const editTotal=read(totalDraft)
  const used=agent==='codex'?selected?.used||0:total?100*(other?.tokens||0)/total:0
  const isBlocked=agent==='codex'?selected?.blocked:other?.blocked
  return <Stack gap="md">
    <Heading>프로젝트 예산</Heading>
    <Switch label="전체 에이전트에 예산 적용" checked={d?.enabled ?? true} disabled={!d || working} onChange={value=>act(()=>plugin.request('budget.toggle',{value}),value?'전체 적용을 켰습니다.':'전체 적용을 껐습니다.')}/>
    <Select label="AI 에이전트" value={agent} options={[{value:'codex',label:'Codex'},{value:'claude',label:'Claude Code'},{value:'gemini',label:'Gemini CLI'}]} onChange={v=>{set(provider,v as Agent);set(draft,'');set(totalDraft,null);set(message,'')}}/>
    {(agent==='codex'?d?.error:other?.error) ? <Text tone="danger">{agent==='codex'?d?.error:other?.error}</Text> : null}
    {agent!=='codex'?<Stack gap="xs">
      <Input label="전체 프로젝트 주간 토큰 예산" value={editTotal??String(total)} onChange={v=>set(totalDraft,v)}/>
      <Text muted size="xs">직접 정하는 토큰 총량입니다. 0이면 이 AI의 차단이 꺼집니다. 매주 월요일 0시에 초기화됩니다.</Text>
      <Button variant="outline" disabled={working || !editTotal?.trim() || !Number.isSafeInteger(Number(editTotal)) || Number(editTotal)<0 || Number(editTotal)===total} onPress={()=>act(()=>plugin.request('budget.total',{agent,total:Number(editTotal)}),'토큰 예산을 저장했습니다.')}>토큰 예산 저장</Button>
    </Stack>:null}
    {!d?.ready && !d?.error ? <Text>사용 기록 읽는 중…</Text> : null}
    {d?.ready && !list.length ? <Text>등록된 로컬 프로젝트가 없습니다.</Text> : null}
    {list.length ? <Select label="프로젝트" placeholder="프로젝트 선택" value={selected?.id || ''} options={list.map(p=>({value:p.id,label:p.name}))} onChange={id=>{set(project,id);set(draft,'');set(message,'')}}/> : null}
    {selected ? <Stack gap="md">
      <Card><Stack gap="sm"><Row justify="between"><Text>이번 주 사용량</Text><Badge tone={isBlocked?'danger':'neutral'}>{isBlocked?'한도 도달':'한도 '+cap+'%'}</Badge></Row>
      <Heading>{agent==='codex'?(d?.account==null?'집계 대기':format(used)+'%'):(other?.tokens||0).toLocaleString()+' 토큰'}</Heading>
      <Progress label="프로젝트 예산 소진율" value={Math.min(100,100*used/cap)}/>
      {agent!=='codex'?<Text muted size="xs">프로젝트 배정량 {Math.ceil(total*cap/100).toLocaleString()} 토큰</Text>:d?.reset ? <Text muted size="xs">계정 전체 {d.account}% · {new Date(d.reset).toLocaleString('ko-KR')} 초기화</Text> : <Text muted>이번 주 계정 사용률 기록을 기다리고 있습니다.</Text>}
      </Stack></Card>
      <Input label="주간 한도 (%)" value={value || String(cap)} onChange={v=>set(draft,v)}/>
      <Button variant="outline" disabled={working || !Number.isInteger(limit) || limit<1 || limit>100 || limit===cap} onPress={()=>act(()=>plugin.request('budget.limit',{id:selected.id,limit,agent}),'한도를 저장했습니다.')}>한도 저장</Button>
      <Text muted size="xs">기존 채팅과 터미널에서 요청을 차단하려면 해당 AI의 예산 훅을 등록하세요.</Text>
    </Stack> : null}
    {read(message)?<Text>{read(message)}</Text>:null}
  </Stack>
}
