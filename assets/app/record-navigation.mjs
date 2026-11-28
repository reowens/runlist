import {escapeHtml as esc,markdownHtml,diffHtml} from './shared.mjs';

export function decisionContent(body) {
  const outcomes=[];
  let narrative=body.replace(/\*\*Recorded outcome:\*\*\s*(Disposition:[\s\S]*?)\s*\*\*Original record:\*\*/g,(_,outcome)=>{outcomes.push(outcome);return '';});
  narrative=narrative.replace(/^Disposition:[^\r\n]*/gim,outcome=>{outcomes.push(outcome);return '';});
  const latest=outcomes[0];
  const format=outcome=>{const m=outcome.match(/^Disposition:\s*(\w+)\s+(\d{4}-\d\d-\d\dT[\d:.]+Z)\. Recorded by ([\s\S]*?) \((human|agent)\)\. (?:Selected answer: ([\s\S]*?)\. )?Reason: ([\s\S]*)\.$/);return m?`<strong>${esc(m[1][0]+m[1].slice(1).toLowerCase())}${m[5]?` · ${esc(m[5])}`:''}</strong><p>${esc(m[6])}</p><small class="muted">${esc(m[3])} · ${esc(m[4])} · ${esc(new Date(m[2]).toLocaleString())}</small>`:esc(outcome);};
  narrative=narrative.replace(/^(Question|Alternatives|Consequences|Evidence):\s*/gim,'\n\n**$1:** ');
  return `${latest?`<section class="decision-outcome"><h2>Latest recorded outcome</h2>${format(latest)}</section>`:''}<h2>Decision record</h2><article class="markdown record-body">${markdownHtml(narrative)}</article>${outcomes.length>1?`<details class="decision-history"><summary>Earlier outcomes · ${outcomes.length-1}</summary><ol class="record-history">${outcomes.slice(1).map(o=>`<li>${format(o)}</li>`).join('')}</ol></details>`:''}`;
}

export function nativeContent(record) {
  const data=record.data??{},array=value=>Array.isArray(value)?value.filter(v=>v&&typeof v==='object'):[];
  const provenance=event=>`${esc(event.by?.label??event.by?.id??'')} · ${esc(event.at??'')}`;
  const options=array(data.options),rulings=array(data.rulings),history=array(data.history),evidence=array(data.evidence);
  const active=rulings.find(r=>r.id===data.active_ruling_id);
  const outcome=active?`<section class="decision-outcome"><h2>Current ruling</h2><strong>${esc(active.kind==='withdraw'?'Closed · Ruling withdrawn':options.find(o=>o.id===active.option_id)?.label??active.option_id)}</strong><p>${esc(active.reason)}</p><small class="muted">${provenance(active)}</small></section>`:data.hold?`<section class="decision-outcome"><h2>On hold</h2><p>${esc(data.hold.reason)}</p><small class="muted">${provenance(data.hold)}</small></section>`:'';

  return `${outcome}${record.diagnostics?.length?'<p class="inline-note">This record needs format repair. Open its connected source to inspect it.</p>':''}${options.length?`<h2>Alternatives and consequences</h2><div class="native-options">${options.map(option=>`<section><h3>${esc(option.label)}</h3><p>${esc(option.description)}</p><ul>${array(option.consequences).map(c=>`<li><strong>${esc(c.kind)}</strong>: ${esc(c.text)}</li>`).join('')}</ul></section>`).join('')}</div>`:''}${rulings.length?`<h2>Ruling history</h2><ol class="record-history">${[...rulings].reverse().map(r=>`<li><strong>${esc(r.kind==='withdraw'?'Ruling withdrawn':options.find(o=>o.id===r.option_id)?.label??r.option_id)}</strong><p>${esc(r.reason)}</p><small class="muted">${provenance(r)}</small></li>`).join('')}</ol>`:''}${evidence.length?`<h2>Observed evidence</h2>${evidence.map(e=>`<section class="native-evidence"><p>${esc(e.path??e.uri??e.kind)}${e.anchor?.start_line?`:${e.anchor.start_line}`:''}</p><pre>${esc(e.anchor?.quote??e.note??'No quote recorded.')}</pre><small class="muted">${esc(e.revision?.kind==='unknown'?e.revision.reason:e.revision?.value??'')} · ${provenance({by:e.by,at:e.observed_at})}</small></section>`).join('')}`:''}${history.length?`<h2>Record history</h2><ol class="record-history">${[...history].reverse().map(h=>`<li><strong>${esc(h.event??h.kind??'Recorded')}</strong><p>${esc(h.reason??h.note??'')}</p><small class="muted">${provenance(h)}</small></li>`).join('')}</ol>`:''}`;
}

export function recordNavigation({state,$,api,open,showLibrary,checkout,preferences=()=>({records:'pending'}),notice,create=async()=>{}}) {
  const root=$('records-home'),drafts=new Map();const kind='decisions';let selected=null,selectedCheckout=null,offset=0,sequence=0,timer,filters={q:'',status:'pending',scope:''},pending=null,draft=null,storageError='',storageBlocked=false;
  const title=()=>'Decisions';
  const recoveryKey=()=>`runlist:record-action:${selectedCheckout}:${kind}:${selected?.key}`;
  const draftKey=()=>`runlist:record-draft:${selectedCheckout}:${kind}:${selected?.key}`;
  const formValue=()=>({action:$('record-action').value,note:$('record-note').value,choice:$('record-choice').value});
  const storageMessage='Draft not stored. Keep this window open and retry.';
  function draftStatus(){
    if(!$('record-draft-status'))return;
    const stale=draft&&draft.revision!==selected.revision;
    $('record-draft-status').textContent=storageError||(stale?'Record changed since this draft. Check the current record before continuing.':draft?'Draft':'');
    $('record-draft-status').className=storageError||stale?'inline-note':'muted';
    $('record-draft-current').hidden=!stale||!!pending||!selected.editable;
    $('record-draft-discard').hidden=!draft||!!pending;
  }
  function retainForm(){
    if(!selected||pending||!$('record-action-form')||$('record-action-form').hidden)return;
    draft={...draft,version:1,form:formValue(),revision:draft?.revision??selected.revision,path:selected.path,at:Date.now()};drafts.set(draftKey(),draft);
    try{if(storageBlocked)throw new Error(storageError);localStorage.setItem(draftKey(),JSON.stringify(draft));storageError='';}catch{storageError=storageMessage;}
    draftStatus();
    if(storageError)throw new Error(storageError);
  }
  function beforeLeave(){if(state.mode!=='records'||root.hidden)return;if(selected&&!pending&&$('record-action-form')&&!$('record-action-form').hidden&&(draft||$('record-note').value||$('record-choice').value))retainForm();}
  function restoreForm(form){
    if(!$('record-action-form')||!form)return;
    for(const [id,value] of [['record-action',form.action],['record-choice',form.choice]]){const field=$(id);if(field.tagName==='SELECT'&&value&&!Array.from(field.options).some(o=>o.value===value)){const option=new Option(`${value} (unavailable)`,value);field.append(option);}field.value=value??'';}
    $('record-note').value=form.note??'';updateChoice();
  }
  function updateChoice(){const ruled=$('record-action').value==='ruled';$('record-choice-label').hidden=!ruled;$('record-choice').required=ruled;}
  function changed(){try{retainForm();}catch{}}

  const url=key=>{const u=new URL(location.href);u.searchParams.set('view',kind);if(key)u.searchParams.set('record',key);else u.searchParams.delete('record');history.replaceState(null,'',u);};
  const run=fn=>async()=>{try{await fn();}catch(error){notice(error.message,true);}};
  function deactivate(){$('library-decisions').setAttribute('aria-pressed','false');}
  function activate(){state.mode='records';$('empty').hidden=true;$('document').hidden=true;root.hidden=false;$('library-decisions').setAttribute('aria-pressed','true');for(const k of ['all','hubs','plans','documents'])$('library-'+k).setAttribute('aria-pressed','false');$('doc-title').textContent=title();}
  function setCounts(counts){$('library-decisions-count').textContent=counts.decisions.toLocaleString();}
  async function counts(){const result=await api('records?kind=decisions&status=pending');setCounts(result.counts);}
  async function show(key){beforeLeave();await showLibrary();selected=null;offset=0;filters={q:'',status:preferences().records??'pending',scope:''};activate();url(key);if(key)await detail(key);else await load();}
  function clearResults(message,{error,retry}={}){
    if(!$('record-results'))return;
    const status=document.createElement('p');status.className='library-no-results';status.textContent=error?`${message}: ${error.message}`:message;status.setAttribute('role',error?'alert':'status');
    $('record-results').replaceChildren(status);$('record-range').textContent=message;$('record-unavailable').textContent='';
    $('record-previous').disabled=true;$('record-next').disabled=true;
    if(retry){const button=document.createElement('button');button.id='record-retry';button.className='quiet';button.textContent='Retry';button.onclick=run(()=>load(false,false));$('record-results').append(button);}
  }
  function searchChanged(){clearTimeout(timer);sequence++;clearResults('Loading records…');$('record-results').setAttribute('aria-busy','false');}
  function shell(){root.innerHTML=`<div class="library-heading"><div><h1>${title()}</h1><p>Questions and outcomes across plans and registers, connected to their source.</p></div><div class="record-heading-actions"><button id="records-new" class="primary">New decision</button><button id="records-refresh" class="quiet small">↻ Refresh</button></div></div><div class="record-controls"><label class="sr-only" for="record-search">Search ${title()}</label><input id="record-search" class="search" type="search" placeholder="Search ID, question, source…" value="${esc(filters.q)}"><label>Status<select id="record-status"><option value="pending">Needs attention</option><option value="">All statuses</option>${['open','held','ruled','closed','unknown'].map(s=>`<option value="${s}">${s[0].toUpperCase()+s.slice(1)}</option>`).join('')}</select></label><label>Plan or hub<select id="record-scope"><option value="">All sources</option></select></label></div><div class="library-pagination"><span id="record-range" role="status">Loading records…</span><button id="record-previous" class="quiet small">← Previous</button><button id="record-next" class="quiet small">Next →</button></div><nav id="record-results" aria-label="${title()} list" aria-busy="true"></nav><p id="record-unavailable" class="muted"></p>`;
    $('record-status').value=filters.status;
    $('record-search').oninput=()=>{filters.q=$('record-search').value;searchChanged();timer=setTimeout(()=>{offset=0;run(()=>load(false,false))();},180);};
    for(const [id,key] of [['record-status','status'],['record-scope','scope']])$(id).onchange=()=>{filters[key]=$(id).value;offset=0;searchChanged();run(()=>load(false,false))();};
    $('records-new').onclick=run(()=>create('decision'));$('records-refresh').onclick=run(()=>load(true,false));$('record-previous').onclick=run(()=>{offset=Math.max(0,offset-50);return load(false,false);});$('record-next').onclick=run(()=>{offset+=50;return load(false,false);});
  }
  async function load(refresh=false,rebuild=true){beforeLeave();if(state.busy)throw new Error('Wait for the current save before navigating.');selected=null;pending=null;if(rebuild)shell();activate();url();const own=++sequence;clearResults('Loading records…');$('record-results').setAttribute('aria-busy','true');
    try{const params=new URLSearchParams({kind,...filters,offset:String(offset)});if(refresh)params.set('refresh','1');const result=await api(`records?${params}`);if(own!==sequence||state.mode!=='records'||selected)return;setCounts(result.counts);offset=result.offset;
      $('record-scope').replaceChildren(new Option('All sources',''),...result.scopes.map(s=>new Option(s.title,s.path)));$('record-scope').value=filters.scope;
      $('record-range').textContent=result.total?`${offset+1}–${offset+result.records.length} of ${result.total.toLocaleString()}`:'0 records';$('record-previous').disabled=!offset;$('record-next').disabled=!result.hasMore;
      $('record-results').replaceChildren(...result.records.map(row=>{const b=document.createElement('button');b.className='record-row quiet';b.innerHTML=`<span class="record-row-label"><strong>${esc(row.title||row.id||'Unnamed decision')}</strong><small>${esc(row.path)}${row.line?`:${row.line}`:''}</small></span><span class="record-row-meta"><span class="record-id">${esc(row.id??'No ID')}</span><span class="status-badge">${esc(row.status)}</span>${row.boxes?`<small>Holds ${row.boxes} box${row.boxes===1?'':'es'}</small>`:''}</span>`;b.onclick=run(()=>detail(row.key));return b;}));
      if(!result.records.length)$('record-results').innerHTML='<p class="library-no-results">No records match these filters. Choose All statuses or try another search.</p>';
      $('record-unavailable').textContent=result.unavailable?`${result.unavailable} unavailable sources. Refresh to retry.`:'';
    }catch(error){if(own===sequence&&state.mode==='records'&&!selected)clearResults(filters.q?'Search unavailable':'Records unavailable',{error,retry:true});}finally{if(own===sequence&&$('record-results'))$('record-results').setAttribute('aria-busy','false');}
  }
  function connectionHtml(links){return links.length?`<div class="record-connections">${links.map((link,i)=>`<button class="quiet small" data-connection="${i}" title="${esc(link.path)}">${esc(link.title)} <span class="muted">${esc(link.kind==='hub'?'Hub':link.type??'Doc')}</span></button>`).join('')}</div>`:'<p class="muted">No linked documents were found in this library.</p>';}
  async function detail(key,{allowBusy=false,committed=false}={}){if(!committed)beforeLeave();if(state.busy&&!allowBusy)throw new Error('Wait for the current save before navigating.');const own=++sequence,wantedKind=kind,wantedCheckout=checkout();clearTimeout(timer);const row=await api(`records?${new URLSearchParams({kind,key})}`);if(own!==sequence||kind!==wantedKind||checkout()!==wantedCheckout||state.mode!=='records')return;selected=row;selectedCheckout=wantedCheckout;pending=null;draft=null;storageError='';storageBlocked=false;
    const unreadable=()=>{storageBlocked=true;storageError='Retained record data could not be read. Keep this window open and check local storage.';};
    try{pending=JSON.parse(localStorage.getItem(recoveryKey())??'null');if(pending&&(!pending.request||!['native/action','save'].includes(pending.route)||typeof pending.request.operationId!=='string'))throw new Error('Invalid review');}catch{pending=null;unreadable();}
    try{draft=drafts.get(draftKey())??JSON.parse(localStorage.getItem(draftKey())??'null');if(draft&&(!draft.form||typeof draft.form.note!=='string'||typeof draft.form.action!=='string'||typeof draft.form.choice!=='string'))throw new Error('Invalid draft');}catch{draft=drafts.get(draftKey())??null;unreadable();}
    activate();url(key);renderDetail();window.scrollTo(0,0);
  }
  function renderDetail(){const r=selected;
    let content;
    if(r.native)content=nativeContent(r)+`<article class="markdown record-body">${markdownHtml(r.body)}</article><details class="record-structured"><summary>Structured record details</summary><pre>${esc(JSON.stringify(r.data??{},null,2))}</pre></details>`;
    else content=decisionContent(r.body)+`${r.missing?.length?`<p class="inline-note">Record gaps: ${esc(r.missing.join(', '))}. Open the source to fill them in.</p>`:''}${r.blocks?.length?`<h2>Blocking work</h2><ul>${r.blocks.map(b=>`<li>${esc(typeof b==='string'?b:b.text)}${b.doc?` <small class="muted">${esc(b.doc)}:${b.line}</small>`:''}</li>`).join('')}</ul>`:''}${r.peers?.length?`<h2>Related records</h2>${r.peers.map(p=>`<details><summary>${esc(p.id)} · ${esc(p.status)} · ${esc(p.path)}</summary><article class="markdown">${markdownHtml(p.body)}</article></details>`).join('')}`:''}`;
    root.innerHTML=`<div class="record-back"><button id="records-back" class="quiet small">← ${title()}</button><button id="record-reload" class="quiet small">↻ Reload record</button></div><div class="record-heading"><div class="record-eyebrow">${esc(r.id??'Unnamed decision')} · <span class="status-badge">${esc(r.status)}</span> </div><h1>${esc(r.title)}</h1><p class="muted">${esc(r.path)}${r.line?`:${r.line}`:''}</p></div><section class="record-links"><h2>Connected work</h2>${connectionHtml(r.connections??[])}</section>${content}<section class="record-action"><h2>Record an outcome</h2>${r.editable?`<form id="record-action-form"><div class="record-action-fields"><label>Disposition<select id="record-action">${['held','ruled','closed','open'].map(v=>`<option value="${v}">${v[0].toUpperCase()+v.slice(1)}</option>`).join('')}</select></label><label id="record-choice-label" hidden>Selected answer${r.native?`<select id="record-choice"><option value="">Choose an existing alternative</option>${(r.data?.options??[]).map(o=>`<option value="${esc(o.id)}">${esc(o.label)}</option>`).join('')}</select>`:'<input id="record-choice" maxlength="4000" placeholder="Which answer was chosen?">'}</label></div><label>Reason<textarea id="record-note" required maxlength="4000" rows="3" placeholder="Why is this the right next step?"></textarea></label><button id="record-review-button" class="primary">Review outcome</button></form>`:`<p class="muted">${r.readOnlyReason?esc(r.readOnlyReason):r.native?'Repair the native record diagnostics before recording an action.':'This record is read only or has no stable ID. Open its source to inspect or complete it.'}</p>`}<p id="record-draft-status" class="muted" role="status"></p><div class="record-review-actions"><button id="record-draft-current" class="quiet small" hidden>Use current record</button><button id="record-draft-discard" class="quiet small" hidden>Discard draft</button></div><div id="record-review" hidden></div></section>`;
    $('records-back').onclick=run(()=>load());$('record-reload').onclick=run(async()=>{await api(`records?kind=${kind}&refresh=1`);await detail(r.key);});
    for(const b of root.querySelectorAll('[data-connection]'))b.onclick=run(()=>{beforeLeave();return open(r.connections[Number(b.dataset.connection)].path);});
    if(r.editable){$('record-action').onchange=()=>{updateChoice();changed();};for(const id of ['record-note','record-choice']){$(id).oninput=changed;$(id).onchange=changed;}$('record-action-form').onsubmit=e=>{e.preventDefault();return run(review)();};restoreForm(draft?.form);}
    else if(draft){const retained=document.createElement('pre');retained.className='record-body';retained.textContent=`Draft · ${draft.form.action}${draft.form.choice?` · ${draft.form.choice}`:''}\n${draft.form.note}`;$('record-draft-status').before(retained);}
    $('record-draft-current').onclick=run(async()=>{if(storageBlocked)throw new Error(storageError);draft.revision=selected.revision;retainForm();});
    $('record-draft-discard').onclick=run(async()=>{if(storageBlocked)throw new Error(storageError);try{localStorage.removeItem(draftKey());}catch{throw new Error('Draft could not be discarded. Try again.');}drafts.delete(draftKey());draft=null;storageError='';renderDetail();});
    draftStatus();if(pending)renderReview();
  }
  async function review(){if(state.busy)return;if(selectedCheckout!==checkout())throw new Error('Open this record in its original checkout.');if(storageBlocked)throw new Error(storageError);retainForm();if(draft.revision!==selected.revision)throw new Error('Check the changed record, then choose Use current record.');const allowed=['held','ruled','closed','open'];if(!allowed.includes($('record-action').value))throw new Error('Choose an available action.');if(selected.native&&$('record-action').value==='ruled'&&!(selected.data?.options??[]).some(o=>o.id===$('record-choice').value))throw new Error('Choose an available alternative.');const action=$('record-action').value,note=$('record-note').value,choice=$('record-choice').value,own=sequence,wantedCheckout=checkout(),record=selected;let reviewed;
    if(record.native){const preview=await api('native/preview',{path:record.path,expectedRevision:record.revision,operationId:crypto.randomUUID(),action,note,optionId:choice});reviewed={form:{action,note,choice},route:'native/action',request:preview.request,before:preview.before,label:`Record ${action}`,note};}
    else {const preview=await api('decisions/preview',{key:record.key,expectedRevision:record.revision,disposition:action,note,choice});reviewed={form:{action,note,choice},route:'save',request:{path:preview.path,source:preview.source,expectedRevision:preview.expectedRevision,operationId:crypto.randomUUID()},before:preview.before,label:`Record ${action} for ${record.id}`,note};}
    // Retain exactly the reviewed request before any write, including its UUID.
    if(own!==sequence||wantedCheckout!==checkout()||state.mode!=='records')return;pending={...reviewed,path:record.path,at:Date.now()};
    try{localStorage.setItem(recoveryKey(),JSON.stringify(pending));}catch{pending=null;storageError='Review not stored. Keep this window open and retry.';draftStatus();throw new Error(storageError);}renderReview();
  }
  function renderReview(){draftStatus();if($('record-action-form'))$('record-action-form').hidden=true;$('record-review').hidden=false;$('record-review').innerHTML=`<h3>${esc(pending.label)}</h3><p>${esc(pending.note)}</p>${pending.before?`<div class="diff">${diffHtml(pending.before,pending.request.source)}</div>`:''}<div class="record-review-actions"><button id="record-confirm" class="primary">Confirm outcome</button><button id="record-change" class="quiet">Back to form</button></div><p id="record-action-feedback" role="status"></p>`;$('record-confirm').onclick=run(confirm);$('record-change').onclick=run(async()=>{const form=pending.form??draft?.form;if(!selected.editable)throw new Error('The record is read only. Keep this reviewed request for inspection.');if(storageBlocked)throw new Error(storageError);const restored={version:1,form,revision:pending.request.expectedRevision??draft?.revision??selected.revision,path:selected.path,at:Date.now()};try{localStorage.setItem(draftKey(),JSON.stringify(restored));localStorage.removeItem(recoveryKey());}catch{throw new Error('The review is retained. Local storage must be available before returning to the form.');}draft=restored;drafts.set(draftKey(),draft);pending=null;$('record-review').hidden=true;$('record-action-form').hidden=false;restoreForm(form);draftStatus();});}
  async function confirm(){if(state.busy||!pending)return;state.busy=true;$('record-confirm').disabled=true;$('record-change').disabled=true;
    try{if(selectedCheckout!==checkout())throw new Error('Open this review in its original checkout.');await api(pending.route,pending.request);try{localStorage.removeItem(draftKey());localStorage.removeItem(recoveryKey());}catch{throw new Error('Saved, but retained local data could not be cleared. Retry safely with the same request.');}drafts.delete(draftKey());draft=null;pending=null;try{await detail(selected.key,{allowBusy:true,committed:true});await counts();}catch(error){notice(`Saved; refresh unavailable. ${error.message}`,true);}}
    catch(error){if($('record-action-feedback'))$('record-action-feedback').textContent=`${error.message} Reviewed request retained; retry when ready.`;throw error;}
    finally{state.busy=false;if($('record-confirm'))$('record-confirm').disabled=false;if($('record-change'))$('record-change').disabled=false;}
  }
  $('library-decisions').onclick=run(()=>show());
  window.addEventListener('beforeunload',event=>{try{beforeLeave();}catch{event.preventDefault();event.returnValue='';}});
  return {show,counts,deactivate,beforeLeave};
}
