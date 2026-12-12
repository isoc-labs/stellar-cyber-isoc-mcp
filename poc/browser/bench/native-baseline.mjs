import assert from "node:assert/strict";
import {createServer} from "node:http";
import {once} from "node:events";
import {chromium} from "playwright";
import {createRequire} from "node:module";
import {createBrowserMcpServer} from "../../mcp/browser_mcp_server.mjs";
import {latencyStats} from "../bench_stats.mjs";
import {createEffectGate} from "../effect_gate.mjs";
import {createBrowserNavigation} from "../playwright_navigation.mjs";
import {createSessionArtifacts} from "../session_artifacts.mjs";

const require=createRequire(new URL("../../mcp/package.json",import.meta.url));
const {Client}=require("@modelcontextprotocol/sdk/client/index.js");
const {InMemoryTransport}=require("@modelcontextprotocol/sdk/inMemory.js");

const runs=Number(process.argv[2]??20);
if(!Number.isSafeInteger(runs)||runs<1||process.argv.length>3)
 throw Error("Usage: node poc/browser/bench/native-baseline.mjs [runs]");

const fixture=createServer((_req,res)=>{
 res.writeHead(200,{"Content-Type":"text/html; charset=utf-8","Cache-Control":"no-store"});
 res.end(`<!doctype html><title>Fixture</title><h1>Status</h1><button>Show result</button>
 <script>document.querySelector("button").onclick=()=>{document.querySelector("h1").textContent="Result shown"}</script>`);
});
fixture.listen(0,"127.0.0.1");
await once(fixture,"listening");
const origin="http://127.0.0.1:"+fixture.address().port;
const target={role:"button",name:"Show result"},witness={role:"heading",name:"Result shown"};
const observe={view:"interactive"}, ready={target:{surface:"page",path:"/"},witnesses:[witness],wait_ms:5000};
const navigate={surface:"page",path:"/"}, capture={kind:"viewport"};
const verify=async()=>({authenticated:true});
let browser,client,server,artifacts;
try{
 browser=await chromium.launch({headless:true,chromiumSandbox:true});
 const settings={viewport:{width:1280,height:720},serviceWorkers:"block"};
 const raw=await browser.newPage(settings);
 const reached=await browser.newPage(settings);
 for(const page of [raw,reached])await page.route("**/*",route=>
   new URL(route.request().url()).origin===origin?route.continue():route.abort());
 artifacts=createSessionArtifacts({origin,verify});
 const ui=createBrowserNavigation(reached,origin,verify,{artifacts,effectGate:createEffectGate(),captureAllowed:()=>true});
 ({server}=createBrowserMcpServer({}, {browserControlAvailable:()=>true,browserUi:ui}));
 const [ct,st]=InMemoryTransport.createLinkedPair();
 client=new Client({name:"reach-fixture-benchmark",version:"1"});
 await server.connect(st);
 await client.connect(ct);
 const call=async(op,args)=>{
   const response=await client.callTool({name:"browser_"+op,arguments:args});
   const result=JSON.parse(response.content.find(item=>item.type==="text").text);
   assert.equal(result.status,"OK",JSON.stringify(result).slice(0,500));
   return result.data;
 };
 const strategies={
   playwright:async()=>{
     await raw.goto(origin+"/",{waitUntil:"domcontentloaded"});
     const button=raw.getByRole(target.role,{name:target.name,exact:true});
     await button.waitFor();
     const tree=await raw.locator("body").ariaSnapshot();
     assert.match(tree,/button "Show result"/);
     await button.click();
     await raw.getByRole(witness.role,{name:witness.name,exact:true}).waitFor();
     assert.ok((await raw.screenshot({type:"png",animations:"disabled"})).length);
   },
   reach_individual:async()=>{
     await call("navigate",navigate);
     const projection=await call("observe",observe);
     const control=projection.items.find(item=>item.role===target.role&&item.name===target.name);
     assert.ok(control?.ref);
     await call("act_ref",{kind:"click",revision:projection.revision,ref:control.ref});
     assert.equal((await call("ready",ready)).state,"READY");
     assert.ok((await call("capture",capture)).id);
   },
   reach_batch:async()=>{
     await call("navigate",navigate);
     const result=await call("batch",{steps:[
       {op:"observe",args:observe},
       {op:"act_target",args:{target,kind:"click"}},
       {op:"ready",args:ready},
       {op:"capture",args:capture}
     ]});
     assert.equal(result.complete,true,JSON.stringify(result).slice(0,600));
     assert.equal(result.results[2].data.state,"READY");
     assert.ok(result.results[3].data.id);
   }
 };
 const samples=Object.fromEntries(Object.keys(strategies).map(name=>[name,[]]));
 const methods=Object.entries(strategies);
 // Rotate the execution order. Keep browser launch, MCP initialization and cleanup outside the samples.
 for(let run=0;run<runs;run++){
   for(let offset=0;offset<methods.length;offset++){
     const [name,execute]=methods[(run+offset)%methods.length];
     const start=performance.now();
     await execute();
     samples[name].push(performance.now()-start);
     artifacts.clear();
   }
 }
 const calls={playwright:0,reach_individual:5,reach_batch:2};
 console.table(Object.entries(samples).map(([scenario,times])=>{
   const {count,p50,p95}=latencyStats(times);
   return {scenario,count,mcp_calls:calls[scenario],p50_ms:p50.toFixed(1),p95_ms:p95.toFixed(1)};
 }));
}finally{
 await client?.close();
 await server?.close();
 artifacts?.close();
 await browser?.close();
 fixture.close();
}
