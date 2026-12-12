import {AsyncLocalStorage} from "node:async_hooks";
import {randomUUID} from "node:crypto";

export const callPhases=Object.freeze([
 "http_receive","authorize","session_lookup","body_parse","route_resolve","queue_wait","browser_dispatch",
 "page_settle","ready_wait","dom_read","observe_build","capture_encode","artifact_store","response_serialize"
]);
const storage=new AsyncLocalStorage();
const rounded=phases=>Object.fromEntries(callPhases.filter(phase=>Object.hasOwn(phases,phase))
 .map(phase=>[phase,Math.round(phases[phase])]));

export const createCallTiming=(phases={})=>({id:randomUUID(),phases:{...phases}});
export const currentCallTiming=()=>storage.getStore()?.call;
export const runCallTiming=(call,run)=>storage.run({call},run);
export const finishCallTiming=call=>({correlation_id:call.id,phase_ms:rounded(call.phases)});

export function startPhase(phase){
 const scope=storage.getStore();
 if(!scope)return ()=>{};
 const start=performance.now();
 return ()=>{
   const ms=performance.now()-start;
   scope.call.phases[phase]=(scope.call.phases[phase]??0)+ms;
   if(scope.step)scope.step[phase]=(scope.step[phase]??0)+ms;
 };
}

export function measurePhase(phase,run){
 const end=startPhase(phase);
 try{
   const result=run();
   if(result instanceof Promise)return result.finally(end);
   end();
   return result;
 }catch(error){end();throw error;}
}

export async function timedStep(run){
 const scope=storage.getStore();
 const step={};
 const result=await storage.run({call:scope?.call??createCallTiming(),step},()=>measurePhase("browser_dispatch",run));
 return {...result,phase_ms:rounded(step)};
}
