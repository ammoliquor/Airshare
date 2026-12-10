// Integration tests for the AirShare server.
// Each run copies server.js + public/ into a throwaway temp folder and starts it there on a
// spare port, so the real uploads/, config.json, shared_files.json and Downloads are never touched.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const WebSocket = require('ws');

const ROOT = path.resolve(__dirname, '..');
const PORT = 3917;
const BASE = `http://127.0.0.1:${PORT}`;
let workDir;
let saveDir;
let serverProc;
let serverLog = '';

before(async () => {
  workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'airshare-test-'));
  saveDir = path.join(workDir, 'saved');
  fs.copyFileSync(path.join(ROOT, 'server.js'), path.join(workDir, 'server.js'));
  fs.cpSync(path.join(ROOT, 'public'), path.join(workDir, 'public'), { recursive: true });
  fs.mkdirSync(path.join(workDir, 'uploads'));
  // A file shared in an earlier session, recorded under a differently-cased folder path
  // (as happens when AirShare is launched from a shortcut vs. a typed path).
  fs.writeFileSync(path.join(workDir, 'uploads', 'earlier.txt'), 'from last session');
  fs.writeFileSync(path.join(workDir, 'shared_files.json'), JSON.stringify([{
    name: 'earlier.txt', size: 17, createdAt: new Date().toISOString(),
    folder: path.join(workDir, 'uploads').toUpperCase(),
  }]));
  fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(workDir, 'node_modules'), 'junction');

  serverProc = spawn(process.execPath, ['server.js'], {
    cwd: workDir,
    env: { ...process.env, PORT: String(PORT), AIRSHARE_NO_BROWSER: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  serverProc.stdout.on('data', (d) => { serverLog += d; });
  serverProc.stderr.on('data', (d) => { serverLog += d; });

  for (let i = 0; i < 50; i++) {
    try { await fetch(`${BASE}/api/config`); break; } catch { await new Promise(r => setTimeout(r, 100)); }
  }
  // Point "Save" at a temp folder so nothing lands in the real Downloads folder.
  const res = await fetch(`${BASE}/api/config`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ downloadDir: saveDir }),
  });
  assert.equal(res.status, 200);
});

after(async () => {
  if (serverProc && serverProc.exitCode === null) {
    const exited = new Promise(r => serverProc.once('exit', r));
    serverProc.kill();
    await exited; // release file handles before deleting the folder
  }
  // Remove the node_modules junction first so rmSync never walks into the real node_modules.
  try { fs.unlinkSync(path.join(workDir, 'node_modules')); } catch {}
  try { fs.rmSync(workDir, { recursive: true, force: true, maxRetries: 5 }); } catch {}
});

async function upload(name, content = 'hello airshare') {
  const fd = new FormData();
  fd.append('files', new Blob([content]), name);
  const res = await fetch(`${BASE}/api/upload`, { method: 'POST', body: fd });
  const body = res.headers.get('content-type')?.includes('json') ? await res.json() : await res.text();
  return { res, body };
}

async function assertServerAlive() {
  assert.equal(serverProc.exitCode, null, `server crashed:\n${serverLog}`);
  const res = await fetch(`${BASE}/api/files`);
  assert.equal(res.status, 200);
}

// ---------------------------------------------------------------- core flows

test('index page is served with hydration data', async () => {
  const res = await fetch(`${BASE}/`);
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.match(html, /window\.__INITIAL_DATA__ = /);
});

test('files from an earlier session are listed even if the folder path differs in case', { skip: process.platform !== 'win32' }, async () => {
  const list = await (await fetch(`${BASE}/api/files`)).json();
  assert.ok(list.some(f => f.name === 'earlier.txt'), 'earlier shared file disappeared from the list');
});

test('upload, list and download a simple file', async () => {
  const { res, body } = await upload('simple.txt', 'simple content');
  assert.equal(res.status, 200);
  assert.equal(body.files[0].name, 'simple.txt');

  const list = await (await fetch(`${BASE}/api/files`)).json();
  assert.ok(list.some(f => f.name === 'simple.txt'));

  const dl = await fetch(`${BASE}${body.files[0].url}`);
  assert.equal(dl.status, 200);
  assert.equal(await dl.text(), 'simple content');
});

test('duplicate upload names get a numbered suffix', async () => {
  await upload('dupe.txt', 'one');
  const { body } = await upload('dupe.txt', 'two');
  assert.equal(body.files[0].name, 'dupe (1).txt');
});

test('download works for names with # , & + ; (like the real audiobook files)', async () => {
  const name = 'Lessons, Mind & Money #AudioBook #booktube+1;.mp3';
  const { body } = await upload(name, 'audio bytes');
  const dl = await fetch(`${BASE}${body.files[0].url}`);
  assert.equal(dl.status, 200, 'file with special characters could not be downloaded');
  assert.equal(await dl.text(), 'audio bytes');
});

test('non-ASCII file names (accents, emoji) keep their name', async () => {
  const name = 'Café résumé 🎵.txt';
  const { res, body } = await upload(name);
  assert.equal(res.status, 200);
  assert.equal(body.files[0].name, name, `name was mangled to: ${body.files[0].name}`);
});

test('download-all returns a complete ZIP', async () => {
  const res = await fetch(`${BASE}/api/files/download-all`);
  assert.equal(res.status, 200);
  const buf = Buffer.from(await res.arrayBuffer());
  assert.equal(buf.subarray(0, 2).toString(), 'PK');
  // End-of-central-directory record must be present, i.e. the archive was not truncated.
  assert.ok(buf.includes(Buffer.from([0x50, 0x4b, 0x05, 0x06])), 'ZIP is truncated (no end record)');
});

test('save copies a held file into the chosen folder, numbering duplicates', async () => {
  await upload('tosave.txt', 'save me');
  for (let i = 0; i < 2; i++) {
    const res = await fetch(`${BASE}/api/files/save`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'tosave.txt' }),
    });
    assert.equal(res.status, 200);
  }
  assert.equal(fs.readFileSync(path.join(saveDir, 'tosave.txt'), 'utf8'), 'save me');
  assert.ok(fs.existsSync(path.join(saveDir, 'tosave (1).txt')));
});

test('delete removes a held file', async () => {
  await upload('deleteme.txt');
  const res = await fetch(`${BASE}/api/files/${encodeURIComponent('deleteme.txt')}`, { method: 'DELETE' });
  assert.equal(res.status, 200);
  assert.ok(!fs.existsSync(path.join(workDir, 'uploads', 'deleteme.txt')));
});

test('clipboard round-trips through the API and WebSocket', async () => {
  const ws = new WebSocket(`ws://127.0.0.1:${PORT}`);
  const got = new Promise((resolve) => {
    ws.on('message', (m) => { const msg = JSON.parse(m); if (msg.type === 'clipboard_update') resolve(msg.text); });
  });
  await new Promise(r => ws.on('open', r));
  await fetch(`${BASE}/api/clipboard`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: 'synced!' }),
  });
  assert.equal(await got, 'synced!');
  ws.close();
});

// ---------------------------------------------------------------- robustness

test('malformed URL escapes do not crash the server', async () => {
  const res = await fetch(`${BASE}/uploads/%E0%A4%A`);
  assert.ok(res.status >= 400 && res.status < 500, `got ${res.status}`);
  await assertServerAlive();
});

test('malformed WebSocket messages do not crash the server', async () => {
  const ws = new WebSocket(`ws://127.0.0.1:${PORT}`);
  await new Promise(r => ws.on('open', r));
  ws.send('not json{');
  ws.send(JSON.stringify({ type: 'clipboard_update' })); // no text
  await new Promise(r => setTimeout(r, 200));
  ws.close();
  await assertServerAlive();
  const clip = await (await fetch(`${BASE}/api/clipboard`)).json();
  assert.equal(typeof clip.text, 'string', `clipboard became ${JSON.stringify(clip.text)}`);
});

test('file names that are invalid on Windows are cleaned up, not hidden in a data stream', async () => {
  const { res, body } = await upload('bad:name?.txt', 'visible');
  assert.equal(res.status, 200);
  assert.equal(body.files[0].name, 'bad_name_.txt');
  assert.equal(fs.readFileSync(path.join(workDir, 'uploads', 'bad_name_.txt'), 'utf8'), 'visible');
  assert.ok(!fs.existsSync(path.join(workDir, 'uploads', 'bad')), 'stray empty file left behind');
  const dl = await fetch(`${BASE}${body.files[0].url}`);
  assert.equal(await dl.text(), 'visible');
});

test('reserved Windows device names are renamed', async () => {
  const { res, body } = await upload('CON.txt', 'device');
  assert.equal(res.status, 200);
  assert.equal(body.files[0].name, '_CON.txt');
});

test('simultaneous uploads with the same name do not overwrite each other', async () => {
  const results = await Promise.all(['A'.repeat(200000), 'B'.repeat(200000)].map(c => upload('race.txt', c)));
  const names = results.map(r => r.body.files[0].name).sort();
  assert.deepEqual(names, ['race (1).txt', 'race.txt']);
  const contents = names.map(n => fs.readFileSync(path.join(workDir, 'uploads', n), 'utf8')[0]).sort();
  assert.deepEqual(contents, ['A', 'B']);
});

test('errors come back as JSON, not an HTML stack trace', async () => {
  const res = await fetch(`${BASE}/api/clipboard`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{not json',
  });
  assert.equal(res.status, 400);
  assert.match(res.headers.get('content-type') || '', /json/);
  await assertServerAlive();
});

// ---------------------------------------------------------------- security

test('upload file name cannot escape the staging folder', async () => {
  const { res } = await upload('../../escaped.txt', 'x');
  assert.equal(res.status, 200);
  assert.ok(!fs.existsSync(path.join(workDir, 'escaped.txt')));
  assert.ok(!fs.existsSync(path.join(path.dirname(workDir), 'escaped.txt')));
});

test('/uploads cannot read files outside the shared list', async () => {
  for (const p of ['/uploads/..%2Fserver.js', '/uploads/../server.js', '/uploads/config.json']) {
    const res = await fetch(`${BASE}${p}`);
    assert.notEqual(res.status, 200, `${p} was served`);
  }
});

test('delete cannot remove files outside the staging folder', async () => {
  await fetch(`${BASE}/api/files/..%2Fserver.js`, { method: 'DELETE' });
  assert.ok(fs.existsSync(path.join(workDir, 'server.js')));
});

test('clipboard text cannot inject script into the page', async () => {
  const payload = '</script><script>window.__pwned=1</script>';
  await fetch(`${BASE}/api/clipboard`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: payload }),
  });
  const html = await (await fetch(`${BASE}/`)).text();
  assert.ok(!html.includes('<script>window.__pwned=1</script>'), 'clipboard text broke out of the <script> tag (stored XSS)');
});

test('clipboard text with $ patterns does not corrupt the page', async () => {
  await fetch(`${BASE}/api/clipboard`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: "costs $& and $' ok" }),
  });
  const html = await (await fetch(`${BASE}/`)).text();
  assert.equal((html.match(/<\/head>/g) || []).length, 1, 'page HTML was duplicated/corrupted');
  assert.ok(html.includes("costs $& and $' ok"));
});

test('a different website cannot trigger PC-only actions (CSRF)', async () => {
  const secret = path.join(workDir, 'secret.txt');
  fs.writeFileSync(secret, 'private');
  // What an HTML <form> on a malicious site would send to localhost from the PC's own browser.
  const res = await fetch(`${BASE}/api/add-by-path`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: 'https://evil.example' },
    body: new URLSearchParams({ filepath: secret }),
  });
  assert.notEqual(res.status, 200, 'cross-site request was able to share a private PC file to the network');
});

test('same-site requests from the app still work', async () => {
  const res = await fetch(`${BASE}/api/clipboard`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: BASE },
    body: JSON.stringify({ text: 'from the app' }),
  });
  assert.equal(res.status, 200);
});

test('requests through a foreign domain name are refused (DNS rebinding)', async () => {
  const status = await new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port: PORT, path: '/api/clipboard', headers: { Host: `evil.example:${PORT}` } },
      (res) => { res.resume(); resolve(res.statusCode); }).on('error', reject);
  });
  assert.equal(status, 403);
});

test('other websites cannot open a WebSocket to read the clipboard', async () => {
  const ws = new WebSocket(`ws://127.0.0.1:${PORT}`, { origin: 'https://evil.example' });
  const outcome = await new Promise((resolve) => {
    ws.on('open', () => resolve('open'));
    ws.on('error', () => resolve('rejected'));
  });
  ws.terminate();
  assert.equal(outcome, 'rejected');
});
