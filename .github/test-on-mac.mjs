// Opens the hosted page once in real Google Chrome on a macOS runner and saves the record it produced.
// Run by .github/workflows/test-on-mac.yml. Needs Node 22+ (global fetch and WebSocket).
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const url = process.argv[2];
const outDir = process.argv[3];
const chrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const port = 9333;
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'mbc-'));
fs.mkdirSync(outDir, { recursive: true });

const child = spawn(chrome, [
  `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`,
  '--no-first-run', '--no-default-browser-check', url,
], { stdio: 'ignore' });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = '';
try {
  let target;
  for (let i = 0; i < 60 && !target; i++) {
    await sleep(1000);
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
      target = list.find((t) => t.type === 'page' && t.url.startsWith(url.split('?')[0]));
    } catch {}
  }
  if (!target) throw new Error('Chrome did not open the page');
  const version = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
  console.log('browser:', version.Browser);

  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  let id = 0;
  const pending = new Map();
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
  };
  const evaluate = (expression) => new Promise((res) => {
    const n = ++id;
    pending.set(n, (m) => res(m.result?.result?.value));
    ws.send(JSON.stringify({ id: n, method: 'Runtime.evaluate', params: { expression, returnByValue: true, awaitPromise: true } }));
  });

  let text = '';
  for (let i = 0; i < 90; i++) {
    await sleep(1000);
    text = (await evaluate('document.body.innerText')) || '';
    if (/were sent|Please open in Google Chrome|copy from below|could not be sent/i.test(text)) break;
  }
  fs.writeFileSync(path.join(outDir, 'page-text.txt'), text);
  console.log('page says:', text.split('\n').map((s) => s.trim()).filter(Boolean).slice(0, 4).join(' | '));

  const json = await evaluate(`(() => {
    const els = [...document.querySelectorAll('pre, textarea, code')];
    let best = '';
    for (const e of els) { const t = e.value || e.textContent || ''; if (t.length > best.length) best = t; }
    return best;
  })()`);
  if (json && json.trim().startsWith('{')) {
    fs.writeFileSync(path.join(outDir, 'record.json'), json);
    const r = JSON.parse(json);
    console.log('record bytes:', json.length, '| label:', r.meta?.label, '| errors:', JSON.stringify(r.meta?.errors || []).slice(0, 300));
    console.log('platform:', r.identity?.platform, '| uaData platform:', r.identity?.userAgentData?.platform ?? r.identity?.uaData?.platform);
    console.log('screen:', JSON.stringify(r.screen).slice(0, 300));
  } else {
    failed = 'no record JSON found on the page';
  }
  if (!/were sent/i.test(text)) failed = failed || 'the page did not report that the details were sent';

  // The optional second step: one real click, then the page adds the audio details.
  const send = (method, params) => new Promise((res) => {
    const n = ++id;
    pending.set(n, res);
    ws.send(JSON.stringify({ id: n, method, params }));
  });
  for (const type of ['mousePressed', 'mouseReleased']) {
    await send('Input.dispatchMouseEvent', { type, x: 200, y: 300, button: 'left', clickCount: 1 });
  }
  let after = '';
  for (let i = 0; i < 20; i++) {
    await sleep(500);
    after = (await evaluate('document.body.innerText')) || '';
    if (/Added, thank you/i.test(after)) break;
  }
  const all = await evaluate(`(() => {
    const els = [...document.querySelectorAll('pre, textarea, code')];
    let best = '';
    for (const e of els) { const t = e.value || e.textContent || ''; if (t.length > best.length) best = t; }
    return best;
  })()`);
  fs.writeFileSync(path.join(outDir, 'after-click.json'), all || '');
  const m = /"outputLatencyReadings"\s*:\s*\[([^\]]*)\]/.exec(all || '');
  console.log('after click:', /Added, thank you/i.test(after) ? 'page says added' : 'page did NOT say added', '| outputLatency readings:', m ? m[1].replace(/\s+/g, ' ') : 'none found', '| context state:', (/"state"\s*:\s*"running"/.test(all || '') ? 'running' : 'not running'));
  if (!/Added, thank you/i.test(after)) failed = failed || 'the audio follow-up did not complete after a click';
  ws.close();
} catch (e) {
  failed = String(e && e.message || e);
} finally {
  child.kill('SIGTERM');
}
if (failed) { console.error('FAILED:', failed); process.exit(1); }
console.log('OK');
