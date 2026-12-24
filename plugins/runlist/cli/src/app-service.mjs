import { getStageDefinitions } from './stages.mjs';
import {createAppLifecycle} from './app-lifecycle.mjs';
import {createAppYardstick} from './app-yardstick.mjs';
import {createAppFiling} from './app-filing.mjs';
import {createAppDocuments} from './app-create.mjs';
import {searchCheckout} from './app-search.mjs';
import {createAppSemanticSearch} from './app-semantic-search.mjs';
import {resolveStatusMetadata} from './status-metadata.mjs';
import {prepareNativeAction} from './native-action.mjs';
import { createRecordLibrary } from './app-records.mjs';
import { prepareDecisionAction } from './decision-action.mjs';
import { createDocumentLibrary, libraryKind } from './app-library.mjs';
import { createAppGit } from './app-git.mjs';
import { createAppGitCommits } from './app-git-commits.mjs';
import { appTemplates } from './new.mjs';
import { saveTemplate } from './template-store.mjs';
import { createHash } from 'node:crypto';
import { lstatSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createSourceEditor, SourceEditError } from './source-editor.mjs';
import { authorizeManagedSource } from './managed-path.mjs';
import { extractFrontmatter, parseSimpleFrontmatter } from './frontmatter.mjs';
import { readPlanOwnership, ownershipLiveness } from './pickup.mjs';
import { extractFirstHeading } from './extractors.mjs';

export const localActor = () => ({ kind: 'human', id: `human:local:${createHash('sha256').update(`${os.userInfo().username}:${os.userInfo().uid}`).digest('hex').slice(0, 24)}`, label: os.userInfo().username });
function problem(code, message) { throw new SourceEditError(code, message); }
function relative(filePath, config) { return path.relative(config.repoRoot, filePath).split(path.sep).join('/'); }
function contained(root, filePath) { const rel = path.relative(root, filePath); return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel); }

/** Shared checkout operations. Transport adapters supply their own trusted actor. */
export function createCheckoutService({config,initialPath=null,actor=localActor(),authenticate=()=>actor,semanticOptions={}}) {
  if (actor.kind !== 'human' || !actor.id) problem('unauthenticated', 'A locally identified human is required.');
  const library = createDocumentLibrary(config);
  const semantic=createAppSemanticSearch({config,library,...semanticOptions});
  const git = createAppGit({config,actor,authenticate,library});
  const gitCommits = createAppGitCommits({config,actor,authenticate,git});
  const editor = createSourceEditor({ config, allowStageEdits:true, domainPrepare:prepareNativeAction, legacyTypes:[...(config.validTypes ?? ['plan','doc'])].filter(t=>t!=='prompt'),allowUnconfiguredRead:true, authenticate: req => authenticate(req), authorize: ({ actor: candidate, path: filePath }) => ({ allowed: candidate.kind === 'human' && candidate.id === actor.id && !path.relative(config.repoRoot,filePath).split(path.sep).some(p=>p==='prompts'||p==='.git'||config.excludeDirs?.has(p)) && filePath!==config.indexPath && (config.docsRoots ?? [config.docsRoot]).some(root => contained(path.resolve(root), filePath)) }) });
  function openDocument(req, documentPath) {
    const opened = editor.read(req, { path: documentPath });
    const { frontmatter, body } = extractFrontmatter(opened.source);
    const warnings = [];
    const fm = parseSimpleFrontmatter(frontmatter, warnings);
    const repoPath = relative(opened.path, config), ownership = readPlanOwnership(repoPath, config);
    return { ...opened, path: repoPath, title: (fm.record_schema==='runlist.record/v1'&&fm.question) || fm.title || extractFirstHeading(body) || path.basename(opened.path, '.md'), status: fm.status, type:fm.type??'untyped',kind:libraryKind(fm,repoPath),stageDefinitions:getStageDefinitions(config),relationships:library.relations(repoPath,fm,body,warnings),metadata: fm, claim: ownership ? { corrupt: ownership.corrupt, state: ownership.state, sessionId: ownership.sessionId, liveness: ownershipLiveness(ownership) } : null };
  }
  const records=createRecordLibrary({config,library,readSource:(req,path)=>editor.read(req,{path})});
  const lifecycle=createAppLifecycle({config,read:openDocument,actor:req=>authenticate(req)});
  const yardstick=createAppYardstick({config,read:openDocument,actor:req=>authenticate(req),pending:(req,input)=>{
    const retained=editor.listRecovery(req,{path:input});
    if(retained.unavailable)problem('recovery-unavailable','Inspect unavailable editor recovery before recording an assessment.');
    if(retained.items.length)problem('draft-pending','Save or discard this plan’s retained draft, and inspect pending saves, before recording an assessment.');
    const status=lifecycle.information(req,input);
    if(!status.enabled)problem('lifecycle-unavailable',status.reason);
  }});
  const filing=createAppFiling({config,library,readSource:(input,req)=>{
    const file=authorizeManagedSource(path.resolve(config.repoRoot,input),config).path,before=lstatSync(file);
    const opened=editor.read(req,{path:input}),after=lstatSync(file);
    if(['dev','ino','size','mtimeMs','ctimeMs','mode'].some(key=>before[key]!==after[key]))problem('revision-conflict','This source changed while filing evidence was read. Refresh the report.');
    return {...opened,stamp:`${after.dev}:${after.ino}:${after.size}:${after.mtimeMs}:${after.ctimeMs}`};
  }});
  const assertYardstickIdle=(req,input)=>yardstick.assertIdle(req,relative(path.resolve(config.repoRoot,input),config));
  const invalidateReports=input=>{library.invalidate(input);records.invalidate();filing.invalidate();};
  const creation=createAppDocuments({config,actor:req=>authenticate(req),library});
  async function request(req, route, body) {
    if (typeof route !== 'string' || !route.startsWith('/api/')) problem('invalid-request','Choose a supported checkout operation.');
    const url = new URL(route, 'http://checkout.invalid');
    const authenticated = {actor:authenticate(req)};
    if(url.pathname==='/api/filing'||url.pathname.startsWith('/api/yardstick')){if(authenticated.actor?.kind!=='human'||authenticated.actor.id!==actor.id)problem('forbidden','This local checkout authority is required.');}
    if (req.method === 'GET' && url.pathname === '/api/git/status') return git.status(req,url.searchParams);
    if (req.method === 'GET' && url.pathname === '/api/git/diff') return git.diff(req,url.searchParams);
    if (req.method === 'GET' && url.pathname === '/api/git/operation') return gitCommits.inspect(req,url.searchParams.get('id'));
    const send = (_status, value) => { if (_status === 404) problem('not-found',value.message); return value; };
      if (req.method === 'GET' && url.pathname === '/api/templates') return send(200, appTemplates(config));
      if(req.method==='GET'&&url.pathname==='/api/create')return creation.options();
      if(url.pathname.startsWith('/api/semantic/')){
        if(authenticated.actor?.kind!=='human'||authenticated.actor.id!==actor.id)problem('forbidden','This local checkout authority is required.');
        if(req.method==='GET'&&url.pathname==='/api/semantic/settings')return semantic.settings();
        if(req.method==='GET'&&url.pathname==='/api/semantic/result')return semantic.inspect(url.searchParams.get('id'));
        if(req.method==='POST'){if(!body||typeof body!=='object'||Array.isArray(body))problem('invalid-request','Use a JSON object.');
          if(url.pathname==='/api/semantic/settings')return semantic.saveSettings(body);
          if(url.pathname==='/api/semantic/start')return semantic.start(body);
          if(url.pathname==='/api/semantic/cancel'){if(Object.keys(body).some(k=>k!=='id')||typeof body.id!=='string')problem('invalid-request','Choose a semantic request.');return semantic.cancel(body.id);}
        }
      }
      if(req.method==='GET'&&url.pathname==='/api/search')return searchCheckout(config,library,url.searchParams);
      if(req.method==='GET'&&url.pathname==='/api/recovery'){
        const target=url.searchParams.get('path'),groups=[editor.listRecovery(req,{path:target}),...(target?[]:[creation.list(req),lifecycle.list(req),yardstick.list(req),gitCommits.list(req)])];
        const items=groups.flatMap(group=>group.items).map(item=>({...item,path:path.isAbsolute(item.path)?relative(item.path,config):item.path})).sort((a,b)=>String(b.at).localeCompare(String(a.at)));
        const offset=Math.max(0,Math.floor(Number(url.searchParams.get('offset'))||0)),limit=Math.max(1,Math.min(200,Math.floor(Number(url.searchParams.get('limit'))||50)));
        return {items:items.slice(offset,offset+limit),total:items.length,offset,limit,hasMore:offset+limit<items.length,unavailable:groups.reduce((n,g)=>n+g.unavailable,0)};
      }
      if (req.method === 'GET' && ['/api/library','/api/plans'].includes(url.pathname)) { const params=new URLSearchParams(url.searchParams); if(url.pathname==='/api/plans'&&!params.has('kind'))params.set('kind','plans'); const metadata=new URLSearchParams(params);if(params.get('content')==='1')metadata.delete('q');let result=await library.query(metadata);if(params.get('content')==='1'&&params.get('q')?.trim())result={...result,...await searchCheckout(config,library,params)}; return send(200,{checkout:path.basename(config.repoRoot),checkoutPath:config.repoRoot,...result,plans:result.documents,initialPath}); }
      if (req.method === 'GET' && url.pathname === '/api/document') { await library.refresh(); return send(200,openDocument(req,url.searchParams.get('path'))); }
      if (req.method === 'GET' && url.pathname === '/api/link') { await library.refresh(); return send(200,library.resolve(url.searchParams.get('ref'),url.searchParams.get('from')??'')); }
      if(req.method==='GET'&&url.pathname==='/api/settings')return send(200,{checkout:path.basename(config.repoRoot),roots:(config.docsRoots??[config.docsRoot]).map(root=>relative(root,config)),exclusions:[...config.excludeDirs],statuses:resolveStatusMetadata(config),configFile:config.configPath?relative(config.configPath,config):null,sharing:{records:'Markdown in this checkout; share through Git',preferences:'This browser',drafts:'Private local editor state',templates:'runlist.templates.json'}});
      if(req.method==='GET'&&url.pathname==='/api/filing')return filing.request(url.searchParams,req);
      if(req.method==='GET'&&url.pathname==='/api/yardstick')return yardstick.information(req,url.searchParams.get('path'));
      if(req.method==='GET'&&url.pathname==='/api/lifecycle')return send(200,lifecycle.information(req,url.searchParams.get('path')));
      if(req.method==='GET'&&url.pathname==='/api/records'){
        const kind=url.searchParams.get('kind');if(kind!=='decisions')problem('invalid-request','Choose decisions.');
        return send(200,url.searchParams.has('key')?await records.detail(req,kind,url.searchParams.get('key')):await records.query(req,kind,url.searchParams));
      }
      if (req.method === 'POST') {
        if (!body || typeof body !== 'object' || Array.isArray(body)) problem('invalid-request','Use a JSON object.');
        if(['actor','checkout','repoRoot'].some(key=>key in body))problem('forbidden','Identity and checkout authority belong to the local application.');
        if(url.pathname==='/api/git/commit/preview')return gitCommits.preview(req,body);
        if(url.pathname==='/api/git/commit/start')return gitCommits.start(req,body);
        if(url.pathname==='/api/git/operation/inspect')return gitCommits.inspectJob(req,body);
        if(url.pathname==='/api/git/operation/recover')return gitCommits.recover(req,body);
        if(url.pathname==='/api/git/operation/settle')return gitCommits.settle(req,body);
        if(url.pathname==='/api/git/operation/cancel')return gitCommits.cancel(req,body);
        if(url.pathname==='/api/create/preview')return creation.preview(req,body);
        if(url.pathname==='/api/create/inspect')return creation.inspect(req,body);
        if(url.pathname==='/api/create/discard')return creation.discard(req,body);
        if(url.pathname==='/api/create/commit'){const result=creation.commit(req,body);invalidateReports();return result;}
        if(url.pathname==='/api/yardstick/preview')return yardstick.preview(req,body);
        if(url.pathname==='/api/yardstick/commit'){const result=await yardstick.commit(req,body);invalidateReports();return result;}
        if(url.pathname==='/api/yardstick/inspect')return yardstick.inspect(req,body);
        if(url.pathname==='/api/yardstick/settle')return yardstick.settle(req,body);
        if(url.pathname==='/api/lifecycle/preview'){assertYardstickIdle(req,body.path);return send(200,await lifecycle.preview(req,body));}
        if(url.pathname==='/api/lifecycle/commit'){const retained=lifecycle.inspect(req,body);if(retained)assertYardstickIdle(req,retained.path);const result=await lifecycle.commit(req,body);invalidateReports();return send(200,result);}
        if(url.pathname==='/api/lifecycle/inspect')return send(200,lifecycle.inspect(req,body));
        if(url.pathname==='/api/lifecycle/settle')return send(200,lifecycle.settle(req,body));
        if(url.pathname==='/api/native/preview'){
          assertYardstickIdle(req,body.path);
          const opened=editor.read(req,{path:body.path});
          const claim=readPlanOwnership(relative(opened.path,config),config);
          if(claim?.corrupt||claim?.state==='owned')problem('claim-conflict','This record is claimed or its ownership needs repair through the CLI.');
          if(opened.revision!==body.expectedRevision)problem('revision-conflict','The record changed. Reload and review it again.');
          const request={path:relative(opened.path,config),operationId:body.operationId,expectedRevision:opened.revision,action:body.action,note:body.note,optionId:body.optionId,at:new Date().toISOString()};
          request.source=prepareNativeAction(opened.source,request,authenticated.actor);
          return send(200,{request,before:opened.source});
        }
        if(url.pathname==='/api/native/action'){assertYardstickIdle(req,body.path);const result=editor.nativeAction(req,body);invalidateReports(body.path);return send(200,result);}
        if(url.pathname==='/api/decisions/preview'){
          const selected=await records.detail(req,'decisions',body.key);
          if(!selected.editable||selected.native)problem('record-read-only','Open this record’s source to edit it.');
          if(selected.revision!==body.expectedRevision)problem('decision-revision-conflict','The source changed. Reload the decision and review it again.');
          const source=prepareDecisionAction(selected.source,{...body,id:selected.id,line:selected.line,actor:authenticated.actor,at:new Date().toISOString()},config.raw?.decisions);
          return send(200,{path:selected.path,source,before:selected.source,expectedRevision:selected.revision});
        }
        if (url.pathname === '/api/templates/save') { saveTemplate(config,body); return send(200,appTemplates(config)); }
        if (!['/api/save','/api/undo','/api/draft/read','/api/draft/write','/api/draft/discard','/api/operation/inspect','/api/operation/settle'].includes(url.pathname)) return send(404, { code:'not-found', message:'No such operation.' });
        if (url.pathname.startsWith('/api/operation/')) {
          const retained = editor.inspectOperation(req, body);
          const current = retained ? openDocument(req, retained.path) : null;
          if (url.pathname.endsWith('settle')) return send(200, editor.settleOperation(req, body));
          return send(200, retained ? { ...retained, currentSource:current.source, currentRevision:current.revision } : null);
        }
        // Save/undo/draft writes validate current source under their own
        // guards. Draft reads without retained state and discard also need a
        // stable source read, but none needs a second rendered document and
        // related evidence before the guarded operation.
        if(['/api/draft/read','/api/draft/discard'].includes(url.pathname))editor.read(req,{path:body.path});
        const methods = { '/api/save':'save', '/api/undo':'undo', '/api/draft/read':'readDraft', '/api/draft/write':'putDraft', '/api/draft/discard':'discardDraft' };
        if(['/api/save','/api/undo','/api/draft/write'].includes(url.pathname))assertYardstickIdle(req,body.path);
        const result = editor[methods[url.pathname]](req, body);
        if(['/api/save','/api/undo'].includes(url.pathname)){invalidateReports(body.path);}
        return send(200, result);
      }
      problem('not-found','No such checkout operation.');
  }
  return {request,close:()=>semantic.close()};
}
export function appError(error) {
  const code=error.code || 'request-failed';
  return {code,message:error instanceof SourceEditError || /template|decision-/.test(code) ? error.message : 'The operation failed. Check the selected checkout.',details:error.details ?? {}};
}
