import path from 'node:path';
import { setImmediate as yieldThread } from 'node:timers/promises';
import { analyzeDecisionItems, blocksOf, decisionSettings, parseDecisionItems, pendingRows, dispositionOf, openWork } from './decisions.mjs';
import { parseNativeRecord } from './native-record.mjs';
import { readPlanOwnership } from './pickup.mjs';
import { SourceEditError } from './source-editor.mjs';
import { inQuestionScope, openQuestionRows, planQuestions, questionSettings, questionText } from './questions.mjs';

const nativeKey=doc=>`${doc}#native`,decisionKey=row=>`${row.doc}#${row.line}:${row.id??''}`,questionKey=row=>`${row.path}#question:${row.number}`;
const detached=value=>JSON.parse(JSON.stringify(value));
export function createRecordLibrary({config,library,readSource}) {
  const settings=decisionSettings(config.raw?.decisions??{}),questionRules=questionSettings(config.raw?.questions);
  let documents=[],decisions=[],lastScan=0,pending,unavailable=0;
  const allowed=file=>typeof file==='string'&&!path.isAbsolute(file)&&!file.split(/[\\/]/).some(p=>p==='..'||p==='prompts'||p==='.git'||config.excludeDirs?.has(p));
  async function refresh(context,force=false){
    if(pending){await pending;return refresh(context);}
    if(!force&&lastScan&&Date.now()-lastScan<15_000)return;
    const observedInvalidation=invalidation;
    pending=(async()=>{
      await library.refresh(force);const nextDocuments=await library.all(),sources=[],records=[],native=[],questions=[];let nextUnavailable=0;
      for(const [index,doc] of nextDocuments.entries()){
        const legacy=(settings.types.includes(doc.type)||doc.type==='untyped')&&!doc.archived&&(!settings.paths||[].concat(settings.paths).some(p=>doc.path===p||doc.path.startsWith(p.replace(/\/$/,'')+'/')));
        const asks=!doc.archived&&doc.type!=='decision'&&inQuestionScope(doc.path,doc.type==='untyped'?null:doc.type,questionRules);
        if(!legacy&&!asks&&doc.type!=='decision')continue;
        try{
          const opened=readSource(context,doc.path);
          if(doc.type==='decision'){
            const parsed=parseNativeRecord(opened.source),relations=parsed.record?.record_data?.relations;
            native.push({key:parsed.record?.id??nativeKey(doc.path),native:true,kind:doc.type,id:parsed.record?.id??doc.path,title:parsed.record?.question??doc.title,question:parsed.record?.question??doc.title,status:parsed.record?.status??doc.status,hints:(Array.isArray(relations)?relations:[]).map(r=>r?.target?.path).filter(allowed),path:doc.path,line:1,editable:false,diagnostics:parsed.diagnostics});
          }else{
            // Open questions sit beside the decision records, each with the
            // open boxes that wait on it, read as `runlist questions` reads them.
            if(asks)questions.push(...detached(openQuestionRows(doc.path,opened.source,questionRules).map(q=>({key:questionKey(q),kind:'question',id:q.id,number:q.number,title:q.title,question:q.title,status:'open',path:q.path,line:q.line,boxes:q.boxes,nextStep:q.nextStep,blocks:q.held.map(b=>({doc:q.path,line:b.line,text:b.text})),searchText:questionText(opened.source,q)}))));
            if(!legacy)continue;
            // Parse and detach this file's useful fragments before moving on.
            // Neither sliced strings nor a corpus-sized source array survive.
            records.push(...detached(parseDecisionItems(opened.source,settings).map(item=>({...item,doc:doc.path,docTitle:doc.title}))));
            sources.push(detached({path:doc.path,work:openWork(opened.source)}));
          }
        }catch{nextUnavailable++;}
        if(index%12===0)await yieldThread();
      }
      const identities=new Map();for(const row of native)identities.set(row.id,(identities.get(row.id)??0)+1);
      for(const row of native)if(identities.get(row.id)>1){row.duplicate=true;row.key=nativeKey(row.path);}
      const items=analyzeDecisionItems(records,settings),blocks=blocksOf(items,sources,items),byLocation=new Map(items.map(i=>[`${i.doc}:${i.line}`,i]));
      const nextDecisions=pendingRows(items,{all:true,blocks}).map(row=>({...row,key:decisionKey(row),kind:'decision',path:row.doc,searchText:byLocation.get(`${row.doc}:${row.line}`)?.text,peers:(byLocation.get(`${row.doc}:${row.line}`)?.peers??[]).map(p=>({doc:p.doc,line:p.line,id:p.id,status:p.effective})),title:row.question||row.id,status:row.disposition??'unknown'}));
      for(const item of items.filter(i=>!i.id))nextDecisions.push({key:decisionKey(item),kind:'decision',path:item.doc,line:item.line,id:null,title:'Unnamed decision',question:'Unnamed decision',status:item.effective??'unknown',missing:item.missing});
      nextDecisions.push(...native);
      // A numbered item the decisions reader also takes for a record is listed once, as that record.
      const recorded=new Set(nextDecisions.map(row=>`${row.path}:${row.line}`));
      nextDecisions.push(...questions.filter(q=>!recorded.has(`${q.path}:${q.line}`)));
      // Detach substring-backed record text too. Peer bodies are read on demand;
      // the analysis graph and full documents belong only to this refresh.
      decisions=nextDecisions.map(detached);
      documents=nextDocuments;unavailable=nextUnavailable;lastScan=observedInvalidation===invalidation?Date.now():0;
    })().finally(()=>{pending=null;});await pending;if(!lastScan)return refresh(context);
  }
  function connections(row,context){
    const paths=new Set([row.path,...(row.hints??[]),...(row.blocks??[]).map(b=>b.doc),...(row.peers??[]).map(p=>p.doc)]);
    const links=documents.filter(doc=>paths.has(doc.path));
    for(const doc of [...links])for(const relation of library.relations(doc.path,{parent_plan:doc.parents},''))if(relation.label==='Parent hub'&&relation.target&&!links.some(l=>l.path===relation.target.path))links.push(relation.target);
    return links.map(({path,title,type,kind,status})=>({path,title,type,kind,status}));
  }
  async function query(context,kind,params){
    await refresh(context,params.get('refresh')==='1');
    const all=decisions,words=(params.get('q')??'').slice(0,500).toLowerCase().trim().split(/\s+/).filter(Boolean),status=params.get('status')??'pending',scope=params.get('scope')??'';
    let rows=all.filter(row=>(!status||status==='pending'?(!status||['open','held'].includes(row.status)):row.status===status)&&(!scope||row.path===scope||connections(row,context).some(c=>c.path===scope))&&words.every(word=>`${row.id} ${row.title} ${row.question??''} ${row.path} ${row.status} ${row.text??''} ${row.searchText??''}`.toLowerCase().includes(word)));
    rows.sort((a,b)=>String(a.id??'').localeCompare(String(b.id??''),'en',{numeric:true})||a.path.localeCompare(b.path));
    const sourcePaths=new Set(all.flatMap(row=>[row.path,...(row.peers??[]).map(p=>p.doc),...(row.blocks??[]).map(b=>b.doc),...(row.hints??[])]));
    const offset=Math.max(0,Math.min(Number(params.get('offset'))||0,Math.max(0,Math.floor((rows.length-1)/50)*50))),limit=50;
    return {records:rows.slice(offset,offset+limit).map(row=>({key:row.key,kind:row.kind,id:row.id,title:row.title,status:row.status,path:row.path,line:row.line,native:row.native,missing:row.missing,boxes:row.boxes})),total:rows.length,offset,hasMore:offset+limit<rows.length,counts:{decisions:decisions.filter(d=>['open','held'].includes(d.status)).length},scopes:documents.filter(d=>sourcePaths.has(d.path)||d.kind==='hub').map(d=>({path:d.path,title:d.title})),unavailable};
  }
  async function detail(context,kind,key){
    await refresh(context);const row=decisions.find(row=>row.key===key);
    if(!row)throw new SourceEditError('record-not-found','This record is unavailable. Refresh the list.');
    const peers=row.native?[]:(row.peers??[]);
    const links=connections(row,context);
    if(row.native){const opened=readSource(context,row.path),parsed=parseNativeRecord(opened.source),claim=readPlanOwnership(row.path,config);return {...row,status:parsed.record?.status??row.status,revision:opened.revision,body:parsed.body??'',data:parsed.record?.record_data,diagnostics:row.duplicate?[...parsed.diagnostics,{code:'duplicate-record-id',message:'This ID is declared in multiple documents. Reconcile their identities before recording an action.'}]:parsed.diagnostics,connections:links,editable:parsed.ok&&!row.duplicate&&!claim?.corrupt&&claim?.state!=='owned',readOnlyReason:row.duplicate?'This record ID is declared in multiple documents. Reconcile their identities first.':claim?.corrupt?'Ownership needs repair through the CLI.':claim?.state==='owned'?'This record is claimed by another session. Coordinate through the CLI first.':null};}
    if(row.kind==='question'){
      const opened=readSource(context,row.path),q=planQuestions(opened.source,questionRules).find(q=>q.number===row.number&&!q.answered);
      if(!q)throw new SourceEditError('decision-revision-conflict','This question moved or was answered. Refresh the list.');
      return {...row,line:q.line,title:q.title,revision:opened.revision,body:questionText(opened.source,q),connections:links,editable:false,readOnlyReason:'A question is answered in its plan: write the ruling on its line there.'};
    }
    const opened=readSource(context,row.path),item=parseDecisionItems(opened.source,settings).find(i=>i.id===row.id&&i.line===row.line);
    if(!item)throw new SourceEditError('decision-revision-conflict','This decision moved. Refresh the list to find its current record.');
    const peerSources=new Map([[row.path,parseDecisionItems(opened.source,settings)]]);
    const peerDetails=peers.map(peer=>{
      if(!peerSources.has(peer.doc))peerSources.set(peer.doc,parseDecisionItems(readSource(context,peer.doc).source,settings));
      const current=peerSources.get(peer.doc).find(item=>item.id===peer.id&&item.line===peer.line);
      if(!current)throw new SourceEditError('decision-revision-conflict','A related decision moved. Refresh the list to find its current record.');
      return {path:peer.doc,line:peer.line,id:peer.id,status:peer.status,body:current.text};
    });
    const ownership=readPlanOwnership(row.path,config),claimBlocked=ownership?.corrupt||ownership?.state==='owned';
    return {...row,claim:ownership?{state:ownership.state,corrupt:ownership.corrupt,sessionId:ownership.sessionId}:null,readOnlyReason:claimBlocked?(ownership.corrupt?'Ownership needs repair through the CLI before recording an outcome.':`This source is owned by session ${ownership.sessionId}. Coordinate or release that claim through the CLI before recording an outcome.`):null,status:dispositionOf(item,settings)??row.status,revision:opened.revision,body:item.text,blocks:row.blocks??[],missing:row.missing??[],connections:links,peers:peerDetails,editable:opened.editable&&!!row.id&&!claimBlocked,source:opened.source};
  }
  let invalidation=0;
  return {query,detail,refresh,invalidate(){invalidation++;lastScan=0;}};
}
