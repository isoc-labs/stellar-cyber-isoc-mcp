// Product-owned DOM extractors for the adaptive observation views (overview, content, rows).
// They read text, structure and geometry only: form control values, credential fields and hidden content are
// never read, and no caller-supplied script runs. Costs are proportional to the part of the page requested
// (about 25 ms per 50 table rows measured), unlike a full accessibility snapshot of a dense page.
export const credentialSelector='input[type="password"], input[autocomplete*="password"], input[autocomplete="one-time-code"]';
export const contentPageSize=20000;
export const contentLinksDefault=false;
export const rowLimits=Object.freeze({default:50,max:200});
const skipSelector="script,style,noscript,template,input,textarea,select,option,[hidden],[aria-hidden='true'],"+credentialSelector;

// The functions below are serialized into the page; they must not close over module scope.
function pageOverview([skip,credentials]){
 const visible=element=>{
  const style=getComputedStyle(element);
  if(style.display==="none"||style.visibility==="hidden")return false;
  const box=element.getBoundingClientRect();
  return box.width>0||box.height>0||element.tagName==="BODY";
 };
 const text=element=>{
  const copy=element.cloneNode(true);
  for(const child of copy.querySelectorAll(skip))child.remove();
  return (copy.textContent??"").replace(/\s+/gu," ").trim().slice(0,160);
 };
 const all=[...document.querySelectorAll("*")];
 const count=selector=>all.filter(element=>element.matches(selector)&&visible(element)).length;
 const scroll=[];
 let scrollCapped=false;
 for(const element of all){
  if(element===document.documentElement||element===document.body)continue;
  const style=getComputedStyle(element);
  if(!/(auto|scroll)/u.test(style.overflowY)||element.scrollHeight<=element.clientHeight+4||!visible(element))continue;
  if(element.closest(skip))continue;
  if(scroll.length>=20){scrollCapped=true;break;}
  scroll.push({tag:element.tagName.toLowerCase(),role:element.getAttribute("role")||undefined,
   label:(element.getAttribute("aria-label")||element.id||"").slice(0,80)||undefined,
   scroll_top:Math.round(element.scrollTop),scroll_height:element.scrollHeight,client_height:element.clientHeight});
 }
 const root=document.scrollingElement??document.documentElement;
 const headings=[...document.querySelectorAll("h1,h2,h3,[role=heading]")].filter(element=>!element.closest(skip)&&visible(element));
 const landmarks=[...document.querySelectorAll("header,nav,main,aside,footer,[role=banner],[role=navigation],[role=main],[role=complementary],[role=contentinfo],[role=search]")]
  .filter(element=>!element.closest(skip)&&visible(element));
 return {
  title:document.title.slice(0,200),
  path:location.pathname.slice(0,300),
  headings:headings.slice(0,40)
   .map(element=>({level:Number(element.getAttribute("aria-level")||element.tagName.slice(1))||2,text:text(element)})),
  landmarks:landmarks.slice(0,20).map(element=>({role:element.getAttribute("role")||element.tagName.toLowerCase(),label:(element.getAttribute("aria-label")||"").slice(0,80)||undefined})),
  counts:{
   interactive:count("a[href],button,input:not([type=hidden]),select,textarea,summary,[role=button],[role=link],[role=tab],[role=menuitem],[role=checkbox],[role=switch],[role=combobox],[role=textbox]"),
   tables:count("table,[role=table],[role=grid],[role=treegrid],.ag-root"),
   frames:document.querySelectorAll("iframe,frame").length,
   canvases:count("canvas"),
   svg:count("svg"),
   images:count("img"),
   forms:count("form"),
   credential_fields:document.querySelectorAll(credentials).length,
   dom_nodes:all.length,
   busy_regions:all.filter(element=>element.matches('[aria-busy="true"]')&&!element.closest(skip)&&visible(element)).length
  },
  scroll:{top:Math.round(root.scrollTop),height:root.scrollHeight,viewport:root.clientHeight},
  scroll_containers:scroll,
  truncated:scrollCapped||headings.length>40||landmarks.length>20
 };
}

function pageContent(root,[skip]){
 if(!root.isConnected)return null;
 if(root.closest(skip))return {text:"",links:[],links_truncated:false};
 const visible=element=>{
  for(let node=element;node&&node!==document.documentElement;node=node.parentElement){
   const style=getComputedStyle(node);
   if(style.display==="none"||style.visibility==="hidden")return false;
  }
  return true;
 };
 const blockOf=node=>{
  for(let element=node.parentElement;element;element=element.parentElement){
   const display=getComputedStyle(element).display;
   if(!display.startsWith("inline")||element===root)return element;
  }
  return root;
 };
 const lines=[],order=new Map();
 const walker=document.createTreeWalker(root,NodeFilter.SHOW_TEXT,{acceptNode:node=>{
  const parent=node.parentElement;
  if(!parent||!node.nodeValue||parent.closest(skip))return NodeFilter.FILTER_REJECT;
  return NodeFilter.FILTER_ACCEPT;
 }});
 for(let node=walker.nextNode();node;node=walker.nextNode()){
  if(!visible(node.parentElement))continue;
  const block=blockOf(node);
  let entry=order.get(block);
  // Whitespace between inline siblings is kept, but whitespace alone never opens a line.
  if(!entry){
   if(!node.nodeValue.trim())continue;
   entry={block,text:""};order.set(block,entry);lines.push(entry);
  }
  entry.text+=node.nodeValue;
 }
 const out=[];
 let row=null,rowText=[];
 const flushRow=()=>{if(rowText.length)out.push(rowText.join(" | "));rowText=[];row=null;};
 for(const {block,text} of lines){
  const clean=text.replace(/\s+/gu," ").trim();
  if(!clean)continue;
  const cell=block.closest("td,th,[role=cell],[role=gridcell],[role=columnheader]");
  if(cell){
   const owner=cell.closest("tr,[role=row]");
   if(owner!==row){flushRow();row=owner;}
   rowText.push(clean);
   continue;
  }
  flushRow();
  const level=/^H([1-6])$/u.test(block.tagName)?Number(block.tagName[1]):block.getAttribute("role")==="heading"?Number(block.getAttribute("aria-level")||2):0;
  out.push(Number.isInteger(level)&&level>=1&&level<=6?"#".repeat(level)+" "+clean:block.tagName==="LI"?"- "+clean:clean);
 }
 flushRow();
 const anchors=[...(root.matches("a[href]")?[root]:[]),...root.querySelectorAll("a[href]")]
  .filter(element=>!element.closest(skip)&&visible(element));
 const links=anchors.slice(0,200).map(element=>{
  const copy=element.cloneNode(true);
  for(const child of copy.querySelectorAll(skip))child.remove();
  const text=(copy.textContent||element.getAttribute("aria-label")||"").replace(/\s+/gu," ").trim().slice(0,120);
  let href;
  try{href=new URL(element.getAttribute("href"),element.baseURI);}catch{return null;}
  if(!["https:","http:"].includes(href.protocol))return null;
  href.username="";
  href.password="";
  return text?{text,href:href.href}:null;
 }).filter(Boolean);
 return {text:out.join("\n"),links,links_truncated:anchors.length>200};
}

function pageRows([skip,{index,start,count}]){
 const tableSelector="table,[role=table],[role=grid],[role=treegrid],.ag-root";
 const rowSelector="tr,[role=row],.ag-row,.ag-header-row";
 const cellSelector="th,td,[role=cell],[role=gridcell],[role=columnheader],[role=rowheader],.ag-header-cell,.ag-cell";
 const controls='button,input,textarea,select,[role=button],[role=menu],[role=menuitem],[role=menuitemcheckbox],'+
  '[role=menuitemradio],[role=checkbox],[role=radio],[role=switch],[role=combobox]';
 const excluded=skip+","+controls+",[inert],[data-secret]";
 const displayed=new WeakMap();
 const visible=element=>{
  if(!element)return true;
  if(displayed.has(element))return displayed.get(element);
  const style=getComputedStyle(element);
  const shown=style.display!=="none"&&style.visibility!=="hidden"&&style.visibility!=="collapse"&&
   visible(element.parentElement);
  displayed.set(element,shown);
  return shown;
 };
 const eligible=(node,omit=excluded)=>!node.closest(omit)&&visible(node);
 const tables=[...document.querySelectorAll(tableSelector)].filter(table=>eligible(table,skip));
 const table=tables[index];
 if(!table)return {status:"NOT_FOUND",tables:tables.length};
 const normalized=text=>(text??"").replace(/\s+/gu," ").trim().slice(0,300);
 const textOf=(element,reference=false)=>{
  if(!reference&&!eligible(element))return "";
  const walker=document.createTreeWalker(element,NodeFilter.SHOW_TEXT);
  let text="";
  for(let node=walker.nextNode();node;node=walker.nextNode()){
   const parent=node.parentElement;
   // Explicitly referenced accessible text can be visually hidden, but must obey the same
   // sensitive-node and action-control exclusions.
   if(reference?!parent.closest(excluded):eligible(parent))text+=node.nodeValue;
  }
  return normalized(text);
 };
 const cellText=element=>{
  if(!eligible(element))return "";
  const text=textOf(element);
  if(text)return text;
  const names=new Set();
  const add=value=>{const name=normalized(value);if(name)names.add(name);};
  const named=node=>{
   if(!eligible(node))return;
   for(const attribute of ["aria-labelledby","aria-describedby"]){
    for(const id of (node.getAttribute(attribute)??"").split(/\s+/u).filter(Boolean)){
     const target=document.getElementById(id);
     if(target)add(textOf(target,true));
    }
   }
   add(node.getAttribute("aria-label"));
   add(node.getAttribute("title"));
   if(node.matches("img,area,[role=img]"))add(node.getAttribute("alt"));
   if(node.localName==="svg")add(node.querySelector(":scope > title")?.textContent);
  };
  named(element);
  for(const node of element.querySelectorAll("[aria-label],[aria-labelledby],[aria-describedby],[title],img[alt],svg"))named(node);
  return normalized([...names].join(", "));
 };
 const owns=node=>node.closest(tableSelector)===table;
 const cellsOf=row=>[...row.querySelectorAll(cellSelector)].filter(cell=>owns(cell)&&
  cell.closest(rowSelector)===row&&cell.parentElement.closest(cellSelector)?.closest(rowSelector)!==row);
 const rowElements=[...table.querySelectorAll(rowSelector)].filter(row=>owns(row)&&eligible(row,skip));
 const rows=rowElements.map(row=>({row,cells:cellsOf(row)}));
 const isColumnHeader=cell=>cell.matches("[role=columnheader],.ag-header-cell")||
  cell.localName==="th"&&cell.getAttribute("scope")!=="row"&&cell.getAttribute("role")!=="rowheader";
 const isHeader=({row,cells})=>!!row.closest("thead")||row.matches(".ag-header-row")||
  cells.some(cell=>cell.matches("[role=columnheader],.ag-header-cell"))||
  cells.length>0&&cells.every(isColumnHeader);
 const headers=rows.filter(isHeader);
 const head=headers.find(({cells})=>cells.some(isColumnHeader))??headers[0];
 const columns=head?.cells.map(cellText)??[];
 const columnIds=new Map(),columnIndexes=new Map();
 for(const [index,cell] of (head?.cells??[]).entries()){
  if(cell.hasAttribute("col-id"))columnIds.set(cell.getAttribute("col-id"),index);
  if(cell.hasAttribute("aria-colindex"))columnIndexes.set(cell.getAttribute("aria-colindex"),index);
 }
 const values=cells=>{
  if(!columns.length)return cells.map(cellText);
  const mapped=Array(columns.length).fill("");
  for(const [index,cell] of cells.entries()){
   const column=columnIds.get(cell.getAttribute("col-id"))??columnIndexes.get(cell.getAttribute("aria-colindex"))??index;
   mapped[column]=cellText(cell);
  }
  return mapped;
 };
 const declared=Number(table.getAttribute("aria-rowcount"));
 const repeatedHeader=cells=>columns.some(Boolean)&&cells.length===columns.length&&
  cells.every((value,index)=>value===columns[index]);
 const body=[];
 for(const row of rows){
  if(isHeader(row))continue;
  const cells=values(row.cells);
  if(!cells.some(Boolean)||declared>0&&repeatedHeader(cells))continue;
  body.push(cells);
 }
 const total=body.length;
 const slice=body.slice(start,start+count).map((cells,offset)=>({row_index:start+offset,cells}));
 const declaredData=declared>0?Math.max(0,declared-(head?1:0)):0;
 const virtualized=declared>rows.length;
 return {
  status:"OK",
  table_index:index,tables:tables.length,
  caption:table.caption?textOf(table.caption).slice(0,200)||undefined:undefined,
  columns,rows:slice,rendered_rows:total,
  total_rows:virtualized?Math.max(declaredData,total):total,
  virtualized
 };
}

const revisionOf=async text=>{
 const {createHash}=await import("node:crypto");
 return createHash("sha256").update(text,"utf8").digest("hex").slice(0,16);
};

export async function extractOverview(target){
 return target.evaluate(pageOverview,[skipSelector,credentialSelector]);
}

// Revision-checked text pagination (same contract as the existing Web MCP: revision, offset, next_offset, complete).
export async function extractContent(target,{offset=0,limit=contentPageSize,revision=null,scoped=false,links:includeLinks=contentLinksDefault}={}){
 if(!Number.isSafeInteger(offset)||offset<0||!Number.isSafeInteger(limit)||limit<1||limit>contentPageSize)return {status:"INVALID_INPUT"};
 const result=scoped?
  await target.evaluate(pageContent,[skipSelector],{timeout:2000}):
  await target.locator("body").evaluate(pageContent,[skipSelector],{timeout:2000});
 if(!result)return {status:"STALE_REFERENCE",data:{reason:"element_gone"}};
 const {text,links,links_truncated}=result;
 // Links remain part of the revision even when the response omits them.
 const current=await revisionOf(JSON.stringify([text,links,links_truncated]));
 if(revision!==null&&revision!==current)return {status:"REVISION_CHANGED",revision:current,total_chars:text.length};
 if(offset>text.length)return {status:"INVALID_OFFSET",revision:current,total_chars:text.length};
 const end=Math.min(text.length,offset+limit);
 return {status:"OK",revision:current,offset,next_offset:end<text.length?end:null,complete:end>=text.length,total_chars:text.length,
  text:text.slice(offset,end),...(includeLinks&&offset===0?{links,links_truncated}:{})};
}

export async function extractRows(target,{table=0,cursor=0,limit=rowLimits.default}={}){
 if(![table,cursor,limit].every(Number.isSafeInteger)||table<0||cursor<0||limit<1||limit>rowLimits.max)return {status:"INVALID_INPUT"};
 const result=await target.evaluate(pageRows,[skipSelector,{index:table,start:cursor,count:limit}]);
 if(result.status!=="OK")return result;
 const next=cursor+result.rows.length;
 return {...result,cursor,next_cursor:next<result.rendered_rows?next:null,complete:next>=result.rendered_rows&&!result.virtualized};
}
