import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const context = vm.createContext({ Event });
vm.runInContext(fs.readFileSync(new URL('../studio/public/prompt-paste.js', import.meta.url), 'utf8'), context);
const parse = text => {
  const value = context.parsePromptBundle(text);
  return value && { ...value };
};

test('splits Chinese and English headings, either order and multiline prompts', () => {
  for (const [pos, neg] of [
    ['正面提示词', '负面提示词'], ['正向提示词', '反向提示词'],
    ['Positive prompt', 'Negative prompt'], ['prompt', 'negative_prompt'],
    ['正面', '负面'], ['提示词', 'UC'], ['Positive', 'Undesired Content'],
  ]) {
    assert.deepEqual(parse(`${pos}：1girl, blue eyes\nlong hair\n\n${neg}: lowres, bad hands`), {
      prompt: '1girl, blue eyes\nlong hair', negative_prompt: 'lowres, bad hands',
    });
    assert.deepEqual(parse(`${neg}: lowres\n${pos}: 1girl`), {
      prompt: '1girl', negative_prompt: 'lowres',
    });
  }
});

test('handles Markdown headings, emphasis, lists and CRLF', () => {
  for (const text of [
    '### 正面提示词\n1girl\n### 负面提示词\nlowres',
    '**正面提示词：**\r\n1girl\r\n**负面提示词：**\r\nlowres',
    '**Positive prompt**: 1girl\n**Negative prompt**: lowres',
    '- 正面提示词：1girl\n- 负面提示词：lowres',
    '__正向提示词__：1girl\n__负面提示词__：lowres',
  ]) assert.deepEqual(parse(text), { prompt: '1girl', negative_prompt: 'lowres' });
});

test('handles separately fenced prompts and a single fenced bundle', () => {
  for (const text of [
    '正面提示词：\n```text\n1.2::blue eyes::, {long hair}\n```\n负面提示词：\n```\nlowres\n```',
    '```text\n正面提示词：1.2::blue eyes::, {long hair}\n负面提示词：lowres\n```',
    '~~~\nPositive prompt: 1.2::blue eyes::, {long hair}\nNegative prompt: lowres\n~~~',
  ]) assert.deepEqual(parse(text), {
    prompt: '1.2::blue eyes::, {long hair}', negative_prompt: 'lowres',
  });
});

test('JSON preserves exact prompt strings and explicitly empty negatives', () => {
  for (const negative_prompt of ['lowres', '']) {
    const bundle = { prompt: '  1.2::blue eyes::\nlong hair  ', negative_prompt };
    const json = JSON.stringify({ ...bundle, seed: 123 });
    assert.deepEqual(parse(json), bundle);
    assert.deepEqual(parse('```json\n' + json + '\n```'), bundle);
  }
  assert.deepEqual(parse('正面提示词：1girl\n负面提示词：'), {
    prompt: '1girl', negative_prompt: '',
  });
});

test('accepts exported raw positives and excludes generation metadata', () => {
  assert.deepEqual(parse('1girl, long hair\nNegative prompt: lowres\nSteps: 28, Sampler: k_euler, Seed: 10'), {
    prompt: '1girl, long hair', negative_prompt: 'lowres',
  });
  assert.deepEqual(parse('以下是提示词：\n## 正面提示词\n1girl\n## 负面提示词\nlowres\n## 参数建议\n28 steps'), {
    prompt: '1girl', negative_prompt: 'lowres',
  });
});

test('splits without positive heading in either order, inline, with notes, dividers or stray fences', () => {
  assert.deepEqual(parse('1girl, solo, blue eyes\n\n负面提示词：\nlowres, blurry'), {
    prompt: '1girl, solo, blue eyes', negative_prompt: 'lowres, blurry',
  });
  assert.deepEqual(parse('1girl, solo\n---\n**配套专属负面词（negative_tags）**——压掉黑粗线：\n```text\nlowres, bad hands\n```'), {
    prompt: '1girl, solo', negative_prompt: 'lowres, bad hands',
  });
  assert.deepEqual(parse('1girl, solo\n```\n**负面提示词：**\n```text\nlowres, blurry\n```'), {
    prompt: '1girl, solo', negative_prompt: 'lowres, blurry',
  });
  assert.deepEqual(parse('1girl, solo, blue eyes 负面提示词：lowres, blurry'), {
    prompt: '1girl, solo, blue eyes', negative_prompt: 'lowres, blurry',
  });
  assert.deepEqual(parse('1girl, solo, blue eyes | Negative prompt: lowres, blurry'), {
    prompt: '1girl, solo, blue eyes', negative_prompt: 'lowres, blurry',
  });
  assert.deepEqual(parse('负面提示词：lowres, blurry\n\n1girl, solo, blue eyes\nlong hair'), {
    prompt: '1girl, solo, blue eyes\nlong hair', negative_prompt: 'lowres, blurry',
  });
  assert.deepEqual(parse('负面提示词：\n```\nlowres, blurry\n```\n1girl, solo, blue eyes'), {
    prompt: '1girl, solo, blue eyes', negative_prompt: 'lowres, blurry',
  });
  assert.deepEqual(parse('【负面词】lowres, blurry\n---\n1girl, solo'), {
    prompt: '1girl, solo', negative_prompt: 'lowres, blurry',
  });
  assert.deepEqual(parse('### 版本一\n1girl, solo\n反向词（可选）：lowres'), {
    prompt: '1girl, solo', negative_prompt: 'lowres',
  });
});

test('ordinary text, incomplete JSON and ambiguous multiple bundles use normal paste', () => {
  for (const text of [undefined, '', '1girl, long hair', '正面提示词：1girl',
    '负面提示词：lowres', '负面提示词：lowres\n\nSteps: 28, Sampler: k_euler',
    'a negative prompt in a sentence', '1.2::negative space::, 1girl',
    '{"prompt":"1girl"}', '{"prompt":"1girl","negative_prompt":null}',
    '正面提示词：1girl\n负面提示词：lowres\n正面提示词：1boy\n负面提示词：blurry',
  ]) assert.equal(parse(text), null, String(text));
});

function pasteFixture() {
  const inputs = () => ({
    value: 'old value', events: [],
    dispatchEvent(event) { this.events.push(event.type); },
  });
  const positiveInput = inputs();
  const negativeInput = inputs();
  const fixture = { positiveInput, negativeInput, enabled: true, notices: 0 };
  context.bindPromptBundlePaste({
    root: { addEventListener(type, handler) { assert.equal(type, 'paste'); fixture.handler = handler; } },
    positiveInput, negativeInput, isEnabled: () => fixture.enabled,
    onPaste: () => fixture.notices++,
  });
  fixture.paste = (target, text, defaultPrevented = false) => {
    const event = {
      target, defaultPrevented,
      clipboardData: { getData: () => text },
      preventDefault() { this.defaultPrevented = true; },
    };
    fixture.handler(event);
    return event;
  };
  return fixture;
}

test('paste into either prompt or workspace fills both fields and emits input events', () => {
  for (const targetName of ['positiveInput', 'negativeInput', 'workspace']) {
    const f = pasteFixture();
    const target = f[targetName] || { closest: () => null };
    assert.equal(f.paste(target, '正面提示词：1girl\n负面提示词：lowres').defaultPrevented, true);
    assert.equal(f.positiveInput.value, '1girl');
    assert.equal(f.negativeInput.value, 'lowres');
    assert.deepEqual(f.positiveInput.events, ['input']);
    assert.deepEqual(f.negativeInput.events, ['input']);
    assert.equal(f.notices, 1);
  }
});

test('normal text, other editors, video mode and handled events are left alone', () => {
  const f = pasteFixture();
  const bundle = '正面提示词：1girl\n负面提示词：lowres';
  assert.equal(f.paste(f.positiveInput, 'ordinary tags').defaultPrevented, false);
  assert.equal(f.paste({ closest: () => ({}) }, bundle).defaultPrevented, false);
  f.paste(f.positiveInput, bundle, true);
  f.enabled = false;
  assert.equal(f.paste(f.positiveInput, bundle).defaultPrevented, false);
  assert.equal(f.positiveInput.value, 'old value');
  assert.equal(f.negativeInput.value, 'old value');
  assert.equal(f.notices, 0);
});

test('parses prompt engine studio bundle with metadata header', () => {
  const text = [
    '推荐参数：model=nai-diffusion-5-full | artist=sample-artist | 尺寸=832x1216 | steps=28',
    '',
    'Positive prompt:',
    '1girl, solo, white knit sweater, cowboy shot',
    '',
    'Negative prompt:',
    'lowres, bad hands',
  ].join('\n');
  assert.deepEqual(parse(text), {
    prompt: '1girl, solo, white knit sweater, cowboy shot',
    negative_prompt: 'lowres, bad hands',
  });
});