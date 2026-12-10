// Shared by the page and the local parser tests; no clipboard permission needed.
function computeRealFenceLines(lines) {
  const fencePattern = /^\s*(?:`{3,}|~{3,})/;
  const fenceIndices = [];
  for (let i = 0; i < lines.length; i++) {
    if (fencePattern.test(lines[i])) fenceIndices.push(i);
  }
  const realFences = new Map();
  let start = 0;
  // If user dragged from inside a fenced positive block, the first bare fence is a stray closer.
  if (fenceIndices.length % 2 === 1) {
    const firstIdx = fenceIndices[0];
    const hasPrecedingContent = lines.slice(0, firstIdx).some(line => line.trim());
    const isBareFence = /^\s*(?:`{3,}|~{3,})\s*$/.test(lines[firstIdx]);
    if (hasPrecedingContent && isBareFence) {
      start = 1;
    }
  }
  for (let i = start; i + 1 < fenceIndices.length; i += 2) {
    realFences.set(fenceIndices[i], 'open');
    realFences.set(fenceIndices[i + 1], 'close');
  }
  return { fencePattern, realFences };
}

function parsePromptBundle(text) {
  if (typeof text !== 'string' || !text.trim()) return null;
  const source = text.replace(/\r\n?/g, '\n').trim();
  const unfenced = source.replace(/^(`{3,}|~{3,})[^\n]*\n([\s\S]*?)\n\1$/, '$2');
  if (unfenced.startsWith('{')) {
    try {
      const data = JSON.parse(unfenced);
      if (typeof data.prompt === 'string' && typeof data.negative_prompt === 'string') {
        return { prompt: data.prompt, negative_prompt: data.negative_prompt };
      }
    } catch { /* Labeled text below can still be a valid bundle. */ }
  }

  const positiveCore = '(?:(?:配套|默认|通用|主)?正[面向](?:提示词|画师串|词)?|画师串|画面(?:提示词|描述)|提示词|positive(?:[ _-]+(?:prompts?|tags?))?|prompts?)';
  const negativeCore = '(?:(?:配套|默认|通用|专属|配套专属|避坑)?(?:负[面向]|反向)(?:提示词|词)?|排除(?:提示)?词|不希望出现(?:的内容)?|negative(?:[ _-]+(?:prompts?|tags?))?|neg[ _-]+prompts?|undesired[ _-]+content|uc)';
  const parenNote = '(?:\\s*[（(][^）)\\n]{1,40}[）)])?';
  const heading = new RegExp(
    `^\\s*(?:#{1,6}\\s*|[-*+•]\\s+|\\d+[.)、]\\s+)?(?:\\*\\*|__|\`|【|\\[)?(${positiveCore}|${negativeCore})${parenNote}(?:(?:】|\\])\\s*[:：]?(?!:)\\s*(.*)|(?:\\*\\*|__|\`)?\\s*(?:——[^:：\\n]{0,40})?[:：](?!:)\\s*(?:\\*\\*|__|\`)?\\s*(.*)|(?:\\*\\*|__|\`)?\\s*)$`,
    'i',
  );
  const negativeHeading = new RegExp(`^${negativeCore}$`, 'i');
  const inlineNegative = new RegExp(
    `(?:^|[\\s|;；,，/])(?:\\*\\*|__|\`|【|\\[)?((?:(?:配套|默认|通用|专属|配套专属|避坑)?(?:负[面向]|反向)(?:提示词|词)?|排除(?:提示)?词|不希望出现(?:的内容)?)|\\b(?:negative(?:[ _-]+(?:prompts?|tags?))|neg[ _-]+prompts?|undesired[ _-]+content|uc))${parenNote}(?:\\*\\*|__|\`|】|\\])?\\s*[:：](?!:)\\s*(?:\\*\\*|__|\`)?\\s*(.*)$`,
    'i',
  );

  const lines = unfenced.split('\n');
  const { fencePattern, realFences } = computeRealFenceLines(lines);
  const sections = { prompt: [], negative_prompt: [] };
  const seen = new Set();
  const preamble = [];
  const trailingPositive = [];
  let current = null;
  let inFence = false;
  let stopped = false;
  let negativeReadyToSplit = false;
  let collectingTrailingPositive = false;

  const hasLeadingPositive = () => seen.has('prompt') || preamble.some(line => line.trim());
  const hasNegativeContent = () => sections.negative_prompt.some(line => line.trim());

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (fencePattern.test(line)) {
      const fenceRole = realFences.get(i);
      if (fenceRole === 'open') {
        inFence = true;
      } else if (fenceRole === 'close') {
        inFence = false;
        if (current === 'negative_prompt' && !hasLeadingPositive() && hasNegativeContent()) {
          negativeReadyToSplit = true;
        }
      }
      continue;
    }

    const match = !inFence && line.match(heading);
    if (match) {
      const nextSection = negativeHeading.test(match[1]) ? 'negative_prompt' : 'prompt';
      // Multiple bundles need a choice from the user; don't silently merge them.
      if (seen.has(nextSection)) return null;
      current = nextSection;
      seen.add(current);
      const rest = (match[2] ?? match[3] ?? '').trim();
      if (rest) sections[current].push(rest);
      stopped = false;
      negativeReadyToSplit = false;
      collectingTrailingPositive = false;
      continue;
    }

    // Inline negative marker (e.g. "1girl, solo 负面提示词：lowres, blurry").
    const inlineMatch = !inFence && line.match(inlineNegative);
    if (inlineMatch) {
      const beforeRaw = line.slice(0, inlineMatch.index).trim().replace(/[|;；/]+$/, '').trim();
      if (beforeRaw) {
        if (seen.has('negative_prompt')) return null;
        if (current === 'prompt') sections.prompt.push(beforeRaw);
        else preamble.push(beforeRaw);
        current = 'negative_prompt';
        seen.add('negative_prompt');
        const afterRaw = (inlineMatch[2] || '').trim();
        if (afterRaw) sections.negative_prompt.push(afterRaw);
        stopped = false;
        negativeReadyToSplit = false;
        collectingTrailingPositive = false;
        continue;
      }
    }

    // Common exported generation metadata and subsequent Markdown sections
    // aren't part of either prompt. Fenced prompt content is kept verbatim.
    if (!inFence) {
      const isMetadata = /^\s*(?:Steps|Sampler|Seed|CFG scale|Size)\s*:/i.test(line);
      const isMdHeading = /^\s*#{1,6}\s+/.test(line);
      const isRule = /^\s*(?:---+|\*\*\*+)\s*$/.test(line);
      if (isMetadata) {
        stopped = true;
        continue;
      }
      if (isRule) {
        if (current === 'negative_prompt' && !hasLeadingPositive() && hasNegativeContent()) {
          negativeReadyToSplit = true;
        } else if (current !== null) {
          stopped = true;
        }
        continue;
      }
      if (isMdHeading) {
        if (current !== null) stopped = true;
        continue;
      }
    }

    if (stopped) continue;

    if (!inFence && current === 'negative_prompt' && !hasLeadingPositive()) {
      if (!line.trim()) {
        if (hasNegativeContent()) {
          negativeReadyToSplit = true;
        }
        continue;
      }
      if (negativeReadyToSplit || collectingTrailingPositive) {
        collectingTrailingPositive = true;
        trailingPositive.push(line);
        continue;
      }
    } else if (collectingTrailingPositive) {
      trailingPositive.push(line);
      continue;
    }

    (current ? sections[current] : preamble).push(line);
  }

  if (!seen.has('negative_prompt')) return null;
  // Accept explicit positive heading, raw leading text before negative, or trailing text after negative.
  const promptSource = seen.has('prompt')
    ? sections.prompt
    : preamble.some(line => line.trim())
      ? preamble
      : trailingPositive;
  const prompt = promptSource.join('\n').trim();
  if (!prompt) return null;
  return { prompt, negative_prompt: sections.negative_prompt.join('\n').trim() };
}

function bindPromptBundlePaste({ root, positiveInput, negativeInput, isEnabled, onPaste }) {
  root.addEventListener('paste', event => {
    if (event.defaultPrevented || !isEnabled()) return;
    const target = event.target;
    if (target !== positiveInput && target !== negativeInput
      && target?.closest?.('input, textarea, select, [contenteditable], .modal-backdrop')) return;
    const bundle = parsePromptBundle(event.clipboardData?.getData('text/plain'));
    if (!bundle) return;
    event.preventDefault();
    positiveInput.value = bundle.prompt;
    negativeInput.value = bundle.negative_prompt;
    positiveInput.dispatchEvent(new Event('input', { bubbles: true }));
    negativeInput.dispatchEvent(new Event('input', { bubbles: true }));
    onPaste();
  });
}
