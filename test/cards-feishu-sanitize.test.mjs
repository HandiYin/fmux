import assert from 'node:assert/strict';
import test from 'node:test';
import * as cards from '../src/cards.mjs';
import { harness, session } from './helpers.mjs';

const stop = (t, r) => t.after(() => { clearInterval(r.ticker); clearTimeout(r.nudgeTimer); });

function countRawMarkdownTables(text) {
  const lines = String(text || '').replace(/\r\n/g, '\n').split('\n');
  let fence = null;
  let tables = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (fence) {
      const close = line.match(/^\s*(`{3,}|~{3,})\s*$/);
      if (close && close[1][0] === fence.char && close[1].length >= fence.len) fence = null;
      continue;
    }
    const open = line.match(/^\s*(`{3,}|~{3,})/);
    if (open) {
      fence = { char: open[1][0], len: open[1].length };
      continue;
    }
    if (line.includes('|') && i + 1 < lines.length) {
      const sep = lines[i + 1].trim();
      if (sep.includes('|') && /-/.test(sep)) {
        const cells = sep.replace(/^\|/, '').replace(/\|$/, '').split('|');
        if (cells.length >= 1 && cells.every((c) => /^\s*:?-{1,}:?\s*$/.test(c))) {
          tables++;
          i += 2;
          while (i < lines.length && lines[i].trim() && lines[i].includes('|')) i++;
          i--;
        }
      }
    }
  }
  return tables;
}

function collectMarkdown(card) {
  const out = [];
  const walk = (el, inFold = false) => {
    if (!el || typeof el !== 'object') return;
    if (el.tag === 'markdown' && el.content) out.push({ content: el.content, inFold });
    const nextFold = inFold || el.tag === 'collapsible_panel';
    for (const child of [...(el.elements || []), ...(el.columns || [])]) walk(child, nextFold);
  };
  card.body.elements.forEach((el) => walk(el, false));
  return out;
}

const makeTable = (name) => [
  `| ${name} | Value |`,
  '| --- | --- |',
  `| r1 | ${name}_1 |`,
  `| r2 | ${name}_2 |`,
].join('\n');

test('sanitizeFeishuMarkdown keeps first table and converts tables 2-4 into code blocks', () => {
  const input = [
    'Overview:',
    makeTable('T1'),
    'Second:',
    makeTable('T2'),
    'Third:',
    makeTable('T3'),
    'Fourth:',
    makeTable('T4'),
  ].join('\n\n');

  const out = cards.sanitizeFeishuMarkdown(input, { maxTables: 1 });
  assert.equal(countRawMarkdownTables(out), 1);
  assert.match(out, /\| T1 \| Value \|/);
  assert.equal((out.match(/```text\n/g) || []).length, 3);
  assert.match(out, /```text\n\| T2 \| Value \|/);
  assert.match(out, /```text\n\| T3 \| Value \|/);
  assert.match(out, /```text\n\| T4 \| Value \|/);
});

test('sanitizeFeishuMarkdown with maxTables: 0 converts all tables to code blocks', () => {
  const input = [makeTable('A'), makeTable('B')].join('\n\n');
  const out = cards.sanitizeFeishuMarkdown(input, { maxTables: 0 });
  assert.equal(countRawMarkdownTables(out), 0);
  assert.equal((out.match(/```text\n/g) || []).length, 2);
});

test('sanitizeFeishuMarkdown rewrites non-img_key image links and keeps real Feishu image keys', () => {
  const input = [
    'local: ![shot](/home/ubuntu/a.png)',
    'file: ![f](file:///home/ubuntu/b.png)',
    'rel: ![r](./out/c.png)',
    'empty: ![](/home/ubuntu/d.png)',
    'titled: ![t](/home/ubuntu/e.png "caption")',
    'angle: ![g](<file:///home/ubuntu/f.png>)',
    'https: ![chart](https://example.com/chart.png)',
    'http: ![](http://example.com/raw.png)',
    'fake-prefix: ![bad](img_dir/not-a-key.png)',
    'real-v3: ![ok](img_v3_abc123-XYZ_9)',
    'real-v2: ![](img_v2_000111222)',
  ].join('\n');

  const out = cards.sanitizeFeishuMarkdown(input);
  assert.match(out, /local: shot: \/home\/ubuntu\/a\.png/);
  assert.match(out, /file: f: file:\/\/\/home\/ubuntu\/b\.png/);
  assert.match(out, /rel: r: \.\/out\/c\.png/);
  assert.match(out, /empty: 🖼️ \/home\/ubuntu\/d\.png/);
  assert.match(out, /titled: t: \/home\/ubuntu\/e\.png/);
  assert.match(out, /angle: g: file:\/\/\/home\/ubuntu\/f\.png/);
  assert.match(out, /https: \[chart\]\(https:\/\/example\.com\/chart\.png\)/);
  assert.match(out, /http: \[http:\/\/example\.com\/raw\.png\]\(http:\/\/example\.com\/raw\.png\)/);
  assert.match(out, /fake-prefix: bad: img_dir\/not-a-key\.png/);
  assert.match(out, /real-v3: !\[ok\]\(img_v3_abc123-XYZ_9\)/);
  assert.match(out, /real-v2: !\[\]\(img_v2_000111222\)/);
});

test('sanitizeFeishuMarkdown preserves tables and images inside fenced code blocks', () => {
  const input = [
    '```markdown',
    '![local](/home/ubuntu/inside.png)',
    makeTable('InsideFence'),
    '```',
    '',
    '~~~md',
    '![tilde](file:///tmp/inside.png)',
    makeTable('InsideTilde'),
    '~~~',
    '',
    makeTable('OutsideFirst'),
    '',
    makeTable('OutsideSecond'),
  ].join('\n');

  const out = cards.sanitizeFeishuMarkdown(input, { maxTables: 1 });
  assert.match(out, /!\[local\]\(\/home\/ubuntu\/inside\.png\)/);
  assert.match(out, /!\[tilde\]\(file:\/\/\/tmp\/inside\.png\)/);
  // Only OutsideFirst remains a raw markdown table outside code blocks.
  assert.equal(countRawMarkdownTables(out), 1);
  assert.match(out, /```text\n\| OutsideSecond \| Value \|/);
});

test('turnCard strips tables in collapsible fold and caps total card tables to 1', () => {
  const earlier = `step log\n\n${makeTable('FoldTable')}\n\n![f](/home/ubuntu/fold.png)`;
  const finalReply = `summary\n\n${makeTable('Body1')}\n\n${makeTable('Body2')}\n\n![real](img_v3_real) ![bad](/home/ubuntu/bad.png)`;
  const card = cards.turnCard({
    session: session(),
    state: 'done',
    texts: [earlier, finalReply],
    tools: 1,
    startedAt: 0,
    endedAt: 5000,
  });

  const mdNodes = collectMarkdown(card);
  const foldNodes = mdNodes.filter((n) => n.inFold);
  const bodyNodes = mdNodes.filter((n) => !n.inFold);
  assert.ok(foldNodes.length >= 1);
  for (const n of foldNodes) {
    assert.equal(countRawMarkdownTables(n.content), 0);
    assert.doesNotMatch(n.content, /!\[f\]\(/);
  }
  const totalTables = bodyNodes.reduce((sum, n) => sum + countRawMarkdownTables(n.content), 0);
  assert.equal(totalTables, 1);
  const bodyAll = bodyNodes.map((n) => n.content).join('\n');
  assert.match(bodyAll, /!\[real\]\(img_v3_real\)/);
  assert.doesNotMatch(bodyAll, /!\[bad\]\(/);
});

test('sessionCard, finishedCard, blockedCard, conciergeCard, infoCard, and stubCard sanitize markdown', () => {
  const messy = `${makeTable('M1')}\n\n${makeTable('M2')}\n\n![x](/home/ubuntu/x.png) ![y](https://example.com/y.png)`;
  const s = session({ lastText: messy });
  const turn = { texts: [messy], tools: 0, startedAt: 0, endedAt: 1000 };

  for (const card of [
    cards.sessionCard({ session: s }),
    cards.finishedCard({ session: s, turn }),
    cards.conciergeCard({ state: 'done', text: messy, tools: 0, startedAt: 0, endedAt: 1000 }),
    cards.infoCard({ title: 'info', text: messy }),
  ]) {
    const mdNodes = collectMarkdown(card);
    assert.equal(mdNodes.reduce((sum, n) => sum + countRawMarkdownTables(n.content), 0), 1);
    const joined = mdNodes.map((n) => n.content).join('\n');
    assert.doesNotMatch(joined, /!\[x\]\(/);
    assert.match(joined, /\[y\]\(https:\/\/example\.com\/y\.png\)/);
  }

  const blocked = cards.blockedCard({ session: s, dialog: null, screen: 'ok', hint: messy });
  const blockedTables = collectMarkdown(blocked).reduce((sum, n) => sum + countRawMarkdownTables(n.content), 0);
  assert.equal(blockedTables, 0);

  const stub = cards.stubCard(messy);
  const stubTables = collectMarkdown(stub).reduce((sum, n) => sum + countRawMarkdownTables(n.content), 0);
  assert.equal(stubTables, 0);
});

test('router downgrades HTTP 400 (11310 / 200570) completion card to safe plain-text card and clears pending', async (t) => {
  const s = session();
  const h = harness({ sessions: [s] });
  stop(t, h.router);
  await h.router.attach(s, { announce: false });
  const msgId = 'om_400_test';
  const originalCard = cards.turnCard({
    session: s,
    state: 'done',
    texts: ['hello ![bad](/home/ubuntu/a.png)\n\n' + makeTable('T1')],
    tools: 0,
    startedAt: 0,
    endedAt: 1000,
  });

  const seenCards = [];
  h.feishu.updater.update = async (_id, card) => {
    seenCards.push(card);
    if (seenCards.length === 1) {
      const err = new Error('Card update failed (200570): card contains invalid image keys');
      err.status = 400;
      err.code = 200570;
      throw err;
    }
  };

  await h.router.completeCard(s, msgId, originalCard);
  assert.equal(seenCards.length, 2);
  assert.equal(h.router.pendingCompletions.has(msgId), false);
  assert.deepEqual(h.store.get('pendingCompletions'), {});
  const fallbackJson = JSON.stringify(seenCards[1]);
  assert.match(fallbackJson, /降级为纯文本显示/);
  assert.match(fallbackJson, /```text/);
  assert.equal(
    collectMarkdown(seenCards[1]).reduce((sum, n) => sum + countRawMarkdownTables(n.content), 0),
    0,
  );
});

test('router drops pending completion when downgraded card still fails with 400 (11310)', async (t) => {
  const s = session();
  const h = harness({ sessions: [s] });
  stop(t, h.router);
  const msgId = 'om_11310_loop';
  let calls = 0;
  h.feishu.updater.update = async () => {
    calls++;
    const err = new Error('Card update failed (11310): card table number over limit');
    err.status = 400;
    err.code = 11310;
    throw err;
  };

  await h.router.completeCard(s, msgId, cards.infoCard({ title: 't', text: 'body' }));
  assert.equal(calls, 2);
  assert.equal(h.router.pendingCompletions.has(msgId), false);
  assert.deepEqual(h.store.get('pendingCompletions'), {});

  // Subsequent ticks must not retry it again.
  await h.router.tick();
  assert.equal(calls, 2);
});

test('router caps transient pendingCompletions retries at 5 and clears the queue', async (t) => {
  const s = session();
  const h = harness({ sessions: [s] });
  stop(t, h.router);
  const msgId = 'om_transient_cap';
  let calls = 0;
  h.feishu.updater.update = async () => {
    calls++;
    throw new Error('temporary network outage');
  };

  await assert.rejects(() => h.router.completeCard(s, msgId, cards.infoCard({ title: 't', text: 'body' })), /temporary network outage/);
  assert.equal(calls, 1);
  assert.equal(h.router.pendingCompletions.get(msgId)?.attempts, 1);

  for (let i = 0; i < 6; i++) {
    const p = h.router.pendingCompletions.get(msgId);
    if (p) p.retryAt = 0;
    await h.router.tick();
  }

  assert.equal(calls, 5);
  assert.equal(h.router.pendingCompletions.has(msgId), false);
  assert.deepEqual(h.store.get('pendingCompletions'), {});
});

test('sanitizeFeishuMarkdown handles angle-bracketed image paths containing spaces', () => {
  const input = [
    'spaced-local: ![shot](</home/ubuntu/my shot.png>)',
    'spaced-titled: ![cap](<file:///tmp/my file.png> "my title")',
    'spaced-https: ![chart](<https://example.com/my chart.png>)',
  ].join('\n');

  const out = cards.sanitizeFeishuMarkdown(input);
  assert.match(out, /spaced-local: shot: \/home\/ubuntu\/my shot\.png/);
  assert.match(out, /spaced-titled: cap: file:\/\/\/tmp\/my file\.png/);
  assert.match(out, /spaced-https: \[chart\]\(https:\/\/example\.com\/my chart\.png\)/);
  assert.doesNotMatch(out, /!\[/);
});

test('router downgrades on replacement 400 and falls back to replacement if downgraded flush finds message deleted', async (t) => {
  // Case A: flush -> not found -> replacement throws 400 -> downgrade -> replacement succeeds
  {
    const s = session();
    const h = harness({ sessions: [s] });
    stop(t, h.router);
    const msgId = 'om_replace_400';
    h.feishu.updater.update = async () => { throw new Error('message not found'); };
    const replacedCards = [];
    const origSendCard = h.feishu.sendCard.bind(h.feishu);
    h.feishu.sendCard = async (chatId, card, opts) => {
      if (opts?.replyInThread) {
        replacedCards.push(card);
        if (replacedCards.length === 1) {
          const err = new Error('Card send failed (200570): card contains invalid image keys');
          err.status = 400;
          err.code = 200570;
          throw err;
        }
      }
      return origSendCard(chatId, card, opts);
    };

    await h.router.completeCard(s, msgId, cards.infoCard({ title: 't', text: makeTable('R1') }));
    assert.equal(replacedCards.length, 2);
    assert.match(JSON.stringify(replacedCards[1]), /降级为纯文本显示/);
    assert.equal(h.router.pendingCompletions.has(msgId), false);
    assert.deepEqual(h.store.get('pendingCompletions'), {});
  }

  // Case B: flush throws 400 -> downgrade -> downgraded flush throws deleted -> replacement sends downgraded card
  {
    const s = session();
    const h = harness({ sessions: [s] });
    stop(t, h.router);
    const msgId = 'om_downgrade_then_deleted';
    let flushCalls = 0;
    h.feishu.updater.update = async () => {
      flushCalls++;
      if (flushCalls === 1) {
        const err = new Error('Card update failed (11310): card table number over limit');
        err.status = 400;
        err.code = 11310;
        throw err;
      }
      throw new Error('message deleted');
    };
    const replacedCards = [];
    const origSendCard = h.feishu.sendCard.bind(h.feishu);
    h.feishu.sendCard = async (chatId, card, opts) => {
      if (opts?.replyInThread) replacedCards.push(card);
      return origSendCard(chatId, card, opts);
    };

    await h.router.completeCard(s, msgId, cards.infoCard({ title: 't', text: makeTable('R2') }));
    assert.equal(flushCalls, 2);
    assert.equal(replacedCards.length, 1);
    assert.match(JSON.stringify(replacedCards[0]), /降级为纯文本显示/);
    assert.equal(h.router.pendingCompletions.has(msgId), false);
    assert.deepEqual(h.store.get('pendingCompletions'), {});
  }
});

test('T-154 P1-2: error classification prioritizes auth/transient > card schema > missing message', async (t) => {
  // 1) 200570 image key not found -> downgrade original message only (0 replacements)
  {
    const s = session();
    const h = harness({ sessions: [s] });
    stop(t, h.router);
    const msgId = 'om_200570_img_not_found';
    const seen = [];
    let replacements = 0;
    h.feishu.updater.update = async (_id, card) => {
      seen.push(card);
      if (seen.length === 1) {
        const err = new Error('200570 image key not found');
        err.code = 200570;
        throw err;
      }
    };
    const origSendCard = h.feishu.sendCard.bind(h.feishu);
    h.feishu.sendCard = async (chatId, card, opts) => {
      if (opts?.replyInThread) replacements++;
      return origSendCard(chatId, card, opts);
    };

    await h.router.completeCard(s, msgId, cards.infoCard({ title: 't', text: makeTable('IMG') }));
    assert.equal(seen.length, 2);
    assert.equal(replacements, 0);
    assert.match(JSON.stringify(seen[1]), /降级为纯文本显示/);
    assert.equal(h.router.pendingCompletions.has(msgId), false);
  }

  // 2a) HTTP 400 token expired -> keep original card and retry; succeeds on recovery
  {
    const s = session();
    const h = harness({ sessions: [s] });
    stop(t, h.router);
    const msgId = 'om_400_token_recover';
    const originalCard = cards.infoCard({ title: 'orig', text: 'keep-me' });
    const seen = [];
    h.feishu.updater.update = async (_id, card) => {
      seen.push(card);
      if (seen.length === 1) {
        const err = new Error('HTTP 400 token expired');
        err.status = 400;
        throw err;
      }
    };

    await assert.rejects(() => h.router.completeCard(s, msgId, originalCard), /token expired/i);
    assert.equal(seen.length, 1);
    const p = h.router.pendingCompletions.get(msgId);
    assert.ok(p);
    assert.equal(Boolean(p.downgraded), false);
    assert.equal(p.attempts, 1);
    assert.equal(p.card, originalCard);

    p.retryAt = 0;
    await h.router.tick();
    assert.equal(seen.length, 2);
    assert.equal(seen[1], originalCard);
    assert.equal(h.router.pendingCompletions.has(msgId), false);
  }

  // 2b) HTTP 400 token expired persistent -> never downgrades, stops at MAX_COMPLETION_RETRIES (5)
  {
    const s = session();
    const h = harness({ sessions: [s] });
    stop(t, h.router);
    const msgId = 'om_400_token_cap';
    let calls = 0;
    h.feishu.updater.update = async () => {
      calls++;
      const err = new Error('HTTP 400 token expired');
      err.status = 400;
      throw err;
    };

    await assert.rejects(() => h.router.completeCard(s, msgId, cards.infoCard({ title: 't', text: 'body' })), /token expired/i);
    for (let i = 0; i < 6; i++) {
      const p = h.router.pendingCompletions.get(msgId);
      if (p) {
        assert.equal(Boolean(p.downgraded), false);
        p.retryAt = 0;
      }
      await h.router.tick();
    }
    assert.equal(calls, 5);
    assert.equal(h.router.pendingCompletions.has(msgId), false);
  }

  // 3) Real missing message -> replacement still runs
  for (const errMsg of ['message has been deleted', 'message does not exist']) {
    const s = session();
    const h = harness({ sessions: [s] });
    stop(t, h.router);
    const msgId = `om_missing_${errMsg.replace(/\s+/g, '_')}`;
    let replacements = 0;
    h.feishu.updater.update = async () => {
      throw new Error(errMsg);
    };
    const origSendCard = h.feishu.sendCard.bind(h.feishu);
    h.feishu.sendCard = async (chatId, card, opts) => {
      if (opts?.replyInThread) replacements++;
      return origSendCard(chatId, card, opts);
    };

    await h.router.completeCard(s, msgId, cards.infoCard({ title: 't', text: 'hi' }));
    assert.equal(replacements, 1, `expected replacement for: ${errMsg}`);
    assert.equal(h.router.pendingCompletions.has(msgId), false);
  }
});

test('T-154 P1-3: stale in-flight deliverCompletion does not act after replacement or removal', async (t) => {
  const flushDeferred = () => {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
    return { promise, resolve, reject };
  };

  // Scenario A: replaced by new card while old flush is pending; old flush fails with 400 or deleted
  for (const failMode of ['400', 'deleted']) {
    const s = session();
    const h = harness({ sessions: [s] });
    stop(t, h.router);
    const msgId = `om_race_replace_${failMode}`;
    const oldCard = cards.infoCard({ title: 'old', text: 'old-body' });
    const newCard = cards.infoCard({ title: 'new', text: 'new-body' });

    const first = flushDeferred();
    const sentUpdates = [];
    let replacements = 0;
    h.feishu.updater.update = async (_id, card) => {
      sentUpdates.push(card);
      if (sentUpdates.length === 1) return first.promise;
    };
    const origSendCard = h.feishu.sendCard.bind(h.feishu);
    h.feishu.sendCard = async (chatId, card, opts) => {
      if (opts?.replyInThread) replacements++;
      return origSendCard(chatId, card, opts);
    };

    const pOld = h.router.completeCard(s, msgId, oldCard);
    // While old flush is in flight, replace with new card on the same messageId
    await h.router.completeCard(s, msgId, newCard);
    assert.equal(sentUpdates.length, 1, 'new card waits while old completion is in flight');
    assert.equal(h.router.pendingCompletions.get(msgId)?.card, newCard);

    if (failMode === '400') {
      const err = new Error('Card update failed (11310): card table number over limit');
      err.status = 400;
      err.code = 11310;
      first.reject(err);
    } else {
      first.reject(new Error('message has been deleted'));
    }

    await pOld;
    // Wait a tick for the follow-up deliverCompletion triggered in finally
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));

    assert.equal(replacements, 0, `stale ${failMode} must not trigger replacement`);
    assert.equal(sentUpdates.length, 2, `new card should be delivered exactly once after stale ${failMode}`);
    assert.equal(sentUpdates[1], newCard);
    assert.equal(h.router.pendingCompletions.has(msgId), false);
    assert.deepEqual(h.store.get('pendingCompletions'), {});
  }

  // Scenario B: removed while old flush is pending; old flush fails with 400 or deleted
  for (const failMode of ['400', 'deleted']) {
    const s = session();
    const h = harness({ sessions: [s] });
    stop(t, h.router);
    const msgId = `om_race_remove_${failMode}`;
    const oldCard = cards.infoCard({ title: 'old', text: 'old-body' });

    const first = flushDeferred();
    let updateCalls = 0;
    let replacements = 0;
    h.feishu.updater.update = async () => {
      updateCalls++;
      return first.promise;
    };
    const origSendCard = h.feishu.sendCard.bind(h.feishu);
    h.feishu.sendCard = async (chatId, card, opts) => {
      if (opts?.replyInThread) replacements++;
      return origSendCard(chatId, card, opts);
    };

    const pOld = h.router.completeCard(s, msgId, oldCard);
    h.router.pendingCompletions.delete(msgId);
    h.router.persistCompletions();

    if (failMode === '400') {
      const err = new Error('Card update failed (200570): invalid image key');
      err.status = 400;
      err.code = 200570;
      first.reject(err);
    } else {
      first.reject(new Error('message has been deleted'));
    }

    await pOld;
    await new Promise((r) => setImmediate(r));

    assert.equal(updateCalls, 1, `removed pending (${failMode}) must not retry or downgrade`);
    assert.equal(replacements, 0, `removed pending (${failMode}) must not send replacement`);
    assert.equal(h.router.pendingCompletions.size, 0);
    assert.deepEqual(h.store.get('pendingCompletions'), {});
  }
});

test('T-155: Axios ERR_BAD_REQUEST extracts inner response.data.code for auth, missing, and schema errors', async (t) => {
  const makeAxiosErr = (bizCode, bizMsg = '') => {
    const err = new Error('Request failed with status code 400');
    err.code = 'ERR_BAD_REQUEST';
    err.response = { status: 400, data: { code: bizCode, ...(bizMsg ? { msg: bizMsg } : {}) } };
    return err;
  };

  // 1a) response.data.code = 99991661 -> no downgrade, keeps original card, succeeds on recovery
  {
    const s = session();
    const h = harness({ sessions: [s] });
    stop(t, h.router);
    const msgId = 'om_axios_99991661_recover';
    const originalCard = cards.infoCard({ title: 'orig', text: 'axios-auth' });
    const seen = [];
    let replacements = 0;
    h.feishu.updater.update = async (_id, card) => {
      seen.push(card);
      if (seen.length === 1) throw makeAxiosErr(99991661, 'token expired');
    };
    const origSendCard = h.feishu.sendCard.bind(h.feishu);
    h.feishu.sendCard = async (chatId, card, opts) => {
      if (opts?.replyInThread) replacements++;
      return origSendCard(chatId, card, opts);
    };

    await assert.rejects(() => h.router.completeCard(s, msgId, originalCard), /status code 400/i);
    const p = h.router.pendingCompletions.get(msgId);
    assert.ok(p);
    assert.equal(Boolean(p.downgraded), false);
    assert.equal(p.attempts, 1);
    assert.equal(p.card, originalCard);
    assert.equal(replacements, 0);

    p.retryAt = 0;
    await h.router.tick();
    assert.equal(seen.length, 2);
    assert.equal(seen[1], originalCard);
    assert.equal(h.router.pendingCompletions.has(msgId), false);
  }

  // 1b) response.data.code = 99991661 persistent -> bounded retries, never downgrades, clears at cap
  {
    const s = session();
    const h = harness({ sessions: [s] });
    stop(t, h.router);
    const msgId = 'om_axios_99991661_cap';
    let calls = 0;
    h.feishu.updater.update = async () => {
      calls++;
      throw makeAxiosErr(99991661);
    };

    await assert.rejects(() => h.router.completeCard(s, msgId, cards.infoCard({ title: 't', text: 'body' })), /status code 400/i);
    for (let i = 0; i < 6; i++) {
      const p = h.router.pendingCompletions.get(msgId);
      if (p) {
        assert.equal(Boolean(p.downgraded), false);
        p.retryAt = 0;
      }
      await h.router.tick();
    }
    assert.equal(calls, 5);
    assert.equal(h.router.pendingCompletions.has(msgId), false);
  }

  // 2) response.data.code = 230011 -> no downgrade, calls postCompletionReplacement once
  {
    const s = session();
    const h = harness({ sessions: [s] });
    stop(t, h.router);
    const msgId = 'om_axios_230011';
    const originalCard = cards.infoCard({ title: 'orig', text: makeTable('AX230011') });
    let updateCalls = 0;
    const replacedCards = [];
    h.feishu.updater.update = async () => {
      updateCalls++;
      throw makeAxiosErr(230011);
    };
    const origSendCard = h.feishu.sendCard.bind(h.feishu);
    h.feishu.sendCard = async (chatId, card, opts) => {
      if (opts?.replyInThread) replacedCards.push(card);
      return origSendCard(chatId, card, opts);
    };

    await h.router.completeCard(s, msgId, originalCard);
    assert.equal(updateCalls, 1);
    assert.equal(replacedCards.length, 1);
    assert.equal(replacedCards[0], originalCard);
    assert.equal(h.router.pendingCompletions.has(msgId), false);
  }

  // 3) response.data.code = 200570 -> downgrades and updates original message only (0 replacements)
  {
    const s = session();
    const h = harness({ sessions: [s] });
    stop(t, h.router);
    const msgId = 'om_axios_200570';
    const seen = [];
    let replacements = 0;
    h.feishu.updater.update = async (_id, card) => {
      seen.push(card);
      if (seen.length === 1) throw makeAxiosErr(200570);
    };
    const origSendCard = h.feishu.sendCard.bind(h.feishu);
    h.feishu.sendCard = async (chatId, card, opts) => {
      if (opts?.replyInThread) replacements++;
      return origSendCard(chatId, card, opts);
    };

    await h.router.completeCard(s, msgId, cards.infoCard({ title: 't', text: makeTable('AX200570') }));
    assert.equal(seen.length, 2);
    assert.equal(replacements, 0);
    assert.match(JSON.stringify(seen[1]), /降级为纯文本显示/);
    assert.equal(h.router.pendingCompletions.has(msgId), false);
  }
});
