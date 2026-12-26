import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { build } from 'esbuild';
import { ftsQuery } from '../src/search-query.ts';

const bundle = await build({ entryPoints: ['src/index.ts'], bundle: true, platform: 'browser', format: 'esm', target: 'es2022', write: false });
const { default: worker } = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`);
const first = '義務教育語文課程標準中「文學閱讀與創意表達」的學習內容如何表述？僅據檢索材料簡答。（結尾請附記號 N123ABC）';
const follow = '義務教育語文課程標準「文學閱讀與創意表達」的學習內容如何體現創意表達？依據上一答和課標簡答。';
const evidence = '文学阅读与创意表达。学习内容包括阅读文学作品和创意表达。';

function fixture(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(readFileSync(new URL('../migrations/0008_research_dialogs.sql', import.meta.url), 'utf8'));
  db.exec(`
    CREATE TABLE paragraphs(id,document_id,page_number,source_locator,body,citation_allowed,ordinal);
    CREATE VIRTUAL TABLE paragraph_fts USING fts5(body, heading, document_id UNINDEXED, paragraph_id UNINDEXED, tokenize='trigram');
    CREATE TABLE documents(id,title,version_label,source_url,citation_allowed,stage,sort_year,corpus_release_id);
    CREATE TABLE document_classifications(document_id,entity_kind,taxonomy_entity_kind,display_facet,canonical_subject,scope_label,source_subject_label,subject_family,scope_kind);
    CREATE TABLE site_meta(key,value);
    INSERT INTO site_meta VALUES ('current_corpus_release_id','corpus-fixture');
    INSERT INTO documents VALUES ('doc','测试资料','2022','',1,'初中',2022,'corpus-fixture');
    INSERT INTO document_classifications VALUES ('doc','subject','subject','语文','语文',null,null,null,null);
    INSERT INTO paragraphs VALUES (12,'doc',1,'第一段','${evidence}',1,1);
    INSERT INTO paragraph_fts SELECT body,'',document_id,id FROM paragraphs;
    CREATE TABLE rate_limits(bucket,actor_hash,window_start,count, UNIQUE(bucket,actor_hash,window_start));
    CREATE TABLE ai_citation_logs(id,actor_hash,query_hash,subject_filter,retrieved_paragraph_ids,cited_paragraph_ids,model_label,status);
  `);
  const counts = JSON.stringify(Object.fromEntries(['subjects','periods','document_relations','chapters','document_classifications','document_sources','primary_document_sources','subject_insights','terms','term_relations','version_diffs','online_verifications','online_evidence'].map(k => [k, 0])));
  const corpus = {
    release_id: 'corpus-fixture', manifest_sha256: 'a'.repeat(64), state: 'ready', accepted_ocr_documents: 0,
    live_accepted_ocr_documents: 0, expected_core_counts_json: counts, actual_core_counts_json: counts, live_core_counts_json: counts,
  };
  for (const kind of ['documents', 'paragraphs', 'fts_rows', 'page_gates', 'displayed_paragraphs', 'chunks']) {
    for (const prefix of ['expected', 'actual', 'live']) corpus[`${prefix}_${kind}`] = 1;
  }
  const calls = [];
  const env = {
    SITE_ORIGIN: 'https://curriculum.bdfz.net', AI_ORIGIN: 'https://curriculum.bdfz.net',
    HASH_SALT: 'test-only', APIS_CALLER_TOKEN: 'test-only', AI_MODEL_LABEL: 'test',
    DB: { prepare(sql) {
      if (sql.includes('FROM corpus_import_releases r')) return { first: () => structuredClone(corpus) };
      const stmt = db.prepare(sql);
      return { bind(...args) {
        return { first: () => stmt.get(...args) ?? null, run: () => stmt.run(...args), all: () => ({ results: stmt.all(...args) }) };
      } };
    } },
    USER_CENTER: { async fetch(req) {
      const cookie = req.headers.get('cookie');
      if (req.url.endsWith('/api/session')) return Response.json({ authenticated: true, user: { slug: 'shared-display-name' } });
      assert.match(req.url, /\/api\/learning-operations\?context=1$/);
      return Response.json({ ok: true, scope: cookie.endsWith('A') ? 'a'.repeat(64) : 'b'.repeat(64), schemaVersion: 'bdfz-learning-operation-v1' });
    } },
    APIS: { async fetch(req) {
      calls.push(await req.json());
      return Response.json({ answer: JSON.stringify({ claims: [{ text: '学习内容包含创意表达。', ids: [12] }] }) });
    } },
  };
  const request = (path, body, actor = 'A') => worker.fetch(new Request(env.SITE_ORIGIN + path, {
    method: body ? 'POST' : 'GET',
    headers: { origin: env.SITE_ORIGIN, cookie: actor ? `bdfz_uc_session=${actor}` : '', 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  }), env);
  const read = async (scope = '', actor) => {
    const response = await request('/api/ai/dialog?scope=' + scope, null, actor);
    assert.equal(response.status, 200);
    assert.match(response.headers.get('cache-control'), /no-store/);
    return response.json();
  };
  const change = ({ scope, guard }) => ({ scope, guard });
  const send = (state, query, actor, history = state.turns) => request('/api/ai/chat', {
    dialog: change(state), query, history: history.map(({ question, answer }) => ({ question, answer })),
  }, actor);
  const reset = state => request('/api/ai/dialog', change(state));
  return { db, env, calls, request, read, send, reset, corpus };
}

test('trigram lookup finds traditional curriculum vocabulary without changing the prompt or citation text', async t => {
  const { db, calls, send, read } = fixture(t);
  const hits = match => db.prepare('SELECT COUNT(*) n FROM paragraph_fts WHERE paragraph_fts MATCH ?').get(match).n;
  assert.equal(hits(ftsQuery(follow)), 0);
  assert.equal(hits(ftsQuery(follow, true)), 1);
  assert.equal((await send(await read(), first)).status, 200);
  const one = await read();
  assert.equal(one.turns[0].question, first);
  assert.equal(one.turns[0].citations[0].excerpt, evidence);
  const response = await send(one, follow);
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(result.mode, 'answer');
  assert.deepEqual(calls[1].contents.map(c => c.role), ['user','model','user']);
  assert.deepEqual(calls[1].contents.slice(0,2).map(c => c.parts[0].text), [first, one.turns[0].answer]);
  assert.ok(calls[1].contents[2].parts[0].text.includes(follow));
  const restored = await read();
  assert.deepEqual(restored, result.dialog);
  assert.deepEqual(restored.turns.map(t => t.question), [first, follow]);
  assert.equal((await send(restored, '請把上一答濃縮成一句話。')).status, 200);
  assert.equal(calls.length, 3);
  const missing = await send(await read(), '不存在的別國火星旅行記號XYZ');
  assert.equal(missing.status, 422);
  assert.match((await missing.json()).error, /没有找到足够证据/);
  assert.equal((await read()).turns.length, 3);
  assert.equal((await read()).question, '不存在的別國火星旅行記號XYZ');
  assert.equal(calls.length, 3);
});

test('owner, corpus and subject cannot share, truncate or replay a thread', async t => {
  const { env, request, calls, send, read, corpus } = fixture(t);
  assert.equal((await request('/api/ai/dialog', null, '')).status, 401);
  assert.equal((await request('/api/ai/dialog?scope=unknown')).status, 400);
  const initial = await read('chinese');
  assert.equal((await send(initial, first)).status, 200);
  const one = await read('chinese');
  assert.notEqual(initial.guard, one.guard);
  assert.equal((await send(initial, first)).status, 409);
  assert.equal((await send(one, first, 'A', [])).status, 409);
  assert.equal((await send(one, first, 'B')).status, 409);
  assert.equal((await read('chinese', 'B')).turns.length, 0);
  assert.equal((await read()).turns.length, 0);
  assert.deepEqual(await read('chinese'), one);
  corpus.release_id = 'new-corpus';
  assert.equal((await read('chinese')).turns.length, 0);
  assert.equal(calls.length, 1);
  env.USER_CENTER.fetch = async () => Response.json({ authenticated: true, user: { slug: 'same' } });
  assert.equal((await request('/api/ai/dialog')).status, 503);
});

test('in-flight reload never redispatches, and a late answer cannot replace a new conversation', async t => {
  const { env, send, calls, read, reset } = fixture(t);
  const original = env.APIS.fetch;
  const started = Promise.withResolvers();
  const resume = Promise.withResolvers();
  env.APIS.fetch = async req => { started.resolve(); await resume.promise; return original(req); };
  const initial = await read();
  const inFlight = send(initial, first);
  await started.promise;
  const pending = await read();
  assert.equal(pending.pending, true);
  assert.equal(pending.question, first);
  assert.equal((await send(initial, first)).status, 409);
  assert.equal((await send(pending, first)).status, 409);
  const next = await (await reset(pending)).json();
  assert.equal(next.pending, false);
  assert.equal((await reset(pending)).status, 409);
  resume.resolve();
  assert.equal((await inFlight).status, 409);
  assert.deepEqual(await read(), next);
  assert.equal(calls.length, 1);
});

test('zero citation eligibility and oversized evidence remain distinct refusals before dispatch', async t => {
  const { db, send, read, calls } = fixture(t);
  db.exec('UPDATE paragraphs SET citation_allowed=0');
  const refused = await send(await read(), first);
  assert.equal(refused.status, 422);
  assert.match((await refused.json()).error, /没有找到足够证据/);
  db.prepare('UPDATE paragraphs SET citation_allowed=1,body=?').run('文字'.repeat(50000));
  const big = await send(await read(), first);
  assert.equal(big.status, 422);
  assert.match((await big.json()).error, /篇幅/);
  assert.equal(calls.length, 0);
});

test('gateway unavailability and uncertain responses do not dispatch twice or destroy a prior turn', async t => {
  const { env, calls, send, read } = fixture(t);
  env.APIS_ENABLED = 'false';
  const initial = await read();
  assert.equal((await send(initial, first)).status, 503);
  assert.deepEqual(await read(), initial);
  env.APIS_ENABLED = 'true';
  assert.equal((await send(initial, first)).status, 200);
  const one = await read();
  env.APIS.fetch = async req => { calls.push(await req.json()); return Response.json({}, { status: 504 }); };
  assert.equal((await send(one, follow)).status, 502);
  const pending = await read();
  assert.equal(pending.pending, true);
  assert.equal(pending.question, follow);
  assert.deepEqual(pending.turns, one.turns);
  assert.equal((await send(pending, follow)).status, 409);
  assert.equal(calls.length, 2);
});

test('the research view restores every question, answer and citation without a POST, separates drafts and clears on logout', async t => {
  const { runInNewContext } = await import('node:vm');
  const { request, calls } = fixture(t);
  const src = readFileSync(new URL('../site/app.js', import.meta.url), 'utf8');
  const client = src.slice(0, src.indexOf('function setupTurnstile(')) + '\nrenderAi(root);';
  let actor = 'A';
  const storage = new Map();
  const sessionStorage = {
    get length() { return storage.size; },
    key: i => [...storage.keys()][i],
    getItem: key => storage.get(key) ?? null,
    setItem: (key, value) => storage.set(key, value),
    removeItem: key => storage.delete(key),
  };
  async function mount() {
    const elements = {};
    const el = key => elements[key] ||= {
      value: '', innerHTML: '', listeners: {}, querySelector: el,
      addEventListener(type, fn) { this.listeners[type] = fn; },
      replaceChildren() { this.innerHTML = ''; },
    };
    const window = el('window');
    window.history = { replaceState() {} };
    const root = el('root');
    const fetch = async (path, options) => {
      if (path === '__CATALOG_URL__') return Response.json({ subjects: [{slug: 'chinese', name: '语文', api: ['语文']}] });
      return request(path, options?.body && JSON.parse(options.body), actor);
    };
    await runInNewContext(client, { root, window, document: el('document'), location: { href: 'https://curriculum.bdfz.net/ai' }, URL, sessionStorage, fetch });
    const query = el('#ai-query');
    const type = text => { query.value = text; query.listeners.input(); };
    const submit = async text => { type(text); await el('#ai-form').listeners.submit({ preventDefault() {} }); };
    const switchTo = async name => { el('#ai-subject').value = name; await el('#ai-subject').listeners.change(); };
    return { query, type, submit, switchTo, html: () => el('#ai-turns').innerHTML, window };
  }
  let view = await mount();
  await view.submit(first);
  await view.submit(follow);
  assert.equal(calls.length, 2);
  const before = view.html();
  assert.ok(before.includes(first) && before.includes(follow));
  assert.equal(before.match(/学习内容包含创意表达。\[P:12\]/g).length, 2);
  assert.equal(before.match(/href="\/document\/doc#p-12"/g).length, 2);
  view.type('未发送的草稿');
  view = await mount();
  assert.equal(view.html(), before);
  assert.equal(view.query.value, '未发送的草稿');
  await view.switchTo('chinese');
  assert.equal(view.query.value, '');
  assert.ok(!view.html().includes(first));
  view.type('另一个学科的草稿');
  await view.switchTo('');
  assert.equal(view.query.value, '未发送的草稿');
  actor = 'B';
  await view.window.listeners.pageshow({ persisted: true });
  assert.equal(view.html(), '');
  assert.equal(view.query.value, '');
  const other = await mount();
  assert.ok(!other.html().includes(first));
  assert.equal(other.query.value, '');
  actor = 'A';
  view = await mount();
  view.type('退出时清除');
  view.window.listeners['bdfz:session-invalidated']();
  assert.equal(view.query.value, '');
  assert.equal(view.html(), '');
  assert.equal(storage.size, 0);
  assert.equal((await mount()).html(), before);
  assert.equal(calls.length, 2);
});

test('competing identical submissions make one claim, preserving long Unicode and whitespace verbatim', async t => {
  const { send, read, calls } = fixture(t);
  const opening = await read();
  const question = '  ' + '補'.repeat(480) + '\n「文學閱讀與創意表達」課程標準如何表述？🌱  ';
  const results = await Promise.all([send(opening, question), send(opening, question)]);
  assert.deepEqual(results.map(r => r.status).sort(), [200, 409]);
  assert.equal(calls.length, 1);
  assert.ok(calls[0].contents[0].parts[0].text.includes(JSON.stringify(question)));
  const state = await read();
  assert.equal(state.turns[0].question, question);
  assert.equal((await send(state, follow)).status, 200);
  assert.equal(calls[1].contents[0].parts[0].text, question);
  assert.equal(calls[1].contents[1].parts[0].text, state.turns[0].answer);
});
