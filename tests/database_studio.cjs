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
  window.pending=[];window.render=databaseWorkspace({esc:s=>String(s??'').replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('"','&quot;'),modal:()=>{},toast:()=>{},api:(path,method,body)=>path==='/resources/databases'?Promise.resolve(databases):new Promise((resolve,reject)=>pending.push({path,body,resolve,reject}))});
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
 // A response after navigation must not touch the new screen.
 await page.locator('#studio-refresh').click();await page.evaluate(()=>document.querySelector('#content').innerHTML='<p id="elsewhere">Another page</p>');await reject();await page.locator('#elsewhere').waitFor();
 assert.deepEqual(errors,[]);console.log('PASS: catalog/table failure, Retry, Browse/Structure/Insert/SQL, switching, stale success/error and navigation');
 }finally{await browser.close();}
})().catch(e=>{console.error(e);process.exit(1)});

