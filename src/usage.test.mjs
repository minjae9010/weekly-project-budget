import {test,assert} from 'orca/testing'
import {estimate,recordAccount} from './usage.mjs'
import path from 'node:path'
const base=path.resolve('A'), b=path.resolve('B'), now=Date.now(), reset=now+50000
const workspaces=[{projectId:'a',path:base},{projectId:'b',path:b}]
test('splits a shared account delta and ignores an earlier window',()=>{
 const entry=(cwd,at,weight,percent)=>({cwd,at:now+at,weight,percent,reset})
 const samples=[entry(base,-3,0,30),entry(base,-2,3,30),entry(b,-1,1,34)]
 assert.deepEqual(estimate(samples,workspaces,now).used,{a:3,b:1})
 assert.deepEqual(estimate(samples,workspaces,reset+1).used,{})
})

test('a live manual reset wins even while old sessions still report 100%',()=>{
 const old={at:now-1000,cwd:base,weight:5,percent:100,reset}
 const newReset=reset+86400000
 const first=recordAccount(null,{reset:newReset,percent:0,at:now},[old])
 assert.deepEqual(estimate([old],workspaces,now,first),{reset:newReset,account:0,used:{}})
 const fresh=[old,{...old,reset:newReset,percent:0,at:now+10},
   {...old,at:now+15},{...old,reset:newReset+1000,percent:2,at:now+20,cwd:b}]
 const next=recordAccount(first,{reset:newReset,percent:2,at:now+30},fresh)
 assert.deepEqual(estimate(fresh,workspaces,now+30,next),{reset:newReset,account:2,used:{b:2}})
})
test('a confirmed usage drop clears project totals when the reset time stays the same',()=>{
 const entry=(at,percent,cwd)=>({at,percent,cwd,reset,weight:5})
 const samples=[entry(now-4,20,base),entry(now-3,90,base)]
 const high=recordAccount(null,{at:now-2,reset,percent:90},samples)
 const low=recordAccount(high,{at:now,reset,percent:0},samples)
 assert.deepEqual(estimate(samples,workspaces,now,low).used,{})
 const after=[...samples,entry(now+1,90,base),entry(now+2,3,b)]
 const next=recordAccount(low,{at:now+3,reset,percent:3},after)
 assert.deepEqual(estimate(after,workspaces,now+3,next).used,{b:3})
})

test('estimates 5-hour and weekly Codex windows independently from multi-limit snapshots',()=>{
 const fiveHours=5*3600000
 const reset5h=now+3600000, resetWeek=now+86400000
 const samples=[
   {cwd:base,at:now-10000,weight:0,reset:resetWeek,percent:10,
     limits:{'5h':{reset:reset5h,percent:20,minutes:300},weekly:{reset:resetWeek,percent:10,minutes:10080}}},
   {cwd:base,at:now-5000,weight:10,reset:resetWeek,percent:14,
     limits:{'5h':{reset:reset5h,percent:35,minutes:300},weekly:{reset:resetWeek,percent:14,minutes:10080}}},
 ]
 const est5h=estimate(samples,workspaces,now,null,fiveHours,'5h')
 const estWeek=estimate(samples,workspaces,now,null,7*86400000,'weekly')
 assert.deepEqual(est5h.used,{a:15})
 assert.equal(est5h.account,35)
 assert.deepEqual(estWeek.used,{a:4})
 assert.equal(estWeek.account,14)
})
