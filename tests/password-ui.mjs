import { chromium } from 'playwright';
import { readFileSync } from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import assert from 'node:assert/strict';
const base = new URL('../', import.meta.url);
const browser = await chromium.launch({ channel: 'msedge', headless: true });
try {
  for (const width of [1280, 360]) {
    const page = await browser.newPage({ viewport: { width, height: width > 400 ? 800 : 700 } });
    let calls = 0,
      issues = [],
      approval = '',
      changed = false,
      isLogin = false;
    const rand = () => randomBytes(16).toString('hex');
    const current = rand(),
      newer = rand().slice(0, 8);
    page.on('pageerror', (e) => issues.push(e.name));
    await page.route('**/*', async (route) => {
      const url = new URL(route.request().url());
      if (url.hostname === 'cdn.jsdelivr.net') {
        return route.fulfill({
          contentType: 'text/javascript',
          body: `window.supabase={ createClient:()=>({
        rpc:(name,args)=>fetch('/mock/'+name,{method:'POST',body:JSON.stringify(args)}).then(r=>r.json()),
        from:()=>({select:()=>({order:async()=>({data:[]})})})
      })}`,
        });
      }
      if (url.hostname !== 'localhost') return route.abort();
      if (url.pathname.startsWith('/mock/')) {
        const arg = route.request().postDataJSON();
        let data;
        switch (url.pathname.slice(6)) {
          case 'password_approval_expiry':
            data = approval === arg.p_request_id ? new Date(Date.now() + 1800000).toISOString() : null;
            break;
          case 'change_my_password': {
            calls++;
            const hash = createHash('sha256')
              .update(arg.p_proof + ':' + arg.p_id)
              .digest('hex');
            if (arg.p_current_pw !== current || arg.p_id !== 'demo') data = { error: 'credentials' };
            else if (hash !== approval) data = { error: 'approval' };
            else if (arg.p_new_pw === newer) {
              changed = true;
              data = { success: true };
            } else data = { error: 'invalid' };
            break;
          }
          case 'export_inventory_backup':
            data = {
              format: 'domom-stock/v1',
              exported_at: new Date().toISOString(),
              stock: [{ no: 1 }],
              history: [{ id: '1' }],
            };
            break;
          case 'do_login':
            if (changed && arg.p_pw === newer) {
              data = { token: rand(), role: 'admin', name: 'test' };
              isLogin = true;
            }
            break;
          default:
            issues.push('unexpected rpc');
        }
        return route.fulfill({ json: { data, error: null } });
      }
      const p = url.pathname.slice(1) || 'index.html';
      if (p.startsWith('assets/')) return route.fulfill({ status: 404 });
      if (!['index.html', 'js/app.js', 'js/backup.js', 'css/style.css'].includes(p))
        return route.abort();
      return route.fulfill({
        body: readFileSync(new URL(p, base)),
        contentType: p.endsWith('js')
          ? 'text/javascript'
          : p.endsWith('css')
            ? 'text/css'
            : 'text/html; charset=utf-8',
      });
    });
    await page.addInitScript((pw) => {
      localStorage.setItem('domom_last_id', 'demo');
      localStorage.setItem('domom_last_pw', pw);
    }, current);
    await page.goto('http://localhost/');
    const q = (sel) => page.locator('#' + sel);
    await q('login-change').click();
    await q('approval-id').waitFor({ state: 'attached' });
    const first = await q('approval-id').textContent();
    assert.equal(first.length, 64);
    await q('cancel-change').click();
    await q('login-change').click();
    assert.notEqual(first, await q('approval-id').textContent());
    const change = async (v, w) => {
      await q('change-new').fill(v);
      await q('change-repeat').fill(w);
      await q('save-change').click();
    };
    await change(newer, current);
    assert.equal(calls, 0);
    assert.equal(newer.length, 8);
    await change(newer.slice(0, 7), newer.slice(0, 7));
    assert.match(await q('change-error').textContent(), /8자/);
    assert.equal(calls, 0);
    await change(newer, newer);
    await page.getByText(/최초 변경 승인을/).waitFor({ timeout: 3000 });
    assert.equal(calls, 1);
    approval = await q('approval-id').textContent();
    await q('check-approval').click();
    await q('approval-notice').waitFor({ timeout: 3000 });
    assert.ok(
      await page.evaluate(
        () =>
          document.documentElement.scrollWidth <= innerWidth &&
          document.querySelector('dialog').scrollWidth <= document.querySelector('dialog').clientWidth,
      ),
    );
    await q('change-new').fill('');
    await q('change-repeat').fill('');
    await change(newer, newer);
    await q('login-notice').waitFor({ timeout: 3000 });
    assert.ok(changed);
    assert.ok(
      await page.evaluate(
        () => !localStorage.getItem('domom_last_pw') && !sessionStorage.getItem('domom_session'),
      ),
    );
    await q('login-pw').fill(newer);
    await q('login-btn').click();
    await q('nav-settings').click({ timeout: 3000 });
    assert.ok(isLogin);
    assert.ok(await page.evaluate(() => !localStorage.getItem('domom_last_pw')));
    const download = page.waitForEvent('download', { timeout: 4000 });
    await q('export-inventory').click();
    const file = await download;
    assert.match(file.suggestedFilename(), /^domom-stock-.*Z[.]json$/);
    const saved = JSON.parse(readFileSync(await file.path(), 'utf8'));
    assert.deepEqual(Object.keys(saved).sort(), ['exported_at', 'format', 'history', 'stock']);
    assert.deepEqual(saved.stock, [{ no: 1 }]);
    assert.deepEqual(saved.history, [{ id: '1' }]);
    await q('settings-change').click();
    assert.ok(await q('change-id').evaluate((el) => el.readOnly));
    await q('cancel-change').click();
    assert.deepEqual(issues, []);
    console.log(
      'PASS: 7 rejected, 8 accepted. Edge mock ' + width + 'px, approval, input checks, logout, login, settings and storage',
    );
    await page.close();
  }
} finally {
  await browser.close();
}
