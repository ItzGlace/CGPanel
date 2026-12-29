const {chromium} = require('playwright');
const assert = require('node:assert/strict');

(async () => {
  const browser = await chromium.launch({executablePath: process.env.CGPANEL_CHROME_PATH});
  try {
    const page = await browser.newPage({viewport:{width:390, height:844}});
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.route('https://updates.test/**', route => {
      switch (new URL(route.request().url()).pathname) {
        case '/workspace.js': return route.fulfill({path:'web/workspace.js'});
        case '/live.js': return route.fulfill({contentType:'text/javascript', body:`
          export const live = {subscribe(name, callback, options) {
            if (name !== 'updates') throw Error('Unexpected topic ' + name);
            window.receive = callback;
            window.offline = options.onError;
            return () => {};
          }};
        `});
        case '/updates.css': return route.fulfill({path:'web/updates.css'});
        default: return route.fulfill({contentType:'text/html', body:
          '<link rel="stylesheet" href="/updates.css"><main id="content"></main><dialog id="dialog"></dialog>'});
      }
    });
    await page.goto('https://updates.test/');
    const initial = {installed:'0.7.2', channel:'apt', config:{enabled:false}, status:{}};
    await page.evaluate(async initial => {
      const {workspaceTools} = await import('/workspace.js');
      window.posts = [];
      window.user = {role:'admin'};
      const tools = workspaceTools({
        api: async (path, method, body) => {
          if (path !== '/v4/updates') throw Error(path);
          if (method !== 'POST') return initial;
          posts.push(body);
          if (window.rejectChange) throw Error('Cannot save preferences');
          return {accepted:true};
        },
        glyph:() => '', esc:String, toast:() => {}, getCurrent:() => 'updates', getMe:() => user,
        modal:(title, fields, submit, handler) => { window.confirmUpdate = handler; }
      });
      await tools.render('updates');
    }, initial);
    const check = page.locator('[data-fm=check]'), install = page.locator('[data-fm=apply]');
    const toggle = page.locator('#auto-update');
    const push = data => page.evaluate(data => receive(data), data);
    const text = id => page.locator('#update-' + id).innerText();
    assert.equal(await text('source'), 'Signed APT repository');
    assert(await install.isHidden());
    await check.click();
    assert(await check.isDisabled());
    await push(initial);
    assert(await check.isDisabled(), 'A stale snapshot cannot complete a queued check');
    await push({...initial, status:{state:'checking', started_at:1}});
    assert.equal(await page.locator('progress').getAttribute('value'), null);
    const available = {...initial, status:{state:'available', started_at:1, checked_at:2, available:'v0.8.0',
      release_url:'javascript:alert(1)', release_notes:'<img src=x onerror=alert(1)>'}};
    await push(available);
    assert(await check.isEnabled());
    assert(await install.isVisible());
    assert.equal(await page.locator('#update-notes').getAttribute('href'), 'https://github.com/ItzGlace/CGPanel/releases/tag/v0.8.0');
    assert.equal(await page.locator('#update-body img').count(), 0);
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await page.evaluate(() => window.rejectChange = true);
    await toggle.click();
    assert.equal(await text('request'), 'Cannot save preferences');
    assert(!(await toggle.isChecked()), 'Failed preference save must restore authoritative state');
    await page.evaluate(() => window.rejectChange = false);
    await toggle.click();
    assert(await toggle.isChecked());
    await install.click();
    await page.evaluate(() => confirmUpdate());
    assert.deepEqual(await page.evaluate(() => posts), [
      {action:'check'}, {action:'settings', enabled:true}, {action:'settings', enabled:true}, {action:'apply'}
    ]);
    await push({...available, status:{...available.status, state:'installing', progress:65, stage:'Taking snapshot'}});
    assert.equal(await text('stage'), 'Taking snapshot');
    assert.equal(await page.locator('progress').getAttribute('value'), '65');
    assert(await check.isDisabled());
    await page.evaluate(() => offline('Panel restart'));
    assert.match(await text('offline'), /Panel restart/);
    await push({...available, status:{...available.status, state:'failed', error:'Disk full. Free some space.'}});
    assert.equal(await text('problem'), 'Disk full. Free some space.');
    assert(await install.isEnabled());
    assert(await page.locator('#update-offline').isHidden());
    await install.click();
    await push({...available, installed:'0.8.0', status:{state:'current', available:'v0.8.0'}});
    assert(await install.isHidden());
    await assert.rejects(page.evaluate(() => confirmUpdate()), /status changed/);
    await push({...available, channel:'github', status:{...available.status, channel:'apt'}});
    assert.equal(await text('source'), 'Stable GitHub releases');
    assert(await install.isHidden(), 'Discard cached metadata from another channel');
    await push({...available, channel:'unknown'});
    assert(await install.isHidden());
    await push({...initial, config:{enabled:false, valid:false}});
    await page.locator('#update-save-off').click();
    assert.deepEqual(await page.evaluate(() => posts.at(-1)), {action:'settings', enabled:false});
    assert(await page.locator('#update-save-off').isHidden());
    await page.evaluate(() => window.user = null);
    await push(available);
    assert(await install.isHidden(), 'Ignore delivery after logout');
    assert.deepEqual(errors, []);
    console.log('PASS: update channels, safe release links, manual check, preferences, install, reconnect, recovery and stale snapshots');
  } finally {
    await browser.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
