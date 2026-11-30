import {defineCheck} from 'orca/testing'
const project = {id:'alpha',name:'Alpha',workspaceIds:['w-a'],limit:20}
function scenario(used:number) {
  return {requests:{'budget.focus':()=>({id:'alpha'}),'budget.get':()=>({enabled:true, ready:true, error:'', reset:1893456000000, account:41, projects:[{...project,used,blocked:used>=20}]})}}
}
export default defineCheck({active:scenario(8.25),blocked:scenario(20)})
