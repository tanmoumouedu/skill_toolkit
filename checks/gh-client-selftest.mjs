// gh-client.mjs 端点级测试：以注入的假 fetch 断言 Link 头全量分页累加、err.status===422/404/429 语义。
// 守 gh-client 自身（真实分页/status 面），不靠 bot-labeler harness 的 mock 注入。零依赖，仅 Node 内置。
import assert from 'node:assert/strict';
import { createGitHubClient } from '../.github/scripts/gh-client.mjs';

let failures = 0;
function check(name, fn) {
  return fn().then(
    () => { console.log(`OK   ${name}`); },
    (err) => { failures += 1; console.log(`FAIL ${name}: ${(err && (err.stack || err.message)) || String(err)}`); }
  );
}

// 脚本化假 fetch：按队列返回响应（fetch 语义：res.ok/res.status/res.headers.get/res.text）。
function makeFetch(script) {
  let i = 0;
  const state = { calls: 0, urls: [] };
  const fetchImpl = async (url, init) => {
    state.calls += 1;
    state.urls.push({ url, method: init?.method });
    const step = script[Math.min(i, script.length - 1)];
    i += 1;
    const headersStore = {};
    for (const [k, v] of Object.entries(step.headers || {})) headersStore[k.toLowerCase()] = v;
    const bodyText = typeof step.body === 'string' ? step.body : JSON.stringify(step.body ?? null);
    return {
      ok: step.status >= 200 && step.status < 300,
      status: step.status,
      headers: { get: (name) => headersStore[String(name).toLowerCase()] ?? null },
      text: async () => bodyText,
    };
  };
  return { fetchImpl, state };
}

// 1. 端点面：createGitHubClient 暴露 .rest.{issues,pulls,repos,checks,actions} 与 .paginate。
await check('gh-client-exposes-rest-namespaces-and-paginate', async () => {
  const { fetchImpl } = makeFetch([{ status: 200, ok: true, body: {} }]);
  const client = createGitHubClient({ token: 't', fetchImpl });
  assert.equal(typeof client.paginate, 'function');
  for (const [ns, methods] of [
    ['issues', ['listLabelsForRepo', 'createLabel', 'listLabelsOnIssue', 'addLabels', 'removeLabel', 'listComments', 'createComment', 'updateComment', 'get', 'listEventsForTimeline']],
    ['pulls', ['get', 'listReviews', 'listComments']],
    ['repos', ['get', 'listCommitStatusesForRef', 'listPullRequestsAssociatedWithCommit']],
    ['checks', ['listForRef']],
    ['actions', ['getWorkflowRun']],
  ]) {
    for (const m of methods) {
      assert.ok(client.rest?.[ns]?.[m] instanceof Function, `missing endpoint ${ns}.${m}`);
    }
  }
});

// 1b. 真实请求路径断言（路由表回归闸）：listPullRequestsAssociatedWithCommit 必须打到经典 REST
//   端点 /repos/{o}/{r}/commits/{sha}/pulls——/pull-requests 端点不存在（404 面）。既有仅断言
//   方法在场（用例 1）不检验实际请求 URL——路由模板改错时全部既有用例仍绿（空心绿），故补本例。
await check('gh-client-listPullRequestsAssociatedWithCommit-hits-commits-pulls-route', async () => {
  const { fetchImpl, state } = makeFetch([{ status: 200, ok: true, body: [] }]);
  const client = createGitHubClient({ token: 't', fetchImpl });
  await client.rest.repos.listPullRequestsAssociatedWithCommit({ owner: 'o', repo: 'r', commit_sha: 'SHA' });
  assert.equal(state.calls, 1);
  const url = state.urls[0].url;
  assert.ok(url.endsWith('/repos/o/r/commits/SHA/pulls'), 'request path must end with /repos/o/r/commits/SHA/pulls, got: ' + url);
  assert.ok(!url.includes('pull-requests'), 'the nonexistent /pull-requests endpoint must not appear in the request URL, got: ' + url);
});

// 2. err.status===422（供 labeler :237 容错）：createLabel 422 → 抛出且 err.status 在场。
await check('gh-client-surfaces-422-status', async () => {
  const { fetchImpl } = makeFetch([{ status: 422, ok: false, body: { message: 'Label already exists' } }]);
  const client = createGitHubClient({ token: 't', fetchImpl });
  let thrown = null;
  try { await client.rest.issues.createLabel({ owner: 'o', repo: 'r', name: 'x', color: 'fff', description: '' }); }
  catch (e) { thrown = e; }
  assert.ok(thrown instanceof Error, 'expected a thrown error');
  assert.equal(thrown.status, 422);
});

// 3. err.status===404（供 labeler :803/:1121 removeLabel 容错）：removeLabel 404 → 抛出且 err.status 在场。
await check('gh-client-surfaces-404-status', async () => {
  const { fetchImpl } = makeFetch([{ status: 404, ok: false, body: { message: 'Not Found' } }]);
  const client = createGitHubClient({ token: 't', fetchImpl });
  let thrown = null;
  try { await client.rest.issues.removeLabel({ owner: 'o', repo: 'r', issue_number: 8, name: 'risk:high' }); }
  catch (e) { thrown = e; }
  assert.ok(thrown instanceof Error, 'expected a thrown error');
  assert.equal(thrown.status, 404);
});

// 4. Link 头全量分页累加（复刻 github.paginate filter:'all'）：假响应按 URL 的 filter 参数
//   返回差异数据——filter=all 携旧失败证据并给 next Link，无 filter 只回新证据；客户端必须在
//   后续页保留 filter（params 透传语义），丢弃参数则累加结果缺旧失败证据、本用例判红。
await check('gh-client-paginate-follows-link-next-and-accumulates', async () => {
  const state = { calls: 0, urls: [] };
  const fetchImpl = async (url, init) => {
    state.calls += 1;
    state.urls.push({ url, method: init?.method });
    const hasFilterAll = /[?&]filter=all\b/.test(url);
    const pageNum = Number((/[?&]page=(\d+)/.exec(url) || [])[1] || 1);
    const headers = hasFilterAll && pageNum === 1
      ? { link: '<https://api.github.com/repos/o/r/commits/SHA/check-runs?per_page=100&filter=all&page=2>; rel="next"' }
      : {};
    const body = hasFilterAll && pageNum === 1
      ? { total: 3, check_runs: [{ id: 1, name: 'a' }, { id: 2, name: 'b' }] }
      : { total: 3, check_runs: [{ id: 3, name: 'c' }] };
    return {
      ok: true,
      status: 200,
      headers: { get: (name) => headers[String(name).toLowerCase()] ?? null },
      text: async () => JSON.stringify(body),
    };
  };
  const client = createGitHubClient({ token: 't', fetchImpl });
  const all = await client.paginate(client.rest.checks.listForRef, { owner: 'o', repo: 'r', ref: 'SHA', filter: 'all', per_page: 100 });
  assert.equal(Array.isArray(all), true);
  assert.deepEqual(all.map((x) => x.id), [1, 2, 3], '旧失败证据（filter=all 页）必须跨页累加');
  assert.equal(state.calls, 2, 'two pages fetched');
  assert.ok(/[?&]filter=all\b/.test(state.urls[0].url), 'first request carries filter=all');
  assert.ok(/[?&]filter=all\b/.test(state.urls[1].url), 'second request preserves filter=all');
  assert.ok(/page=2/.test(state.urls[1].url), 'second request carries page=2');
});

// 5. 429 退避不吞：首个 429（Retry-After 0）后自动退避重试成功；请求未被静默丢弃。
await check('gh-client-429-backs-off-and-retries-not-swallow', async () => {
  const { fetchImpl, state } = makeFetch([
    { status: 429, ok: false, headers: { 'retry-after': '0' }, body: { message: 'rate limited' } },
    { status: 200, ok: true, headers: {}, body: { stargazers_count: 10 } },
  ]);
  const client = createGitHubClient({ token: 't', fetchImpl });
  const res = await client.rest.repos.get({ owner: 'o', repo: 'r' });
  assert.equal(res.status, 200);
  assert.equal(res.data.stargazers_count, 10);
  assert.equal(state.calls, 2, 'retried after 429');
});

// 5b. 429 重试耗尽仍暴露状态（不吞成成功/不无限重试）。
await check('gh-client-429-exhausted-surfaces-status', async () => {
  const { fetchImpl } = makeFetch([
    { status: 429, ok: false, headers: { 'retry-after': '0' }, body: { message: 'rate limited' } },
  ]);
  const client = createGitHubClient({ token: 't', fetchImpl, maxRetries: 1 });
  let thrown = null;
  try { await client.rest.repos.get({ owner: 'o', repo: 'r' }); }
  catch (e) { thrown = e; }
  assert.ok(thrown instanceof Error, 'expected a thrown error');
  assert.equal(thrown.status, 429);
});

await check('gh-client-respects-retry-budget', async () => {
  for (const [status, header, budget, expected] of [
    [429, '0', 10, 0], [429, '1', 10, null], [429, '30', undefined, 30000],
    [429, '31', undefined, null], [403, '2', 1000, null], [403, null, 1000, null],
    [429, '1', 1000, 1000], [403, '0', 0, 0], [429, '1', 0, null], [403, 'invalid', 1000, null],
  ]) {
    const headers = header === null ? {} : { 'retry-after': header };
    const { fetchImpl, state } = makeFetch([{ status, headers }, { status: 200 }]);
    const waits = [];
    const client = createGitHubClient({ token: 't', fetchImpl, maxRetries: 1, maxBackoffMs: budget, sleepFn: async (ms) => waits.push(ms) });
    const request = client.rest.repos.get({ owner: 'o', repo: 'r' });
    if (expected === null) {
      await assert.rejects(request, (err) => err.status === status);
      assert.deepEqual(waits, []);
      assert.equal(state.calls, 1);
    } else {
      assert.equal((await request).status, 200);
      assert.deepEqual(waits, [expected]);
      assert.equal(state.calls, 2);
    }
  }
});

// 403＋Retry-After（次级限流形态）按服务端指示退避后成功；普通 403（无 Retry-After）仍立即抛错不重试。
await check('gh-client-403-with-retry-after-retries-then-succeeds', async () => {
  const { fetchImpl, state } = makeFetch([
    { status: 403, ok: false, headers: { 'Retry-After': '0' }, body: { message: 'secondary rate limit' } },
    { status: 200, ok: true, body: { ok: true } },
  ]);
  const waits = [];
  const client = createGitHubClient({ token: 't', fetchImpl, maxRetries: 2, sleepFn: async (ms) => { waits.push(ms); } });
  const res = await client.rest.repos.get({ owner: 'o', repo: 'r' });
  assert.equal(res.status, 200);
  assert.equal(state.calls, 2, '403 携 Retry-After 必须退避重试');
  assert.equal(waits.length, 1);
});
await check('gh-client-403-without-retry-after-throws-immediately', async () => {
  const { fetchImpl, state } = makeFetch([
    { status: 403, ok: false, body: { message: 'Resource not accessible by integration' } },
  ]);
  const client = createGitHubClient({ token: 't', fetchImpl });
  let thrown = null;
  try { await client.rest.repos.get({ owner: 'o', repo: 'r' }); } catch (e) { thrown = e; }
  assert.ok(thrown instanceof Error, 'expected a thrown error');
  assert.equal(thrown.status, 403);
  assert.equal(state.calls, 1, '普通 403 不得重试');
});

// 6. 已认证客户端拒绝非 HTTPS API base（防止凭证明文外泄）；HTTPS 企业 /api/v3 保留；
//    未携带 token 的客户端不因 http 被拒（仅凭证传输面设闸）。
await check('gh-client-rejects-non-https-base-when-authenticated', async () => {
  const { fetchImpl, state } = makeFetch([{ status: 200, ok: true, body: {} }]);
  assert.throws(
    () => createGitHubClient({ token: 't', baseUrl: 'http://api.github.com', fetchImpl }),
    /https/i,
    'authenticated client with non-https base must throw',
  );
  assert.equal(state.calls, 0, 'rejection must happen before any fetch');
});
await check('gh-client-accepts-enterprise-https-base-with-api-v3', async () => {
  const { fetchImpl, state } = makeFetch([{ status: 200, ok: true, body: { stargazers_count: 1 } }]);
  const client = createGitHubClient({ token: 't', baseUrl: 'https://ghe.example.com/api/v3', fetchImpl });
  await client.rest.repos.get({ owner: 'o', repo: 'r' });
  assert.equal(state.calls, 1);
  assert.ok(state.urls[0].url.startsWith('https://ghe.example.com/api/v3/repos/o/r'),
    'enterprise base path must be preserved, got: ' + state.urls[0].url);
});
await check('gh-client-allows-non-https-base-without-token', async () => {
  const { fetchImpl, state } = makeFetch([{ status: 200, ok: true, body: {} }]);
  const client = createGitHubClient({ token: '', baseUrl: 'http://localhost:8080', fetchImpl });
  await client.rest.repos.get({ owner: 'o', repo: 'r' });
  assert.equal(state.calls, 1, 'unauthenticated client may use plain http base');
});

console.log(failures === 0 ? 'GH-CLIENT-SELFTEST ALL OK' : 'GH-CLIENT-SELFTEST FAILURES=' + failures);
process.exit(failures === 0 ? 0 : 1);
