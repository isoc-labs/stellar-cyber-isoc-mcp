import {credentialSelector} from "./page_extract.mjs";
// Action outcome facts for one page. Reports what was observed after a native dispatch; it never decides that
// an action "succeeded". Facts: document_changed (new document), route_changed (same document, new URL),
// dom_changed (mutations were seen), loading (requests in flight or mutations inside the quiet period).
// A same-document History API change fires framenavigated but does not change performance.timeOrigin, so the
// time origin, not the navigation event, separates a route change from a document change.
const ignoredTypes=new Set(["websocket","eventsource","media","ping"]);
const observer=`(()=>{const key="__isocOutcome";if(window[key])return window[key].count;
const state={count:0,last:performance.now()};const stamp=()=>{state.count+=1;state.last=performance.now();};
new MutationObserver(stamp).observe(document,{subtree:true,childList:true,attributes:true,characterData:true});
window[key]=state;return 0;})()`;
const read=`(()=>{const s=window.__isocOutcome;return {origin:performance.timeOrigin,documentUrl:performance.getEntriesByType("navigation")[0]?.name,count:s?s.count:-1,idle:s?performance.now()-s.last:-1,loading:document.readyState!=="complete"};})()`;

// Fixed vocabulary shared by explicit navigation and reference activation.
export function navigationOutcome({matched,changed,pending,ready,dispatched,failed}){
 if(failed)return "failed";
 if(matched)return ready?"content_ready":"destination_reached";
 if(changed)return "wrong_destination";
 if(pending)return "in_progress";
 return dispatched?"outcome_unverified":"failed";
}

const readReadiness=`(()=>{
 const visible=node=>{
  const box=node.getBoundingClientRect();
  return box.width>0&&box.height>0&&node.checkVisibility({visibilityProperty:true,opacityProperty:true});
 };
 const images=[...document.images].some(image=>{
  if(image.complete||!visible(image))return false;
  const box=image.getBoundingClientRect();
  return box.right>0&&box.bottom>0&&box.top<innerHeight&&box.left<innerWidth;
 });
 const indicator=[...document.querySelectorAll('[aria-busy="true"],[role="progressbar"],progress:not([value]),[class*="spinner" i],[class*="skeleton" i]')]
   .some(node=>!node.closest('[aria-hidden="true"],[hidden]')&&!node.closest(${JSON.stringify(credentialSelector)})&&visible(node));
 const root=document.documentElement,body=document.body;
 const bounds=body?.getBoundingClientRect();
 const moving=document.getAnimations().some(animation=>animation.playState==="running"&&
  animation.effect?.getKeyframes?.().some(frame=>Object.keys(frame).some(key=>
   /^(width|height|margin|padding|top|left|right|bottom|inset|transform|translate|scale|rotate|flex|grid)/u.test(key))));
 return {moving,document:document.readyState!=="loading",images,fonts:document.fonts?.status==="loading",indicator,
  layout:[root?.scrollWidth,root?.scrollHeight,bounds?.x,bounds?.y,bounds?.width,bounds?.height].join(",")};
})()`;

export function createOutcomeTracker(page,{staleRequestMs=15000,now=()=>Date.now(),mainDocumentResponse=()=>null}={}){
 const pending=new Map();
 // When a request the tracker counts last started or ended. An action that asks for request quiet is settled only
 // after quietMs without any, so a request an event handler or a debounce timer starts a moment after the dispatch is
 // still seen; the window is the tracker's own quiet period, not a second wait after it.
 let lastRequestAt=now(),lastRoute=null,lastActionAt=null,lastDownloadAt=-Infinity;
 const appPending=(since,address)=>{
  const origin=new URL(address).origin;
  // A request open longer than staleRequestMs (a long poll, an abandoned fetch) is background traffic, not data the
  // page is still waiting for, as in the action settle.
  const cutoff=now()-staleRequestMs;
  for(const [request,started] of pending){
   if(started<since||started<cutoff||!["xhr","fetch"].includes(request.resourceType()))continue;
   try{if(typeof request.url!=="function"||new URL(request.url()).origin===origin)return true;}catch{}
  }
  return false;
 };
 const sample=async(task,limitMs)=>{
  let timer;
  try{
   return await Promise.race([task,new Promise(resolve=>{timer=setTimeout(()=>resolve(null),limitMs);})]);
  }finally{clearTimeout(timer);}
 };
 const readiness=async({since=lastActionAt??-Infinity}={})=>{
  const [surface,activity]=await Promise.all([page.evaluate(readReadiness).catch(()=>null),probe()]);
  return {surface,activity,requests:appPending(since,page.url())};
 };
 // Frames that asked for a new document and have not committed it yet. framenavigated also fires for History API and
 // hash changes, which keep the document and its requests, so only a frame in this set abandons its requests.
 const navigating=new WeakMap(),order=new WeakMap();
 let sequence=0;
 const navigationFrame=request=>{
  try{if(request.isNavigationRequest?.()===true)return request.frame();}catch{}
  return null;
 };
 const onRequest=request=>{
  if(ignoredTypes.has(request.resourceType()))return;
  pending.set(request,now());lastRequestAt=now();
  // Order, not the clock, says which requests a navigation abandons: several can start in the same millisecond.
  order.set(request,++sequence);
  const frame=navigationFrame(request);
  if(frame!==null&&typeof frame==="object")navigating.set(frame,sequence);
 };
 const onDone=request=>{if(pending.delete(request))lastRequestAt=now();};
 const onFailed=request=>{
  // A cancelled or failed navigation commits nothing, so it must not mark the frame for a later same-document change.
  const frame=navigationFrame(request);
  if(frame!==null&&typeof frame==="object")navigating.delete(frame);
  onDone(request);
 };
 // A navigating frame abandons its own subresource requests; Chromium does not always report them as finished or
 // failed, so they would otherwise count as in flight until the stale cutoff.
 const onNavigated=frame=>{
  // Playwright emits this for committed documents and same-document pushState,
  // replaceState, history traversal and fragment changes.
  if(frame===page.mainFrame?.())lastRoute={url:page.url(),at:now()};
  if(!navigating.has(frame))return;
  const started=navigating.get(frame);
  navigating.delete(frame);
  for(const request of pending.keys()){
   if((order.get(request)??0)>=started)continue;
   if(request.resourceType()==="document")continue;
   let owner=null;
   try{owner=request.frame();}catch{}
   if(owner===null||owner===frame)pending.delete(request);
  }
 };
 const onDownload=()=>{lastDownloadAt=now();};
 page.on("request",onRequest);page.on("requestfinished",onDone);page.on("requestfailed",onFailed);page.on("framenavigated",onNavigated);
 page.on("download",onDownload);
 const inFlight=()=>{
  const cutoff=now()-staleRequestMs;
  let count=0;
  for(const [request,started] of pending){
   if(started<cutoff)continue;
   count+=1;void request;
  }
  return count;
 };
 const probe=async()=>{
  try{return await page.evaluate(read);}catch{return null;}
 };

 // Call immediately before the native dispatch.
 async function begin(){
  let origin=null,count=0;
  try{await page.evaluate(observer);const value=await page.evaluate(read);origin=value.origin;count=value.count;}catch{}
  return {url:page.url(),origin,count,startedAt:now(),responseSequence:mainDocumentResponse()?.sequence??0};
 }

 // Call after the dispatch. Waits for a quiet period (no request in flight, no mutation) or maxMs.
 async function settle(mark,{quietMs=400,maxMs=3000,requestQuiet=false}={}){
  const began=now(),deadline=began+maxMs;
  const requestsQuiet=()=>!requestQuiet||now()-Math.max(lastRequestAt,began)>=quietMs;
  let value=null,quietSince=null;
  for(;;){
   value=await probe();
   const busy=inFlight()>0||!requestsQuiet()||(value!==null&&(value.loading||(value.idle>=0&&value.idle<quietMs)));
   if(busy)quietSince=null;else{
    quietSince??=now();
    // With request quiet both clocks already measure a duration of quietMs, so no further confirmation is added.
    if(requestQuiet||now()-quietSince>=Math.min(quietMs,150))break;
   }
   if(now()>=deadline)break;
   await new Promise(resolve=>setTimeout(resolve,50));
  }
  const url=page.url();
  const unreadable=value===null;
  const documentChanged=!unreadable&&mark.origin!==null&&value.origin!==mark.origin;
  const sameDocument=!unreadable&&mark.origin!==null&&value.origin===mark.origin;
  const stillBusy=inFlight()>0||!requestsQuiet()||(value!==null&&(value.loading||(value.idle>=0&&value.idle<quietMs)));
  const response=mainDocumentResponse(value?.documentUrl);
  return {
   dispatched:true,
   document_changed:documentChanged,
   http_status:documentChanged&&response?.sequence>mark.responseSequence?response.status??null:null,
   route_changed:sameDocument&&url!==mark.url,
   dom_changed:!documentChanged&&value!==null&&value.count>mark.count,
   loading:stillBusy,
   url_before:mark.url,
   url_after:url,
   waited_ms:now()-mark.startedAt
  };
 }

 async function settleDestination(mark,{matches,maxMs,dispatchMs,quietMs=400,waitForReady=false}){
  const deadline=performance.now()+maxMs;
  let url,readinessState,ready=false,urlMs=null,layout=null;
  const recordUrl=address=>{
   if(address!==mark.url&&urlMs===null)urlMs=Math.max(0,(lastRoute?.url===address?lastRoute.at:now())-mark.startedAt);
  };
  const waitForChange=delay=>new Promise(resolve=>{
   const finished=frame=>{
    if(frame&&frame!==page.mainFrame?.())return;
    clearTimeout(timer);
    page.off("framenavigated",finished);
    resolve();
   };
   const timer=setTimeout(finished,delay);
   page.on("framenavigated",finished);
  });
  do{
   url=page.url();
   recordUrl(url);
   const remaining=Math.max(0,deadline-performance.now());
   readinessState=remaining?await sample(readiness({since:mark.startedAt}),remaining):null;
   if(!readinessState)break;
   const {surface,activity,requests}=readinessState;
   const sampled=typeof surface?.document==="boolean"?
     surface.document&&!surface.moving&&surface.layout===layout&&!surface.images&&!surface.fonts:
     activity?.loading===false&&typeof activity?.idle==="number";
   const quiet=activity?.idle>=quietMs||activity?.idle===-1;
   layout=surface?.layout;
   ready=Boolean(sampled&&!surface?.indicator&&!requests&&quiet&&
     now()-Math.max(mark.startedAt,lastRequestAt)>=quietMs);
   // A matched route is already conclusive. Report readiness if available without
   // holding the action behind unrelated resources or a slow application fetch.
   if(matches(url)&&(!waitForReady||ready))break;
   if(!matches(url)&&url!==mark.url&&ready)break;
   // A link answered with a file starts a download in place of a document: once that navigation has ended and the page
   // kept its address, nothing will arrive and waiting only runs out the budget. The destination stays unverified; the
   // file transfer reports what was received.
   if(lastDownloadAt>=mark.startedAt&&url===mark.url&&!navigating.has(page.mainFrame?.()))break;
   const left=deadline-performance.now();
   if(left<=0)break;
   if(page.url()===url)await waitForChange(Math.min(50,left));
  }while(performance.now()<deadline);
  const lastUrl=page.url();
  recordUrl(lastUrl);
  if(lastUrl!==url)ready=false;
  const activity=readinessState?.activity;
  const documentChanged=activity!=null&&mark.origin!==null&&activity.origin!==mark.origin;
  const response=mainDocumentResponse(activity?.documentUrl);
  const navigationPending=navigating.has(page.mainFrame?.());
  const pending=navigationPending||readinessState?.requests||readinessState?.surface?.indicator;
  const facts={
   document_changed:documentChanged,
   http_status:documentChanged&&response?.sequence>mark.responseSequence?response.status??null:null,
   route_changed:activity!=null&&mark.origin!==null&&activity.origin===mark.origin&&lastUrl!==mark.url,
   dom_changed:!documentChanged&&activity!=null&&activity.count>mark.count,
   loading:!ready,
   url_before:mark.url,url_after:lastUrl,waited_ms:now()-mark.startedAt
  };
  return {facts,outcome:navigationOutcome({matched:matches(lastUrl),changed:!navigationPending&&(lastUrl!==mark.url||documentChanged),
    pending,ready,dispatched:true,failed:facts.http_status>=400}),
   phase_ms:{dispatch:dispatchMs,url_change:urlMs,ready:ready&&matches(lastUrl)?now()-mark.startedAt:null}};
 }

 function dispose(){
  page.off("request",onRequest);page.off("requestfinished",onDone);page.off("requestfailed",onFailed);page.off("framenavigated",onNavigated);
  page.off("download",onDownload);
  pending.clear();
 }
 // What the page is doing right now, for a reader that wants to know whether what it just read can still change:
 // the document has not finished loading, or requests it started are still in flight. It never waits and never decides.
 async function loadingSignals(){
  const value=await probe();
  const signals=[];
  if(value!==null&&value.loading)signals.push("document_loading");
  if(inFlight()>0)signals.push("requests_in_flight");
  return signals;
 }
 return Object.freeze({begin,settle,settleDestination,inFlight,loadingSignals,readiness,
  dispatched:mark=>{if(mark)lastActionAt=mark.startedAt;},dispose});
}
