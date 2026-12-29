const {chromium}=require('playwright');
const fs=require('node:fs');
const assert=require('node:assert/strict');
(async()=>{
 const browser=await chromium.launch(process.env.CGPANEL_CHROME_PATH?{executablePath:process.env.CGPANEL_CHROME_PATH}:{});
 try{
 const page=await browser.newPage();const errors=[];page.on('pageerror',e=>errors.push(e.message));
 await page.route('http://studio.test/**',r=>r.fulfill({contentType:'text/html',body:'<main id="content"></main><dialog id="dialog"></dialog>'}));
 await page.goto('http://studio.test');
 await page.addScriptTag({content:fs.readFileSync('web/database-studio.js','utf8').replaceAll('export function','function')});
 await page.evaluate(()=>{
  const databases=[{id:'a',name:'Alpha',data:{engine:'mysql'}},{id:'b',name:'Beta',data:{engine:'postgresql'}}];
  const modal=(title,fields,submit,handler)=>{
    const dialog=document.querySelector('#dialog');
    dialog.innerHTML='<form>'+fields+'<button id="dialog-submit"></button></form>';
    dialog.querySelector('button#dialog-submit').textContent=submit;
    dialog.querySelector('form').onsubmit=async e=>{
      e.preventDefault();
      await handler(Object.fromEntries(new FormData(e.target)));
    };
    dialog.showModal();
  };
  window.pending=[];window.render=databaseWorkspace({esc:s=>String(s??'').replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('"','&quot;'),modal,toast:()=>{},api:(path,method,body)=>path==='/resources/databases'?Promise.resolve(databases):new Promise((resolve,reject)=>pending.push({path,body,resolve,reject}))});
  window.render();
 });
 const resolve=async(result)=>page.evaluate(result=>pending.shift().resolve(result),result);
 const reject=async()=>page.evaluate(()=>pending.shift().reject(new Error('Fixture unavailable')));
 const catalog={database:'fixture',tables:[{schema:'public',name:'items',type:'BASE TABLE',estimated_rows:1,bytes:100}],bytes:100};
 const table={columns:[{name:'id',type:'integer',primary:true}],primary_key:['id'],rows:[{values:['1'],token:'token'}],editable:true,has_more:false};
 await page.locator('[data-studio-db=b]').waitFor();await reject();await page.locator('#studio-retry').waitFor();
 assert(!await page.locator('[data-studio-tab=sql]').isDisabled());assert(!await page.locator('[data-studio-db=b]').isDisabled());
 await page.locator('#studio-retry').click();await resolve(catalog);await page.locator('[data-studio-table]').first().click();await reject();await page.locator('#studio-retry').waitFor();
 await page.locator('#studio-retry').click();await resolve(table);await page.locator('.studio-data').waitFor();
 await page.locator('[data-studio-tab=structure]').click();await page.locator('#studio-add-column').waitFor();
 await page.locator('[data-studio-tab=insert]').click();await page.locator('#studio-insert').waitFor();
 await page.locator('[data-studio-tab=sql]').click();await page.locator('#studio-sql-form button').click();await resolve({columns:['ok'],rows:[['yes']],affected:1});await page.locator('#studio-sql-result').filter({hasText:'yes'}).waitFor();
 // Old catalog failure cannot replace the selected database's success.
 await page.locator('[data-studio-db=a]').click();await page.locator('[data-studio-db=b]').click();
 await page.evaluate(c=>pending[1].resolve(c),catalog);await page.locator('#studio-body').filter({hasText:'Choose a table'}).waitFor();await reject();await page.evaluate(()=>pending.shift());
 assert.equal(await page.locator('#studio-notice').innerText(),'');assert.equal(await page.locator('#studio-breadcrumb').innerText(),'Beta');
 // Old table success cannot replace the next database overview.
 await page.locator('[data-studio-table]').first().click();await page.locator('[data-studio-db=a]').click();await page.evaluate(c=>pending[1].resolve(c),catalog);await page.locator('#studio-heading').filter({hasText:'Database overview'}).waitFor();await resolve(table);await page.evaluate(()=>pending.shift());
 assert.equal(await page.locator('#studio-breadcrumb').innerText(),'Alpha');assert.equal(await page.locator('.studio-data').count(),0);
 // Submit an insert and switch databases while the write is still in flight.
 // A late write must neither reopen the new table nor overwrite its notice.
 const firstTable=page.locator('[data-studio-table]').first();
 const insert=async()=>{
   await firstTable.click();await resolve(table);
   await page.locator('[data-studio-tab=insert]').click();
   await page.locator('[name=mode_0]').selectOption('value');
   await page.locator('[name=value_0]').fill('2');
   await page.locator('#studio-insert button').click();
   assert.deepEqual(await page.evaluate(()=>pending[0].body.values),{id:'2'});
 };
 for(const success of [false,true]){
   await insert();
   await page.locator('[data-studio-db=b]').click();
   await page.evaluate(c=>pending.splice(1,1)[0].resolve(c),catalog);
   await firstTable.click();
   await page.evaluate(t=>pending.splice(1,1)[0].resolve(t),table);
   await page.locator('[data-studio-tab=structure]').click();
   if(success)await resolve({changed:true});else await reject();
   assert.equal(await page.locator('#studio-notice').innerText(),'');
   assert.equal(await page.locator('#studio-add-column').count(),1);
   assert.equal(await page.evaluate(()=>pending.length),0);
   await page.locator('[data-studio-db=a]').click();await resolve(catalog);
 }
 // A committed edit must reload this table. A column rename must reset the old sort.
 await firstTable.click();await resolve(table);
 await page.locator('[data-studio-edit]').click();
 await page.locator('#dialog [name=mode_0]').selectOption('value');
 await page.locator('#dialog [name=value_0]').fill('7');
 await page.locator('#dialog-submit').click();
 const edit=await page.evaluate(()=>pending[0].body);
 assert.deepEqual(edit,{action:'update',schema:'public',table:'items',values:{id:'7'},key:{id:'1'},token:'token'});
 await resolve({changed:true});await resolve({...table,rows:[{values:['7'],token:'new'}]});
 await page.locator('.studio-data').filter({hasText:'7'}).waitFor();
 await page.locator('[data-studio-sort]').click();await resolve(table);
 await page.locator('[data-studio-tab=structure]').click();await page.locator('[data-studio-rename]').click();
 await page.locator('#dialog [name=new_name]').fill('new_id');
 await page.locator('#dialog-submit').click();await resolve({changed:true});
 assert.equal(await page.evaluate(()=>pending[0].body.sort),'');
 await resolve({...table,columns:[{name:'new_id',type:'integer',primary:true}],primary_key:['new_id']});
 await page.locator('.studio-data').filter({hasText:'new_id'}).waitFor();
 await page.locator('[data-studio-db=a]').click();await resolve(catalog);
 // Dismissing an in-flight modal and selecting another DB invalidates its callbacks.
 await firstTable.click();await resolve(table);await page.locator('[data-studio-delete]').click();
 await page.locator('#dialog-submit').click();
 assert.equal(await page.evaluate(()=>pending[0].body.action),'delete');
 await page.keyboard.press('Escape');await page.locator('#dialog').waitFor({state:'hidden'});
 await page.locator('[data-studio-db=b]').click();await resolve({changed:true});await resolve(catalog);
 await page.locator('#studio-body').filter({hasText:'Choose a table'}).waitFor();
 assert.equal(await page.locator('#studio-breadcrumb').innerText(),'Beta');
 // Failed SQL never leaves the previous statement's values visible.
 await page.locator('[data-studio-tab=sql]').click();
 const execute=page.locator('#studio-sql-form button');
 await execute.click();await resolve({columns:['old'],rows:[['old value']],affected:1});
 await execute.click();await reject();
 assert.equal(await page.locator('.studio-data').count(),0);
 assert.match(await page.locator('#studio-notice').innerText(),/Fixture unavailable/);
 await execute.click();await resolve({columns:['fresh'],rows:[['new value']],affected:1});
 assert.equal(await page.locator('#studio-notice').innerText(),'');
 // Views have no insert operation. Export the actual page with escaped CSV cells.
 await page.locator('#studio-refresh').click();
 await resolve({...catalog,tables:[{...catalog.tables[0],type:'VIEW'}]});
 await firstTable.click();await resolve({...table,editable:false,rows:[{values:['=2+3']},{values:['a,"b"']}]});
 assert(await page.locator('[data-studio-tab=insert]').isDisabled());
 const downloadEvent=page.waitForEvent('download');
 await page.locator('#studio-csv').click();const file=await downloadEvent;
 assert.equal(fs.readFileSync(await file.path(),'utf8'),'"id"\r\n"\'=2+3"\r\n"a,""b"""');
 // A response after navigation must not touch the new screen.
 await page.locator('#studio-refresh').click();await page.evaluate(()=>document.querySelector('#content').innerHTML='<p id="elsewhere">Another page</p>');await reject();await page.locator('#elsewhere').waitFor();
 assert.deepEqual(errors,[]);console.log('PASS: catalog/table failure, Retry, Browse/Structure/Insert/SQL, CSV, views, switching, stale reads and writes, navigation');
 }finally{await browser.close();}
})().catch(e=>{console.error(e);process.exit(1)});

