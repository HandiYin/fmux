import assert from 'node:assert/strict';
import test from 'node:test';
import { compactScreen, findDialog, keysFor, keysForMulti, looksWorking } from '../src/screen.mjs';

const PERMISSION = `
● I'll remove the folder.

────────────────────────────────────────────────────────────
 Bash command

   rm -rf build
   Remove the build folder

 Do you want to proceed?
 ❯ 1. Yes
   2. Yes, and don't ask again for rm commands in /home/ubuntu
   3. No, and tell Claude what to do differently (esc)
`;

const TRUST = `
 Accessing workspace:

 /tmp/project

 Security guide

 ❯ No, exit
   Yes, I trust this folder

 Enter to confirm · Esc to cancel
`;

const INPUT_BOX = `
● Done.

────────────────────────────────────────────────────────────
❯ first line of a long prompt
  second line of the prompt
────────────────────────────────────────────────────────────
  ⏵⏵ auto mode on · esc to interrupt
`;

test('numbered permission dialog', () => {
  const dialog = findDialog(PERMISSION);
  assert.equal(dialog.numbered, true);
  assert.deepEqual(dialog.options.map((o) => o.key), ['1', '2', '3']);
  assert.equal(dialog.options[0].selected, true);
  assert.match(dialog.question, /Do you want to proceed\?/);
  assert.deepEqual(keysFor(dialog, 2), ['3']);
});

test('numbered options with descriptions under them', () => {
  const dialog = findDialog(`
 Which library?
 ❯ 1. Day.js
      Small and fast
   2. Luxon
      Timezone aware
   3. Type something.
`);
  assert.equal(dialog.options.length, 3);
  assert.equal(dialog.options[1].label, 'Luxon');
});

test('cursor menu without numbers needs arrow keys', () => {
  const dialog = findDialog(TRUST);
  assert.equal(dialog.numbered, false);
  assert.deepEqual(dialog.options.map((o) => o.label), ['No, exit', 'Yes, I trust this folder']);
  assert.deepEqual(keysFor(dialog, 1), ['down', 'enter']);
  assert.deepEqual(keysFor(dialog, 0), ['enter']);
});

test('cursor menu with the cursor on a later option moves up', () => {
  const dialog = findDialog(TRUST.replace('❯ No, exit', '  No, exit').replace('  Yes, I trust', '❯ Yes, I trust'));
  assert.deepEqual(keysFor(dialog, 0), ['up', 'enter']);
});

test('an input box and a plain numbered list are not dialogs', () => {
  assert.equal(findDialog(INPUT_BOX), null);
  assert.equal(findDialog('Steps:\n 1. build\n 2. test\n 3. ship\n'), null);
});

test('Codex 0.179.0 Recap promo banner is not a blocking dialog', () => {
  const recap = `
  Your 2026 Codex Recap
  Based on sessions saved on this device.

  ❯ 1. Watch now
    2. Don’t ask again for 2026

  esc dismiss · type to continue
`;
  assert.equal(findDialog(recap), null);
  // A genuine permission dialog remains detectable even with the banner in scrollback.
  const real = findDialog(`${recap}\n${PERMISSION}`);
  assert.equal(real?.numbered, true);
  assert.deepEqual(real?.options.map((o) => o.key), ['1', '2', '3']);
});

test('working marker', () => {
  assert.equal(looksWorking(INPUT_BOX), true);
  assert.equal(looksWorking('$ ls\nfile.txt\n$ '), false);
  assert.equal(looksWorking(' Took 4.0s\n── ⠴ Working ────────\n/home/u\n↑3.1k ↓24 $0.016'), true);
  assert.equal(looksWorking('The agent said: Working... on it\n› Ask Codex to do anything'), false);
});

test('compactScreen keeps the tail, shortens rules and long lines', () => {
  const screen = ['a', '', '', '', '─'.repeat(80), 'x'.repeat(300), ...Array.from({ length: 50 }, (_, i) => `line ${i}`)].join('\n');
  const out = compactScreen(screen, 10, 40).split('\n');
  assert.equal(out.length, 10);
  assert.equal(out.at(-1), 'line 49');
  const head = compactScreen('─'.repeat(80) + '\n' + 'x'.repeat(300), 10, 40).split('\n');
  assert.equal(head[0], '────────');
  assert.equal(Array.from(head[1]).length, 41);
});

const AGY_ASK_SINGLE = `
? 确认一下“开始跑”要启动哪条任务？

Question
────────────────────────────────────────────────────────────────────

Question 1/1: 确认一下“开始跑”要启动哪条任务？

> 1. (Recommended) 先跑 RealGT-34-v1 首期零样本榜单
  2. 扩充 34 个物体剩余 ~156 条原始 take
  3. 两条一起跑
  4. Write-in...

  ↑/↓ Navigate · enter Select · esc Skip · ctrl+r Review
esc to cancel                                     Gemini 4 Neon · high
`;

const AGY_ASK_MULTI = `
Question 2/3: 选择需要启用的模块：

> 1. [x] Alpha module
  2. [ ] Beta module
  3. [ ] Gamma module

  ↑/↓ Navigate · space Toggle · enter Submit · esc Skip
`;

test('AGY ask_question single-select uses ASCII > cursor, arrow+enter navigation, and flags Recommended & Write-in', () => {
  const dialog = findDialog(AGY_ASK_SINGLE);
  assert.ok(dialog);
  assert.equal(dialog.numbered, true);
  assert.equal(dialog.navEnter, true);
  assert.equal(dialog.multiSelect, false);
  assert.equal(dialog.progress, 'Question 1/1');
  assert.equal(dialog.question, '确认一下“开始跑”要启动哪条任务？');
  assert.equal(dialog.options.length, 4);
  assert.equal(dialog.options[0].selected, true);
  assert.equal(dialog.options[0].recommended, true);
  assert.equal(dialog.options[3].writeIn, true);
  assert.deepEqual(keysFor(dialog, 0), ['enter']);
  assert.deepEqual(keysFor(dialog, 2), ['down', 'down', 'enter']);
  assert.deepEqual(keysFor(dialog, 3), ['down', 'down', 'down', 'enter']);
});

test('AGY ask_question multi-select parses checkboxes and computes space toggles + enter', () => {
  const dialog = findDialog(AGY_ASK_MULTI);
  assert.ok(dialog);
  assert.equal(dialog.multiSelect, true);
  assert.equal(dialog.progress, 'Question 2/3');
  assert.deepEqual(dialog.options.map((o) => [o.label, o.checked]), [
    ['Alpha module', true],
    ['Beta module', false],
    ['Gamma module', false],
  ]);
  // Uncheck option 0 (already checked) and check option 2 (currently unchecked)
  assert.deepEqual(keysForMulti(dialog, [2]), ['space', 'down', 'down', 'space', 'enter']);
});

test('AGY normal prompt line with > does not trigger false-positive dialog', () => {
  const normalAgy = `
  1. First item in reply
  2. Second item in reply
────────────────────────────────────────────
> 1. typing something
────────────────────────────────────────────
? for shortcuts          Gemini 4 Neon · high
`;
  assert.equal(findDialog(normalAgy), null);
});

test('AGY ask_question with column-0 hard-wrapped CJK options and multi-question preview parses cleanly', () => {
  const wrappedAsk = `
? 确认“下一步”的执行范围：
? 如果开训 v4-SeqTemporal，DINOv3 主干策略选哪个？（若不重训可忽略）

Question
────────────────────────────────────────────────────────────────────────────────

Question 1/2: 确认“下一步”的执行范围：

> 1. (Recommended) 全量推进 v4-SeqTemporal：先 2 分钟测完 v3 Step
3600，随后上共绩 5090 DDP 训 4帧截断 BPTT + 遮挡进出序列
+ 固定 256 序列验证集，最后盲测 5,935 帧并交付 KB4 曲线对比视频
  2. 只先跑本地 2 分钟 v3 Step 3600 盲测，对比 Step 2500 后再决定是否开 v4 训练
  3. 先不重训，直接拉起 GLS01009 眼镜实时看当前 v3-Temporal + KB4
曲线贴身线框效果
  4. Write-in...

  ↑/↓ Navigate · → Next · enter Select · esc Skip
esc to cancel                                              Gemini 4 Neon · xhigh
`;
  const dialog = findDialog(wrappedAsk);
  assert.ok(dialog, 'hard-wrapped AGY ask_question must be parsed as a dialog');
  assert.equal(dialog.progress, 'Question 1/2');
  assert.equal(dialog.question, '确认“下一步”的执行范围：');
  assert.equal(dialog.options.length, 4);
  assert.equal(dialog.options[0].selected, true);
  assert.equal(dialog.options[0].recommended, true);
  assert.match(dialog.options[0].label, /3600，随后上共绩.*KB4 曲线对比视频/);
  assert.match(dialog.options[2].label, /KB4 曲线贴身线框效果/);
  assert.equal(dialog.options[3].writeIn, true);
});

test('Plain arrow-prefixed numbered list without menu hint is not misclassified as a blocking dialog', () => {
  const prose = `
Here are the next steps:
→ 1. Run the training script
  2. Inspect the validation loss
`;
  assert.equal(findDialog(prose), null);
});
