import { live } from '/live.js';

export function workspaceTools({api,esc,glyph,toast,modal,getCurrent,getMe}) {
  const $=s=>document.querySelector(s), content=()=>$('#content');
  const btn=(label,action,primary=false)=>`<button type="button" data-fm="${action}" class="inline-flex items-center justify-center gap-2 rounded-lg border px-3 py-2 text-xs font-medium transition motion-reduce:transition-none disabled:opacity-40 ${primary?'border-emerald-800 bg-forest text-white hover:bg-emerald-900':'border-slate-200 bg-white text-slate-600 hover:border-emerald-300 hover:bg-emerald-50'}">${label}</button>`;
  const size=n=>n<1024?n+' B':n<1048576?(n/1024).toFixed(1)+' KB':n<1073741824?(n/1048576).toFixed(1)+' MB':(n/1073741824).toFixed(2)+' GB';
  const date=n=>new Date(n*1000).toLocaleString();
  let apps=[],app='',path='',offset=0,entries=[],selected=new Set(),clipboard=null,editor=null,busy=false,cancel=false;
  const join=(a,b)=>a?a+'/'+b:b;
  const request=(operation,extra={})=>api('/v4/files/'+app,'POST',{operation,path,...extra});
  const safe=fn=>async event=>{try{await fn(event)}catch(error){toast(error.message)}};
  function picker(){return `<select id="fm-app" aria-label="Application workspace" class="w-full rounded-lg border border-slate-200 bg-white px-3 py-2.5 text-xs font-medium text-slate-700">${apps.map(a=>`<option value="${a.id}" ${a.id===app?'selected':''}>${esc(a.name)} · ${esc(a.data.runtime)}</option>`).join('')}</select>`}
  async function init(){apps=await api('/resources/apps');if(!apps.some(a=>a.id===app)){app=apps[0]?.id||'';path='';}return !!app}
  function discard(){return !editor || !editor.dirty || window.confirm('Discard the unsaved changes in '+editor.path+'?')}
  async function navigate(next){if(busy)return;if(!discard())return;editor=null;path=next;offset=0;selected.clear();await list()}
  let folderRevision=0;
  async function list(){
    if(getCurrent()!=='files')return;
    const revision=++folderRevision;
    // Never allow a previous directory's actions to operate on the new path.
    content().innerHTML='<div class="page-empty busy" role="status">Opening folder…</div>';
    try {
      await renderFolder(revision);
    } catch (error) {
      if (getCurrent()!=='files'||revision!==folderRevision) return;
      content().innerHTML=`<section class="page-empty">
        <h3>Could not open ${esc(path||'workspace')}</h3>
        <p role="alert">${esc(error.message)}</p>
        ${picker()}
        <div>${btn('Retry','refresh',true)} ${path?btn('Back to workspace','root'):''}</div>
      </section>`;
      $('#fm-app').onchange=safe(e=>{app=e.target.value;return navigate('')});
      $('[data-fm="refresh"]').onclick=safe(list);
      if(path)$('[data-fm="root"]').onclick=safe(()=>navigate(''));
    }
  }
  async function renderFolder(revision){
    if(getCurrent()!=='files')return;
    const requestedApp=app, requestedPath=path;
    const result=await request('list',{offset});if(getCurrent()!=='files'||app!==requestedApp||path!==requestedPath||revision!==folderRevision)return;entries=result.entries;selected.clear();
    const roots=path||offset?await request('list',{path:'',offset:0}):result;
    if(getCurrent()!=='files'||app!==requestedApp||path!==requestedPath||revision!==folderRevision)return;
    const hidden=sessionStorage.getItem('cgpanel-show-hidden')==='yes';
    const items=entries.filter(e=>hidden||!e.name.startsWith('.'));
    const crumbs=path.split('/').filter(Boolean);
    content().innerHTML=`<section id="fm-shell" class="overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-xs motion-safe:animate-enter">
      <div class="flex flex-wrap items-center justify-between gap-3 border-b border-slate-100 bg-slate-50/70 px-5 py-4"><div class="flex items-center gap-3"><span class="flex size-10 items-center justify-center rounded-xl bg-emerald-100 text-emerald-800">${glyph('folder-code','size-5')}</span><div><h2 class="text-sm font-semibold">Files & folders</h2><p class="mt-1 text-[11px] text-slate-400">Your application workspace</p></div></div><div class="flex flex-wrap gap-2">${btn(glyph('plus','size-3.5')+' New file','new-file')}${btn('New folder','new-folder')}${btn('↑ Upload files','upload',true)}<input type="file" id="fm-upload" multiple hidden></div></div>
      <div class="grid lg:grid-cols-[220px_minmax(0,1fr)]"><aside class="border-b border-slate-100 bg-slate-50/50 p-4 lg:border-b-0 lg:border-r">${picker()}<p class="mb-3 mt-6 text-[9px] font-semibold tracking-widest text-slate-400">FOLDERS</p><button data-folder="" class="mb-1 flex w-full items-center gap-2 rounded-lg bg-emerald-50 px-3 py-2.5 text-left text-xs font-medium text-emerald-800">${glyph('folder-code','size-4')} Workspace</button><div class="max-h-64 overflow-auto lg:max-h-[520px]">${roots.entries.filter(e=>e.kind==='directory'&&(hidden||!e.name.startsWith('.'))).map(e=>`<button data-folder="${esc(e.name)}" class="flex w-full items-center gap-2 rounded-lg px-3 py-2.5 text-left text-xs text-slate-500 hover:bg-slate-100">${glyph('folder-code','size-4')}<span class="truncate">${esc(e.name)}</span></button>`).join('')}</div><button data-folder=".cgpanel-trash" class="mt-6 text-xs text-slate-400 hover:text-slate-700">Trash</button><p class="mt-2 text-[10px] leading-5 text-slate-400">Deleted items go to Trash. Move them back to restore.</p></aside>
      <div class="min-w-0"><div class="flex flex-wrap items-center gap-2 border-b border-slate-100 px-4 py-3"><button data-folder="${esc(crumbs.slice(0,-1).join('/'))}" aria-label="Parent folder" class="rounded-lg border border-slate-200 px-2.5 py-1.5 text-slate-500">↑</button><nav aria-label="Folder breadcrumb" class="flex flex-1 flex-wrap items-center gap-2 text-xs"><button data-folder="" class="text-emerald-700">Workspace</button>${crumbs.map((p,i)=>`<span class="text-slate-300">/</span><button data-folder="${esc(crumbs.slice(0,i+1).join('/'))}" class="max-w-48 truncate text-slate-600">${esc(p)}</button>`).join('')}</nav>${btn(glyph('refresh-cw','size-4')+'<span class="sr-only">Refresh folder</span>','refresh')}</div>
      <div id="fm-actions" class="flex flex-wrap items-center gap-2 border-b border-slate-100 px-4 py-3">${['Edit','Download','Rename','Copy','Move','Paste','Compress','Extract','Permissions','Trash'].map(x=>btn(x,x.toLowerCase())).join('')}<span role="status" id="fm-selection" class="ml-auto text-[11px] text-slate-400">Select a file or folder</span></div>
      <div class="flex flex-wrap items-center gap-3 border-b border-slate-100 px-4 py-3"><input type="search" id="fm-search" aria-label="Filter files" placeholder="Filter visible files…" class="min-w-0 flex-1 rounded-lg border border-slate-200 px-3 py-2 text-xs"><label class="flex items-center gap-2 text-[11px] text-slate-500"><input id="fm-hidden" type="checkbox" ${hidden?'checked':''} class="accent-emerald-700"> Hidden files</label></div>
      <div class="min-h-80 overflow-auto lg:max-h-[560px]"><table class="w-full text-left text-xs"><thead class="sticky top-0 bg-slate-50 text-[10px] text-slate-400"><tr><th class="w-10 px-4 py-3"><input id="fm-all" type="checkbox" aria-label="Select all visible files" class="accent-emerald-700"></th><th class="px-3 py-3 font-medium">Name</th><th class="px-3 py-3 font-medium">Size</th><th class="hidden px-3 py-3 font-medium md:table-cell">Modified</th><th class="hidden px-3 py-3 font-medium xl:table-cell">Permissions</th></tr></thead><tbody id="fm-rows">${items.map((e)=>`<tr data-entry="${esc(e.name)}" class="group border-t border-slate-100 hover:bg-emerald-50/40 [&.selected]:bg-emerald-50"><td class="px-4 py-3"><input data-check="${esc(e.name)}" type="checkbox" aria-label="Select ${esc(e.name)}" class="accent-emerald-700"></td><td class="px-3 py-3"><button data-open="${esc(e.name)}" class="flex max-w-full items-center gap-3 text-left font-medium text-slate-700"><span class="flex size-8 shrink-0 items-center justify-center rounded-lg ${e.kind==='directory'?'bg-amber-50 text-amber-600':'bg-slate-100 text-slate-400'}">${glyph(e.kind==='directory'?'folder-code':'file-text','size-4')}</span><span class="max-w-xs truncate">${esc(e.name)}</span>${e.kind==='link'?'<span class="text-[10px] text-amber-600">Link</span>':''}</button></td><td class="whitespace-nowrap px-3 py-3 text-slate-400">${e.kind==='directory'?'—':size(e.size)}</td><td class="hidden whitespace-nowrap px-3 py-3 text-[11px] text-slate-400 md:table-cell">${date(e.modified)}</td><td class="hidden px-3 py-3 font-mono text-[11px] text-slate-400 xl:table-cell">${esc(e.mode)}</td></tr>`).join('')||'<tr><td colspan="5" class="px-6 py-20 text-center text-slate-400">'+(entries.length?'Only hidden files on this page. Enable Hidden files to see them.':'No items on this page. Drop files here or choose Upload files.')+'</td></tr>' }</tbody></table><p id="fm-no-match" role="status" class="p-6 text-center text-sm text-slate-500" hidden>No matching files on this page.</p></div>
      <div class="flex items-center justify-between border-t border-slate-100 px-4 py-3 text-[11px] text-slate-400"><span>${result.total} items · Drop files anywhere to upload</span><div class="flex gap-2">${offset?btn('Previous','previous'):''}${offset+400<result.total?btn('Next','next'):''}</div></div></div></div>
      <div id="fm-progress" class="border-t border-emerald-100 bg-emerald-50 px-5 py-4" hidden><div class="flex justify-between text-xs text-emerald-800"><span id="fm-progress-text"></span><button id="fm-cancel" class="font-medium">Cancel</button></div><progress id="fm-meter" max="100" value="0" class="mt-3 h-2 w-full accent-emerald-700"></progress></div>
      <div id="fm-editor"></div></section>`;
    document.querySelectorAll('[data-folder]').forEach(el=>el.onclick=safe(()=>navigate(el.dataset.folder)));
    document.querySelectorAll('[data-open]').forEach(el=>el.onclick=safe(()=>open(el.dataset.open)));
    document.querySelectorAll('[data-check]').forEach(el=>el.onchange=()=>{el.checked?selected.add(el.dataset.check):selected.delete(el.dataset.check);selection()});
    $('#fm-all').onchange=e=>{
      for(const row of document.querySelectorAll('[data-entry]:not([hidden])')){
        row.querySelector('input').checked=e.target.checked;
        if(e.target.checked)selected.add(row.dataset.entry);
        else selected.delete(row.dataset.entry);
      }
      selection();
    };
    $('#fm-search').oninput=e=>{
      const query=e.target.value.toLowerCase();
      for(const row of document.querySelectorAll('[data-entry]')){
        row.hidden=!row.dataset.entry.toLowerCase().includes(query);
        if(row.hidden){
          row.querySelector('input').checked=false;
          selected.delete(row.dataset.entry);
        }
      }
      selection();
    };
    $('#fm-hidden').onchange=safe(async e=>{if(busy){e.target.checked=!e.target.checked;return}sessionStorage.setItem('cgpanel-show-hidden',e.target.checked?'yes':'no');await list()});
    $('#fm-app').onchange=safe(async e=>{if(busy){e.target.value=app;toast('Finish or cancel the transfer first.');return}if(!discard()){e.target.value=app;return}app=e.target.value;path='';offset=0;editor=null;await list()});
    document.querySelectorAll('[data-fm]').forEach(el=>el.onclick=safe(()=>action(el.dataset.fm)));
    $('#fm-upload').onchange=safe(e=>upload([...e.target.files]));
    $('#fm-cancel').onclick=()=>cancel=true;
    $('#fm-shell').ondragover=e=>{e.preventDefault();e.currentTarget.classList.add('ring-2','ring-emerald-300')};
    $('#fm-shell').ondragleave=e=>e.currentTarget.classList.remove('ring-2','ring-emerald-300');
    $('#fm-shell').ondrop=safe(async e=>{e.preventDefault();e.currentTarget.classList.remove('ring-2','ring-emerald-300');await upload([...e.dataTransfer.files])});selection();
  }
  let previewEpoch=0,previewUrl='',previewTimer;
  function closePreview(){++previewEpoch;clearTimeout(previewTimer);document.querySelector('#fm-preview')?.remove();if(previewUrl){URL.revokeObjectURL(previewUrl);previewUrl=''}}
  document.addEventListener('pointerover',event=>{
    const button=event.target.closest('[data-open]');if(!button||button.contains(event.relatedTarget)||getCurrent()!=='files')return;
    closePreview();const file=entries.find(e=>e.name===button.dataset.open);if(file?.kind!=='file'||file.size>8*1024**2)return;
    const ext=file.name.split('.').at(-1).toLowerCase(),types={png:'image/png',jpg:'image/jpeg',jpeg:'image/jpeg',webp:'image/webp',gif:'image/gif',avif:'image/avif',mp4:'video/mp4',webm:'video/webm'};
    if(!types[ext])return;const epoch=previewEpoch,chosen=app,full=join(path,file.name),x=event.clientX,y=event.clientY;
    previewTimer=setTimeout(async()=>{try{let at=0,chunks=[];while(at<file.size){const data=await api('/v4/files/'+chosen,'POST',{operation:'download',path:full,offset:at});if(epoch!==previewEpoch)return;const bytes=Uint8Array.from(atob(data.data),c=>c.charCodeAt(0));chunks.push(bytes);if(data.next<=at||data.next>8*1024**2)throw new Error('Preview limit');at=data.next;if(data.done)break}
      if(epoch!==previewEpoch||getCurrent()!=='files')return;
      previewUrl=URL.createObjectURL(new Blob(chunks,{type:types[ext]}));const tip=document.createElement('div');tip.id='fm-preview';tip.setAttribute('role','tooltip');tip.className='pointer-events-none fixed z-50 w-56 overflow-hidden rounded-xl border border-white/80 bg-white/95 p-2 shadow-xl backdrop-blur-xl';tip.style.left=Math.max(8,Math.min(x+12,innerWidth-240))+'px';tip.style.top=Math.max(8,y-180)+'px';
      const media=document.createElement(types[ext].startsWith('video/')?'video':'img');media.className='h-36 w-full rounded-lg object-contain';media.src=previewUrl;media.alt=file.name;if(media.tagName==='VIDEO'){media.muted=true;media.autoplay=true;media.loop=true;media.playsInline=true}tip.append(media);document.body.append(tip);
    }catch{closePreview()}},350);
  });
  document.addEventListener('pointerout',event=>{const button=event.target.closest('[data-open]');if(button&&!button.contains(event.relatedTarget))closePreview()});
  window.addEventListener('hashchange',closePreview);window.addEventListener('scroll',closePreview,true);
  function selection(){
    const n=selected.size,visible=document.querySelectorAll('[data-entry]:not([hidden])').length;
    const toggle=$('#fm-all');
    toggle.disabled=!visible;
    toggle.checked=n>0&&n===visible;
    toggle.indeterminate=n>0&&n<visible;
    $('#fm-no-match').hidden=visible>0||!$('[data-entry]');
    $('#fm-actions').hidden=!n&&clipboard?.app!==app;
    $('#fm-selection').textContent=n?`${n} selected`:'Select a file or folder';document.querySelectorAll('[data-entry]').forEach(row=>row.classList.toggle('selected',selected.has(row.dataset.entry)));for(const name of ['edit','download','rename','permissions','compress','extract'])document.querySelector(`[data-fm="${name}"]`).disabled=n!==1;for(const name of ['copy','move','trash'])document.querySelector(`[data-fm="${name}"]`).disabled=!n;document.querySelector('[data-fm="paste"]').disabled=!clipboard||clipboard.app!==app;}
  async function action(name){
    if(busy)return;
    const first=[...selected][0];
    if(name==='refresh'){if(discard()){editor=null;await list()}return}
    if(name==='previous'||name==='next'){offset+=name==='next'?400:-400;await list();return}
    if(name==='upload'){$('#fm-upload').click();return}
    if(name==='edit'){await edit(first);return}
    if(name==='download'){await download(first);return}
    if(name==='new-folder'||name==='new-file'){const value=prompt(name==='new-folder'?'Folder name':'File name');if(!value)return;await request(name==='new-folder'?'mkdir':'touch',{path:join(path,value)});await list();if(name==='new-file')await edit(value);return}
    if(name==='copy'||name==='move'){clipboard={app,path,names:[...selected],operation:name};selection();toast(`${selected.size} item(s) ready. Open the destination folder and choose Paste.`);return}
    if(name==='paste'){for(const item of clipboard.names)await request(clipboard.operation,{path:join(clipboard.path,item),destination:join(path,item)});clipboard=null;await list();return}
    if(name==='compress'||name==='extract'){const value=prompt(name==='compress'?'Archive name':'Extract into a new folder',name==='compress'?first+'.zip':first.replace(/\.(zip|cgp)$/i,'')+'_extracted');if(!value)return;await request(name==='compress'?'archive':'extract',{path:join(path,first),destination:join(path,value)});await list();return}
    if(name==='rename'){const value=prompt('New name',first);if(!value||value===first)return;await request('move',{path:join(path,first),destination:join(path,value)});await list();return}
    if(name==='permissions'){const value=prompt('Permissions (for example 644 for files or 755 for folders)',entries.find(e=>e.name===first).mode);if(!value)return;await request('chmod',{path:join(path,first),mode:value});await list();return}
    if(name==='trash'){if(!confirm(`Move ${selected.size} selected item(s) to Trash?`))return;for(const item of selected)await request('trash',{path:join(path,item)});await list()}
  }
  async function open(name){const item=entries.find(e=>e.name===name);if(item.kind==='directory')await navigate(join(path,name));else if(item.kind==='file')await edit(name);else toast('Symbolic links and special files cannot be opened.')}
  async function edit(name){
    if(getCurrent()!=='editor'){
      const item=entries.find(e=>e.name===name);if(item?.kind!=='file')throw new Error('Choose a regular text file.');
      window.open('/#editor?'+new URLSearchParams({app,path:join(path,name)}),'_blank','noopener');return;
    }
    if(!discard())return;const item=entries.find(e=>e.name===name);if(item?.kind!=='file')throw new Error('Choose a regular text file to edit.');const file=join(path,name);const data=await request('read',{path:file});editor={path:file,revision:data.revision,dirty:false};
    $('#fm-editor').innerHTML=`<section class="border-t border-slate-200"><header class="flex flex-wrap items-center justify-between gap-3 bg-slate-900 px-5 py-3 text-white"><div class="flex min-w-0 items-center gap-3 text-xs"><span class="rounded bg-white/10 px-2 py-1 font-mono">${esc(name.split('.').pop()?.toUpperCase()||'TEXT')}</span><span class="truncate">${esc(file)}</span><span id="fm-dirty" role="status" class="text-amber-300"></span></div><div class="flex flex-wrap gap-2"><label class="flex items-center gap-2 text-xs"><input id="fm-autosave" type="checkbox" class="accent-mint"> Auto-save · 10s</label>${btn('Close','close-editor')}${btn('Save changes · Ctrl+S','save-editor',true)}</div></header><div class="flex flex-wrap gap-2 border-b border-slate-200 bg-slate-50 px-4 py-2"><input id="fm-find" placeholder="Find in file" aria-label="Find in file" class="rounded border border-slate-200 px-3 py-1.5 text-xs"><input id="fm-replace" placeholder="Replace with" aria-label="Replacement text" class="rounded border border-slate-200 px-3 py-1.5 text-xs">${btn('Find next','find')}${btn('Replace all','replace')}<span id="fm-find-status" role="status" class="self-center text-xs text-slate-500"></span></div><div class="flex bg-[#10241e]"><pre id="fm-lines" aria-hidden="true" class="max-h-[520px] w-14 shrink-0 overflow-hidden border-r border-white/10 py-4 pr-3 text-right font-mono text-xs leading-6 text-slate-500"></pre><textarea id="fm-text" spellcheck="false" aria-label="Code editor" wrap="off" class="h-[520px] min-w-0 flex-1 resize-y border-0 bg-transparent p-4 font-mono text-xs leading-6 text-emerald-50 outline-none"></textarea></div><footer class="flex justify-between bg-slate-50 px-5 py-2 text-[10px] text-slate-400"><span id="fm-cursor"></span><span>UTF-8 · Shift+Tab leaves editor · Ctrl/Cmd+S saves</span></footer></section>`;
    const area=$('#fm-text');area.value=data.content;
    const stats=()=>{$('#fm-lines').textContent=Array.from({length:area.value.split('\n').length},(_,i)=>i+1).join('\n');const before=area.value.slice(0,area.selectionStart).split('\n');$('#fm-cursor').textContent=`Line ${before.length}, column ${before.at(-1).length+1} · ${size(new TextEncoder().encode(area.value).length)}`;$('#fm-dirty').textContent=editor.dirty?'● Unsaved':''};
    area.oninput=()=>{editor.dirty=true;stats()};area.onkeyup=stats;area.onclick=stats;area.onscroll=()=>$('#fm-lines').scrollTop=area.scrollTop;
    area.onkeydown=safe(async e=>{if((e.ctrlKey||e.metaKey)&&e.key==='s'){e.preventDefault();await save()}if(e.key==='Tab'&&!e.shiftKey){e.preventDefault();area.setRangeText('  ',area.selectionStart,area.selectionEnd,'end');area.oninput()}});
    document.querySelector('[data-fm="save-editor"]').onclick=safe(save);
    document.querySelector('[data-fm="close-editor"]').onclick=()=>{if(discard()){editor=null;location.hash='files'}};
    const findNext=(backward=false)=>{const query=$('#fm-find').value;if(!query)return;const start=backward?area.selectionStart-1:area.selectionEnd;let at=backward?(start<0?-1:area.value.lastIndexOf(query,start)):area.value.indexOf(query,start);let wrapped=false;if(at<0){at=backward?area.value.lastIndexOf(query):area.value.indexOf(query);wrapped=true}const status=$('#fm-find-status');if(at<0){status.textContent='No matches';return}area.focus();area.setSelectionRange(at,at+query.length);const line=area.value.slice(0,at).split('\n').length-1;area.scrollTop=Math.max(0,line*24-area.clientHeight/2);area.scrollLeft=Math.max(0,(at-area.value.lastIndexOf('\n',at-1)-1)*7-area.clientWidth/2);$('#fm-lines').scrollTop=area.scrollTop;status.textContent=(wrapped?'Wrapped · ':'')+'Match at line '+(line+1);stats()};
    document.querySelector('[data-fm="find"]').onclick=()=>findNext();
    $('#fm-find').onkeydown=e=>{if(e.key==='Enter'){e.preventDefault();findNext(e.shiftKey)}};
    area.addEventListener('keydown',e=>{if((e.ctrlKey||e.metaKey)&&e.key==='f'){e.preventDefault();$('#fm-find').focus();$('#fm-find').select()}if(e.key==='F3'){e.preventDefault();findNext(e.shiftKey)}});
    document.querySelector('[data-fm="replace"]').onclick=()=>{const query=$('#fm-find').value;if(!query)return;area.value=area.value.split(query).join($('#fm-replace').value);area.oninput()};stats();$('#fm-editor').scrollIntoView({block:'nearest',behavior:matchMedia('(prefers-reduced-motion: reduce)').matches?'instant':'smooth'});
  }
  async function save(){if(!editor)return;const active=editor,area=$('#fm-text'),value=area.value,button=document.querySelector('[data-fm="save-editor"]');if(button.disabled)return;button.disabled=true;try{const result=await request('save',{path:active.path,content:value,revision:active.revision});active.revision=result.revision;if(editor===active&&['files','editor'].includes(getCurrent())){active.dirty=area.value!==value;$('#fm-dirty').textContent=active.dirty?'● Unsaved':'Saved';toast('Changes saved')}}finally{button.disabled=false}}

  function progress(label,percent){$('#fm-progress').hidden=false;$('#fm-progress-text').textContent=label;$('#fm-meter').value=percent}
  async function upload(files){if(busy||!files.length)return;if(!discard())return;busy=true;cancel=false;try{for(const file of files){if(cancel)break;if(file.size>2*1024**3)throw new Error('The upload limit is 2 GiB per file.');const dest=join(path,file.name);let overwrite=false;if(entries.some(e=>e.name===file.name)){overwrite=confirm(`Replace ${file.name}?`);if(!overwrite)continue}const start=await request('upload_begin',{path:dest});try{for(let at=0;at<file.size;){if(cancel)throw new Error('Upload cancelled');const bytes=new Uint8Array(await file.slice(at,at+196608).arrayBuffer());let binary='';for(let i=0;i<bytes.length;i+=8192)binary+=String.fromCharCode(...bytes.subarray(i,i+8192));const result=await request('upload_chunk',{path:dest,upload:start.upload,offset:at,data:btoa(binary)});at=result.next;progress(`Uploading ${file.name} · ${size(at)} / ${size(file.size)}`,at/file.size*100)}await request('upload_finish',{path:dest,upload:start.upload,overwrite})}catch(error){await request('upload_cancel',{path:dest,upload:start.upload}).catch(()=>{});throw error}}toast(cancel?'Upload cancelled':'Upload complete')}finally{busy=false;await list()}}
  async function download(name){const file=entries.find(e=>e.name===name);if(file?.kind!=='file')throw new Error('Choose one file to download.');let writer;if(window.showSaveFilePicker){const handle=await window.showSaveFilePicker({suggestedName:name});writer=await handle.createWritable()}else if(file.size>128*1024**2)throw new Error('For downloads over 128 MB, use Chrome/Edge with file saving enabled or SFTP.');busy=true;cancel=false;const chunks=[];try{let at=0;do{if(cancel)throw new Error('Download cancelled');const result=await request('download',{path:join(path,name),offset:at});const bytes=Uint8Array.from(atob(result.data),c=>c.charCodeAt(0));if(writer)await writer.write(bytes);else chunks.push(bytes);at=result.next;progress(`Downloading ${name} · ${size(at)} / ${size(result.size)}`,result.size?at/result.size*100:100);if(result.done)break}while(true);if(writer)await writer.close();else{const url=URL.createObjectURL(new Blob(chunks));const a=document.createElement('a');a.href=url;a.download=name;a.click();setTimeout(()=>URL.revokeObjectURL(url),60000)}toast('Download complete')}catch(error){if(writer)await writer.abort();throw error}finally{busy=false;$('#fm-progress').hidden=true}}
  async function jobs(kind,target,extra){await api('/v2/jobs','POST',{kind,target,...extra});toast('Queued. Follow progress in Background jobs.');location.hash='jobs'}
  function ideAddressForm(app, info) {
    return `<form data-ide-address="${app.id}" class="my-5 space-y-3">
      <label class="block text-xs text-slate-500">IDE connection domain
        <select name="domain_id" class="mt-2 w-full rounded-lg border border-slate-200 p-2.5">
          <option value="">Automatic</option>
          ${(info.domains||[]).map(domain=>`<option value="${esc(domain.id)}" ${domain.id===info.domain_id?'selected':''}>${esc(domain.name)}</option>`).join('')}
        </select>
      </label>
      <p class="text-xs leading-5 text-slate-500">Add your IDE hostname in Domains and attach it to this application.</p>
      <label class="flex items-center gap-2 text-xs text-slate-500">
        <input type="checkbox" name="cdn_https" ${info.cdn_https?'checked':''} ${info.domain_id?'':'disabled'}>
        Use standard HTTPS at the CDN (port 443)
      </label>
      <p class="text-xs leading-5 text-slate-500">For port 443, configure your CDN to connect to the CGPanel origin over HTTPS on port 8443, preserving the hostname and allowing WebSockets.</p>
      ${info.enabled?`<p class="break-all text-xs text-slate-500">Launch address <span class="font-mono">${esc(info.url)}</span></p>`:''}
      <button class="rounded-lg border border-slate-200 px-4 py-2.5 text-xs">Save IDE address</button>
    </form>`;
  }
  function bindIdeAddressForm(form) {
    const domain=form.elements.domain_id, cdn=form.elements.cdn_https;
    domain.onchange=()=>{
      cdn.disabled=!domain.value;
      if(cdn.disabled)cdn.checked=false;
    };
    form.onsubmit=safe(async event=>{
      event.preventDefault();
      const button=form.querySelector('button');
      button.disabled=true;
      try {
        await api('/v4/ide/'+form.dataset.ideAddress+'/address','POST',{domain_id:domain.value,cdn_https:cdn.checked});
        toast('IDE address saved');
        if(getCurrent()==='ide')await developerPage('ide');
      } finally {
        button.disabled=false;
      }
    });
  }
  async function developerPage(page){if(!await init()){content().innerHTML='<p class="rounded-xl border border-slate-200 bg-white p-8 text-sm text-slate-500">Create an application to set up this workspace. <a class="text-emerald-700" href="#apps">Open Applications →</a></p>';return}const catalog=page==='runtimes'?await api('/v4/runtimes'):null;const cards=await Promise.all(apps.map(async a=>{const info=await api(`/v4/${page==='runtimes'?'runtimes':'ide'}/${a.id}`);if(page==='runtimes')return `<section class="rounded-xl border border-slate-200 bg-white p-5"><h2 class="text-sm font-semibold">${esc(a.name)}</h2><p class="mt-2 text-xs text-slate-500">${esc(info.runtime)} · ${esc(info.version||'Existing runtime / custom profile')}</p><p class="mt-2 break-all font-mono text-[10px] text-slate-400">${esc(info.image||'')}</p><form data-runtime="${a.id}" class="mt-5 space-y-3"><label class="block text-xs text-slate-500">Version<input name="version" list="runtime-${a.id}" value="${esc(info.version||catalog[info.runtime]?.[0]||'')}" required class="mt-2 w-full rounded-lg border border-slate-200 p-2.5"><datalist id="runtime-${a.id}">${(catalog[info.runtime]||[]).map(v=>`<option value="${esc(v)}">`).join('')}</datalist><span class="mt-2 block text-[11px] leading-5">Choose a preset or enter tag: followed by an official image tag, for example tag:3.10-slim for Python, tag:21-jdk for Java, tag:1.82-bookworm for Rust, or tag:8.1-fpm-bullseye for PHP. PHP requires a Debian FPM image. Historical versions may be unsupported or unavailable; the image must prepare successfully before your current runtime stops.</span></label><label class="block text-xs text-slate-500">Startup command<textarea name="command" rows="2" class="mt-2 w-full rounded-lg border border-slate-200 p-3 font-mono text-xs">${esc(info.command||'')}</textarea></label><button class="rounded-lg bg-forest px-4 py-2.5 text-xs text-white">Apply version</button></form></section>`;
      return `<section class="rounded-xl border border-slate-200 bg-white p-5"><div class="flex items-start justify-between"><div><h2 class="text-sm font-semibold">${esc(a.name)}</h2><p class="mt-2 text-xs text-slate-500">${info.enabled?'code-server is enabled':'Browser IDE is not running'}</p></div><span class="rounded-md bg-slate-100 px-2 py-1 text-[10px] text-slate-500">${info.memory_mb?esc(info.memory_mb)+" MiB RAM":"Workspace IDE"}</span></div><p class="my-5 text-xs leading-6 text-slate-400">Edit application files, use Git and run an interactive terminal in your browser. Install language tools from Extensions.</p><details class="ide-routing"><summary>IDE connection domain</summary>${ideAddressForm(a,info)}</details><div class="flex flex-wrap gap-2">${info.enabled?`<button data-launch="${a.id}" data-url="${esc(info.url)}" class="rounded-lg bg-forest px-4 py-2.5 text-xs text-white">Open IDE</button><button data-ide="${a.id}" data-enabled="false" class="rounded-lg border border-slate-200 px-4 py-2.5 text-xs">Stop IDE</button><button data-rotate="${a.id}" class="text-xs text-slate-400">Reset password</button>`:`<button data-ide="${a.id}" data-enabled="true" class="rounded-lg bg-forest px-4 py-2.5 text-xs text-white">${info.installed?'Start':'Install'} code-server</button>`}</div><div id="ide-secret-${a.id}" class="mt-4" hidden></div>${info.enabled?`<div class="mt-6 border-t border-slate-100 pt-4"><h3 class="text-xs font-semibold">Git workspace</h3><div class="mt-3 flex flex-wrap gap-2">${[["status","Status"],["history","Commit history"],["diff","Changed files"],["init","Initialize repository"]].map(([operation,label])=>`<button data-git="${operation}" data-app="${a.id}" class="rounded-lg border border-slate-200 bg-white/60 px-3 py-2 text-xs">${label}</button>`).join('')}</div><pre id="git-output-${a.id}" class="mt-3 max-h-60 overflow-auto whitespace-pre-wrap rounded-lg bg-slate-50 p-3 font-mono text-xs" hidden></pre></div>`:''}</section>`}));
    content().innerHTML=`<p class="mb-5 rounded-xl border border-emerald-100 bg-emerald-50 px-5 py-4 text-xs leading-6 text-emerald-900/70">${page==='runtimes'?'Versions are selected per application. Changing one briefly restarts it and preserves its files and environment. A failed container startup rolls back automatically; test your application before changing production versions. Existing custom runtimes remain unchanged until you select a replacement.':'Install code-server only for workspaces that need it. It uses a separate HTTPS address and password, and runs without host root access. Stop it when you are finished to free memory.'}</p><div class="grid gap-5 lg:grid-cols-2">${cards.join('')}</div>`;
    document.querySelectorAll('[data-git]').forEach(button=>button.onclick=safe(async()=>{button.disabled=true;const output=$('#git-output-'+button.dataset.app);output.hidden=false;try{const result=await api('/v5/apps/'+button.dataset.app+'/git','POST',{operation:button.dataset.git});output.textContent=result.output||'Working tree is clean.'}catch(e){output.textContent=e.message}finally{button.disabled=false}}));
    document.querySelectorAll('[data-runtime]').forEach(form=>form.onsubmit=safe(async e=>{e.preventDefault();if(!confirm('Switch this application runtime? Its files are preserved, but dependencies and your startup command must support the new version.'))return;await jobs('runtime',form.dataset.runtime,Object.fromEntries(new FormData(form)))}));
    document.querySelectorAll('[data-ide-address]').forEach(bindIdeAddressForm);
    document.querySelectorAll('[data-ide]').forEach(button=>button.onclick=safe(()=>jobs('ide',button.dataset.ide,{enabled:button.dataset.enabled==='true'})));
    document.querySelectorAll('[data-rotate]').forEach(button=>button.onclick=safe(()=>jobs('ide',button.dataset.rotate,{enabled:true,rotate:true})));
    document.querySelectorAll('[data-launch]').forEach(button=>button.onclick=safe(async()=>{const result=await api('/v4/ide/'+button.dataset.launch+'/password','POST',{});const area=$('#ide-secret-'+button.dataset.launch);area.hidden=false;area.innerHTML=`<p class="mb-2 text-xs text-slate-500">Use this password on the IDE login screen:</p><input readonly aria-label="IDE password" class="w-full rounded-lg border border-slate-200 p-3 font-mono text-xs" value="${esc(result.password)}"><a href="${esc(button.dataset.url)}" target="_blank" rel="noopener noreferrer" class="mt-3 inline-block text-xs font-medium text-emerald-700">Launch code-server ↗</a>`}));
  }
  let unsubscribeUpdates;
  async function updates() {
    unsubscribeUpdates?.();
    const mount = content().firstElementChild;
    let info = await api('/v4/updates');
    if (content().firstElementChild !== mount || getCurrent() !== 'updates') return;
    content().innerHTML = `
      <div class="updates">
        <section class="update-box" aria-labelledby="update-title">
          <header>
            <div class="update-status">
              <span class="update-icon"></span>
              <div><h2 id="update-title" aria-live="polite"></h2><p id="update-source"></p></div>
            </div>
            <div class="update-actions">
              <button type="button" data-fm="check" class="secondary">${glyph('refresh-cw','size-4')} <span>Check for updates</span></button>
              <button type="button" data-fm="apply" class="primary" hidden>${glyph('download','size-4')} <span>Install update</span></button>
            </div>
          </header>
          <div class="update-work" hidden>
            <div><span id="update-stage" role="status"></span><span id="update-percent"></span></div>
            <progress aria-labelledby="update-stage" max="100"></progress>
          </div>
          <div id="update-problem" class="update-message" role="alert" hidden></div>
          <div id="update-request" class="update-message" role="alert" hidden></div>
          <div id="update-offline" class="update-message" role="status" hidden></div>
          <dl>
            <div><dt>Installed version</dt><dd id="update-installed"></dd></div>
            <div><dt>Latest on this channel</dt><dd><span id="update-latest"></span>
              <a id="update-notes" target="_blank" rel="noopener noreferrer">Release notes ${glyph('external-link','size-3.5')}</a>
            </dd></div>
            <div><dt>Last successful check</dt><dd id="update-checked"></dd></div>
          </dl>
          <details hidden><summary>What’s new in <span id="update-tag"></span></summary><div id="update-body"></div></details>
        </section>
        <div class="update-options">
          <section class="update-box">
            <label for="auto-update"><span>Automatic installation</span>
              <input id="auto-update" role="switch" type="checkbox" aria-describedby="update-schedule">
            </label>
            <p id="update-schedule"></p>
            <button class="secondary" type="button" id="update-save-off" hidden>Save as off</button>
          </section>
          <section class="update-box">
            <h2>${glyph('shield-check','size-5')} Installation safeguards</h2>
            <p id="update-safety"></p>
            <a href="#jobs">Review background jobs ${glyph('arrow-right','size-4')}</a>
          </section>
        </div>
      </div>`;
    const root = content().querySelector('.updates');
    const here = () => root.isConnected && getCurrent() === 'updates' && getMe()?.role === 'admin';
    const view = selector => root.querySelector(selector);
    const toggle = view('#auto-update');
    const saveOff = view('#update-save-off');
    const check = view('[data-fm="check"]');
    const install = view('[data-fm="apply"]');
    const title = {checking:'Checking for updates', waiting:'Waiting to continue', downloading:'Downloading update',
      installing:'Installing update', available:'Update available', current:'No newer release', failed:'Update failed',
      deferred:'Installation deferred', no_stable_release:'No stable release found'};
    const version = value => typeof value === 'string' && /^v?\d+\.\d+\.\d+$/.test(value) ? 'v' + value.replace(/^v/, '') : '';
    const message = (selector, value) => {
      const element = view(selector);
      element.hidden = !value;
      if (element.textContent !== value) element.textContent = value;
    };
    const revision = ({state, started_at, checked_at, updated_at} = {}) =>
      [state, started_at, checked_at, updated_at].join('/');
    let posting = false, queued, timeout, offline = false;
    function renderStatus() {
      const channel = info.channel || info.status?.channel;
      const status = info.status?.channel && info.status.channel !== channel ? {} : info.status || {};
      const {state, checked_at, progress, error} = status;
      const active = ['checking', 'waiting', 'downloading', 'installing'].includes(state);
      const current = version(info.installed), latest = version(status.available);
      const upgrade = current && latest && latest.localeCompare(current, 'en', {numeric:true}) > 0;
      const retry = state === 'failed' || state === 'deferred';
      const apt = channel === 'apt', bundle = channel === 'github';
      const heading = state === 'available' && !upgrade ? 'Check for a newer release' :
        state === 'current' && status.updated_at && status.updated_at >= checked_at ? 'Update installed' : title[state];
      message('#update-title', queued ? 'Waiting for the updater' : heading || 'Ready to check');
      const icon = active || queued ? 'refresh-cw' : state === 'current' ? 'circle-check' : 'download';
      const symbol = view('.update-icon');
      if (symbol.dataset.icon !== icon) {
        symbol.dataset.icon = icon;
        symbol.innerHTML = glyph(icon, 'size-5');
      }
      root.dataset.state = state || '';
      message('#update-source', apt ? 'Signed APT repository' : bundle ? 'Stable GitHub releases' : 'Channel unavailable');
      message('#update-installed', current || info.installed || 'Unavailable');
      message('#update-latest', latest || 'Unknown');
      message('#update-checked', checked_at ? date(checked_at) : 'No successful check recorded');
      const notes = view('#update-notes');
      notes.hidden = !latest;
      if (latest) notes.href = 'https://github.com/ItzGlace/CGPanel/releases/tag/' + latest;
      view('details').hidden = !latest || !status.release_notes;
      message('#update-tag', latest);
      message('#update-body', status.release_notes || '');
      view('.update-work').hidden = !active || !!queued;
      message('#update-stage', status.stage || 'Waiting for progress');
      const meter = view('progress');
      const measured = Number.isFinite(progress) && progress >= 0 && progress <= 100;
      if (measured) meter.value = progress;
      else meter.removeAttribute('value');
      message('#update-percent', measured ? progress + '%' : '');
      message('#update-problem', queued ? '' : error || '');
      check.disabled = active || !!queued || posting || offline;
      install.disabled = check.disabled;
      install.hidden = !upgrade || !(apt || bundle) || !(state === 'available' || retry);
      check.querySelector('span').textContent = retry ? 'Retry check' : 'Check for updates';
      install.querySelector('span').textContent = retry ? 'Retry installation' : 'Install update';
      saveOff.hidden = info.config?.valid !== false;
      saveOff.disabled = toggle.disabled = posting || offline;
      if (!posting) toggle.checked = info.config?.enabled === true;
      message('#update-schedule', info.config?.enabled
        ? 'CGPanel checks about every six hours and installs stable updates automatically. Panel access pauses briefly during installation.'
        : 'Automatic installation is off. You can still check for updates and install them manually.');
      const verification = apt ? 'APT verifies the repository signature and package checksum.' :
        bundle ? 'CGPanel verifies the release bundle checksum.' : '';
      message('#update-safety', (verification + ' The installer takes a recovery snapshot before applying changes and checks panel health afterward.').trim());
    }
    function receive(data) {
      if (!here()) return;
      offline = false;
      message('#update-offline', '');
      if (queued && queued !== revision(data.status)) {
        clearTimeout(timeout);
        queued = null;
        message('#update-request', '');
      }
      info = data;
      renderStatus();
    }
    async function submit(action) {
      if (!here() || posting) return;
      const settings = action === 'settings';
      const enabled = toggle.checked;
      if (!settings) queued = revision(info.status);
      posting = true;
      message('#update-request', '');
      renderStatus();
      try {
        await api('/v4/updates', 'POST', settings ? {action, enabled} : {action});
        if (!here()) return;
        if (settings) {
          info = {...info, config:{...info.config, enabled, valid:true}};
          toast(enabled ? 'Automatic updates enabled' : 'Automatic updates disabled');
        } else if (queued) {
          // A successful POST only enqueues the systemd service. Wait for a new status.
          timeout = setTimeout(() => {
            if (!here() || !queued) return;
            queued = null;
            message('#update-request', 'No new status received. Verify the updater service before retrying.');
            renderStatus();
          }, 20000);
        }
      } catch (error) {
        if (!settings) queued = null;
        if (here()) message('#update-request', error.message);
      } finally {
        posting = false;
        if (here()) renderStatus();
      }
    }
    toggle.onchange = () => submit('settings');
    saveOff.onclick = () => submit('settings');
    check.onclick = () => submit('check');
    install.onclick = () => {
      const target = info.status.available, channel = info.channel;
      modal('Install the latest stable update?',
        `<p>CGPanel will recheck the configured channel and install its latest stable release. The last check found ${esc(target)}. Panel access will pause briefly during installation.</p>`,
        'Install update', async () => {
          if (!here() || install.disabled || install.hidden || channel !== info.channel || target !== info.status.available)
            throw new Error('The update status changed. Close this dialog and review the latest status.');
          $('#dialog').close();
          await submit('apply');
        });
    };
    renderStatus();
    unsubscribeUpdates = live.subscribe('updates', receive, {onError: error => {
      if (!here()) return;
      offline = true;
      message('#update-offline', 'Showing the last known status. Reconnecting… ' + (error || ''));
      renderStatus();
    }});
  }
  document.addEventListener('click',event=>{const link=event.target.closest('a[href^="#"]');if(!link||!['files','editor'].includes(getCurrent())||link.hash==='#'+getCurrent())return;if(busy){event.preventDefault();event.stopImmediatePropagation();toast('Finish or cancel the transfer first.')}else if(!discard()){event.preventDefault();event.stopImmediatePropagation()}else editor=null},true);
  window.addEventListener('beforeunload',event=>{if(busy||editor?.dirty){event.preventDefault();event.returnValue=''}});
  setInterval(async()=>{
    if(getCurrent()!=='editor'||!editor?.dirty||!$('#fm-autosave')?.checked)return;
    try {await save()} catch(error) {const toggle=$('#fm-autosave');if(toggle)toggle.checked=false;toast('Auto-save paused: '+error.message)}
  },10000);
  async function editorPage(){
    const params=new URLSearchParams(location.hash.split('?')[1]);
    if(!await init())throw new Error('Create an application first.');
    if(!apps.some(a=>a.id===params.get('app')))throw new Error('Application is unavailable.');
    app=params.get('app');const file=params.get('path')||'';
    path=file.split('/').slice(0,-1).join('/');const name=file.split('/').at(-1);
    entries=[{name,kind:'file'}];content().innerHTML='<div id="fm-editor" class="overflow-hidden rounded-2xl border border-white/60 shadow-lg"></div>';
    editor=null;await edit(name);
  }
  return {async render(page){if(page==='editor')return editorPage();if(page==='updates')return updates();if(page!=='files')return developerPage(page);if(await init())await list();else content().innerHTML='<p class="rounded-xl border border-slate-200 bg-white p-8 text-sm text-slate-500">Create an application to start managing files. <a class="text-emerald-700" href="#apps">Open Applications →</a></p>'}};
}
