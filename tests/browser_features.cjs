// Run through tests/browser_features.py. Requires Playwright and a Chromium binary.
const {chromium}=require('playwright');const assert=require('node:assert/strict');const fs=require('node:fs');
(async()=>{const browser=await chromium.launch({executablePath:process.env.CGPANEL_CHROMIUM||(fs.existsSync('/usr/bin/chromium')?'/usr/bin/chromium':undefined),headless:true,args:['--no-sandbox']});
const page=await browser.newPage({viewport:{width:1440,height:1000}});const errors=[];page.on('pageerror',e=>errors.push(e.message));
await page.goto(process.env.CGPANEL_BROWSER_URL);await page.locator('[name=username]').fill('admin');await page.locator('[name=password]').fill(process.env.CGPANEL_BROWSER_PASSWORD);await page.locator('#login button[type=submit]').click();await page.locator('#panel').waitFor({state:'visible'});await page.evaluate(()=>{for(const key of Object.keys(localStorage))localStorage.removeItem(key);document.querySelector('#cgp-tour')?.remove();localStorage.setItem('cgp-tour-v5-'+JSON.parse('null'),'1')});
// Browser traffic below belongs to example.com. SQLite creation timestamps
// have one-second resolution, so a subdomain can legitimately sort first.
await page.evaluate(() => sessionStorage.setItem('cgp-domain', 'a'.repeat(32)));
for(const width of [1440,390]){await page.setViewportSize({width,height:1000});for(const route of ['protection','captcha','analytics','mcp','login-security','database-studio','domains','apps','mail','updates']){
await page.goto(process.env.CGPANEL_BROWSER_URL+'/#'+route);await page.waitForFunction(()=>!document.querySelector('#content .busy'));await page.waitForTimeout(100);await page.evaluate(()=>document.querySelector('#cgp-tour')?.remove());
const text=await page.locator('#content').innerText();assert(!text.includes('Failed to')&&!text.includes('Unknown operation'),route+': '+text);
if(['protection','captcha'].includes(route)){
 const field=page.locator('#protection-form input').first();assert(await field.evaluate(el=>getComputedStyle(el).display)==='block'||await field.evaluate(el=>el.getBoundingClientRect().width)>150);
 assert(await page.locator('#protection-form').evaluate(el=>el.getBoundingClientRect().right<=innerWidth+1),route+' form overflows');
 if(route==='captcha')assert.equal(await page.locator('[name=secret]').getAttribute('required'),null);
}
if(route==='analytics')await page.locator('#heatmap-kind').selectOption('move');
if(route==='domains')assert(text.includes('Subdomain of example.com'));
fs.mkdirSync(process.env.CGPANEL_SCREENSHOTS,{recursive:true});await page.screenshot({path:process.env.CGPANEL_SCREENSHOTS+'/'+route+'-'+width+'.png',fullPage:true});
}}
await page.setViewportSize({width:1440,height:1000});await page.goto(process.env.CGPANEL_BROWSER_URL+'/#editor?app='+('c'.repeat(32))+'&path=test.txt');await page.locator('#fm-text').waitFor();await page.locator('#fm-find').fill('NEEDLE');await page.locator('#fm-find').press('Enter');assert((await page.locator('#fm-text').evaluate(el=>el.scrollTop))>500);assert.equal(await page.locator('#fm-text').evaluate(el=>el.value.slice(el.selectionStart,el.selectionEnd)),'NEEDLE');await page.locator('#fm-find').press('Enter');assert((await page.locator('#fm-find-status').innerText()).includes('Wrapped'));await page.locator('#fm-text').press('Control+f');assert(await page.locator('#fm-find').evaluate(el=>el===document.activeElement));

await page.goto(process.env.CGPANEL_BROWSER_URL+'/#databases');await page.locator('[data-database-size]').filter({hasText:'10.49 MB'}).waitFor();
await page.goto(process.env.CGPANEL_BROWSER_URL+'/#database-studio');await page.locator('[data-studio-table]').first().click();await page.locator('.studio-data').waitFor();assert((await page.locator('#studio-body').innerText()).includes('hello'));
await page.locator('[data-studio-edit]').click();await page.locator('[name=mode_1]').selectOption('value');await page.locator('[name=value_1]').fill('edited');await page.locator('#dialog-submit').click();await page.locator('#dialog').waitFor({state:'hidden'});assert((await page.locator('#studio-body').innerText()).includes('edited'));
await page.locator('[data-studio-empty]').click();await page.locator('[name=confirm]').fill('wrong');await page.locator('#dialog-submit').click();await page.locator('#dialog-error').filter({hasText:'exact table name'}).waitFor();await page.locator('[name=confirm]').fill('items');await page.locator('#dialog-submit').click();await page.locator('#dialog').waitFor({state:'hidden'});await page.locator('#studio-body').filter({hasText:'No rows'}).waitFor();
await page.locator('[data-studio-tab=insert]').click();await page.locator('[name=mode_1]').selectOption('value');await page.locator('[name=value_1]').fill('inserted in browser');await page.locator('#studio-insert button').click();await page.locator('#studio-body').filter({hasText:'inserted in browser'}).waitFor();
const downloadEvent=page.waitForEvent('download');await page.locator('#studio-csv').click();const download=await downloadEvent;assert.equal(download.suggestedFilename(),'database-page.csv');assert(fs.readFileSync(await download.path(),'utf8').includes('inserted in browser'));
await page.locator('[data-studio-delete]').click();await page.locator('#dialog-submit').click();await page.locator('#dialog').waitFor({state:'hidden'});await page.locator('#studio-body').filter({hasText:'No rows'}).waitFor();
await page.locator('#studio-create').click();await page.locator('[name=table]').fill('new_table');await page.locator('#dialog-submit').click();await page.locator('#dialog').waitFor({state:'hidden'});await page.locator('#studio-heading').filter({hasText:'new_table'}).waitFor();await page.locator('[data-studio-tab=structure]').click();await page.locator('#studio-drop-table').click();await page.locator('[name=confirm]').fill('new_table');await page.locator('#dialog-submit').click();await page.locator('#dialog').waitFor({state:'hidden'});
await page.goto(process.env.CGPANEL_BROWSER_URL+'/#users');await page.locator('[data-user-delete]').click();await page.locator('[name=confirm_username]').fill('wrong');await page.locator('[name=purge_data]').check();await page.locator('#dialog-submit').click();await page.locator('#dialog-error').filter({hasText:'exact username'}).waitFor();await page.locator('#cancel-dialog').click();
await page.goto(process.env.CGPANEL_BROWSER_URL+'/#analytics');await page.locator('[data-v2="analytics-config"]').click();await page.locator('[name=analytics]').check();await page.locator('[name=clicks]').check();await page.locator('[name=automatic_tracking]').check();await page.locator('#dialog-submit').click();await page.locator('#dialog').waitFor({state:'hidden'});assert(page.url().endsWith('#analytics'));
// Exercise actual browser beacons, trusted clicks and SPA navigation against the real collector.
const site=await browser.newPage();
const monitoring=await page.evaluate(async()=>await (await fetch('/api/v2/monitor/'+('a'.repeat(32)))).json());
await site.route('http://example.com/**',async route=>{
 const request=route.request(),url=new URL(request.url());
 if(url.pathname.startsWith('/__cgpanel/')){const response=await route.fetch({url:process.env.CGPANEL_BROWSER_URL+'/telemetry/'+url.pathname.slice('/__cgpanel/'.length)});await route.fulfill({response});return;}
 await route.fulfill({contentType:'text/html',body:`<!doctype html><html><head><script defer data-pointer="true" src="/__cgpanel/tracker.js" data-site="${'a'.repeat(32)}" data-key="${monitoring.settings.analytics_key}"></script><script defer data-pointer="true" src="/__cgpanel/tracker.js" data-site="${'a'.repeat(32)}" data-key="${monitoring.settings.analytics_key}"></script></head><body><button data-cgp-label="pricing">Pricing</button><input value="private value"></body></html>`});
});
await site.goto('http://example.com/welcome?secret=discard');await site.waitForFunction(()=>!!window.CGPanelAnalytics);await site.locator('button').click();await site.evaluate(()=>history.pushState({},'', '/pricing?secret=discard'));await site.mouse.move(100,120);
await page.waitForFunction(async()=>{const data=await (await fetch('/api/v2/analytics/'+('a'.repeat(32)))).json();return data.pages?.some(p=>p.path==='/pricing')&&data.daily.reduce((n,d)=>n+d.views,0)===2;});
assert.equal(await page.locator('#v2-domain').inputValue(), 'a'.repeat(32));
const refreshed = page.waitForResponse(r => r.url().includes('/api/v2/analytics/' + 'a'.repeat(32)));
await page.locator('[data-v2=refresh]').click();
const report = await (await refreshed).json();
assert(report.pages.some(p => p.path === '/pricing'), 'Refresh omitted the captured navigation');
await page.waitForFunction(()=>document.querySelector('#content')?.textContent.includes('/pricing'));assert((await page.locator('#content').innerText()).includes('pricing'));await site.close();
assert.deepEqual(errors,[]);await browser.close();console.log('PASS: 20 desktop/mobile views, analytics controls, domain grouping, editor find/scroll/wrap/Ctrl+F; no browser exceptions');})().catch(e=>{console.error(e);process.exit(1)});
