// 星弦 · OCR 后处理（词框解析、合并为行/段、去重、回读比对）
// 输入兼容 Windows.Media.Ocr 的扁平 word 列表（含 text/boundingRect/words）或已归一化结果。

export function normalizeRect(r, origin = { x: 0, y: 0 }) {
  if (!r || typeof r !== 'object') return null;
  const x = Number(r.x ?? r.left ?? r.rect?.x ?? r.boundingRect?.x);
  const y = Number(r.y ?? r.top ?? r.rect?.y ?? r.boundingRect?.y);
  const w = Number(r.w ?? r.width ?? r.rect?.width ?? r.boundingRect?.width);
  const h = Number(r.h ?? r.height ?? r.rect?.height ?? r.boundingRect?.height);
  if (![x, y, w, h].every(Number.isFinite) || w < 0 || h < 0) return null;
  return { x: Math.round(x - (origin.x || 0)), y: Math.round(y - (origin.y || 0)), w: Math.round(w), h: Math.round(h), cx: Math.round(x - (origin.x || 0) + w / 2), cy: Math.round(y - (origin.y || 0) + h / 2) };
}

export function normalizeWord(w, origin = { x: 0, y: 0 }) {
  if (!w || typeof w !== 'object') return null;
  const text = String(w.text ?? w.value ?? w.word ?? '').trim();
  if (!text) return null;
  const box = normalizeRect(w, origin);
  if (!box) return { text, box: null };
  return { text, box, confidence: Number.isFinite(Number(w.confidence)) ? Number(w.confidence) : null };
}

export function flattenOcrWords(result) {
  const out = [];
  const origin = result?.origin && typeof result.origin === 'object' ? result.origin : { x: 0, y: 0 };
  if (Array.isArray(result?.words)) {
    for (const w of result.words) {
      if (Array.isArray(w?.words)) {
        const lineBox = normalizeRect(w, origin);
        for (const ww of w.words) {
          const nw = normalizeWord(ww, origin);
          if (nw) { if (!nw.box && lineBox) nw.box = lineBox; out.push(nw); }
        }
      } else {
        const nw = normalizeWord(w, origin);
        if (nw) out.push(nw);
      }
    }
  } else if (Array.isArray(result?.lines)) {
    for (const line of result.lines) {
      const lineBox = normalizeRect(line, origin);
      const words = Array.isArray(line?.words) ? line.words : [];
      for (const w of words) {
        const nw = normalizeWord(w, origin);
        if (nw) { if (!nw.box && lineBox) nw.box = lineBox; out.push(nw); }
      }
    }
  }
  return out;
}

export function boxesOverlap(a, b, pad = 2) {
  if (!a || !b) return false;
  return !(a.x + a.w < b.x - pad || b.x + b.w < a.x - pad || a.y + a.h < b.y - pad || b.y + b.h < a.y - pad);
}

export function mergeOverlappingWords(words, { iouThreshold = 0.35 } = {}) {
  const out = [];
  const normalized = (Array.isArray(words) ? words : []).map((w) => (w && w.box ? w : { ...(w || {}), box: w ? normalizeRect(w) : null }));
  for (const w of normalized) {
    let merged = false;
    for (const existing of out) {
      if (!w.box || !existing.box) continue;
      if (existing.text === w.text && boxesOverlap(existing.box, w.box, 2)) {
        const areaA = existing.box.w * existing.box.h;
        const areaB = w.box.w * w.box.h;
        const ix = Math.max(0, Math.min(existing.box.x + existing.box.w, w.box.x + w.box.w) - Math.max(existing.box.x, w.box.x));
        const iy = Math.max(0, Math.min(existing.box.y + existing.box.h, w.box.y + w.box.h) - Math.max(existing.box.y, w.box.y));
        const iou = areaA + areaB > 0 ? (ix * iy) / (areaA + areaB - ix * iy) : 0;
        if (iou >= iouThreshold || iou > 0) {
          existing.box = {
            x: Math.min(existing.box.x, w.box.x),
            y: Math.min(existing.box.y, w.box.y),
            w: Math.max(existing.box.x + existing.box.w, w.box.x + w.box.w) - Math.min(existing.box.x, w.box.x),
            h: Math.max(existing.box.y + existing.box.h, w.box.y + w.box.h) - Math.min(existing.box.y, w.box.y),
          };
          existing.box.cx = Math.round(existing.box.x + existing.box.w / 2);
          existing.box.cy = Math.round(existing.box.y + existing.box.h / 2);
          existing.duplicates = (existing.duplicates || 1) + 1;
          merged = true;
          break;
        }
      }
    }
    if (!merged) out.push({ ...w, box: w.box ? { ...w.box } : null });
  }
  return out;
}

export function groupWordsIntoLines(words, { yToleranceRatio = 0.6, maxGapFactor = 2.2 } = {}) {
  const withBox = words.filter((w) => w.box && w.text);
  const noBox = words.filter((w) => !w.box && w.text);
  const sorted = [...withBox].sort((a, b) => a.box.y - b.box.y || a.box.x - b.box.x);
  const lines = [];
  for (const w of sorted) {
    let target = null;
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i];
      const tol = Math.max(4, Math.min(line.avgH, w.box.h) * yToleranceRatio);
      if (Math.abs(w.box.cy - line.cy) <= tol) {
        const gap = w.box.x - (line.maxX);
        const maxGap = Math.max(line.avgH, w.box.h) * maxGapFactor;
        if (gap <= maxGap) { target = line; break; }
      }
    }
    if (!target) {
      lines.push({ words: [w], minX: w.box.x, maxX: w.box.x + w.box.w, minY: w.box.y, maxY: w.box.y + w.box.h, cy: w.box.cy, avgH: w.box.h });
    } else {
      target.words.push(w);
      target.minX = Math.min(target.minX, w.box.x);
      target.maxX = Math.max(target.maxX, w.box.x + w.box.w);
      target.minY = Math.min(target.minY, w.box.y);
      target.maxY = Math.max(target.maxY, w.box.y + w.box.h);
      target.cy = Math.round((target.minY + target.maxY) / 2);
      target.avgH = (target.minY + target.maxY) / 2 - target.minY + (target.maxY - target.minY) / 2 || w.box.h;
    }
  }
  const result = lines.map((line, index) => {
    const ws = [...line.words].sort((a, b) => a.box.x - b.box.x);
    const text = ws.map((w) => w.text).join(' ').replace(/\s+/g, ' ').trim();
    const box = normalizeRect({ x: line.minX, y: line.minY, w: line.maxX - line.minX, h: line.maxY - line.minY });
    return { index, text, words: ws.map((w) => ({ text: w.text, box: w.box })), box, wordCount: ws.length };
  }).sort((a, b) => a.box.y - b.box.y || a.box.x - b.box.x);
  result.forEach((l, i) => { l.index = i; });
  if (noBox.length) result.push({ index: result.length, text: noBox.map((w) => w.text).join(' '), words: noBox, box: null, wordCount: noBox.length });
  return result;
}

export function mergeLinesIntoParagraphs(lines, { maxHeightGap = 1.8 } = {}) {
  const paragraphs = [];
  for (const line of lines) {
    if (!line.box) { paragraphs.push({ text: line.text, lines: [line], box: null }); continue; }
    const last = paragraphs[paragraphs.length - 1];
    if (last && last.box) {
      const gap = line.box.y - (last.box.y + last.box.h);
      if (gap >= -4 && gap <= Math.max(line.box.h, last.box.h) * maxHeightGap) {
        last.lines.push(line);
        last.text = `${last.text} ${line.text}`.replace(/\s+/g, ' ').trim();
        last.box = normalizeRect({ x: Math.min(last.box.x, line.box.x), y: Math.min(last.box.y, line.box.y), w: Math.max(last.box.x + last.box.w, line.box.x + line.box.w) - Math.min(last.box.x, line.box.x), h: Math.max(last.box.y + last.box.h, line.box.y + line.box.h) - Math.min(last.box.y, line.box.y) });
        continue;
      }
    }
    paragraphs.push({ text: line.text, lines: [line], box: { ...line.box } });
  }
  return paragraphs.map((p, i) => ({ index: i, text: p.text, lineCount: p.lines.length, box: p.box }));
}

export function postProcessOcr(result, options = {}) {
  if (!result || typeof result !== 'object') return result;
  const words = flattenOcrWords(result);
  if (words.length === 0) {
    const lines = Array.isArray(result.lines) ? result.lines.map((l, i) => ({ index: i, text: String(l.text ?? '').trim(), words: [], box: normalizeRect(l, result.origin || { x: 0, y: 0 }), wordCount: 0 })).filter((l) => l.text) : [];
    return { ...result, lines, words: [], paragraphs: mergeLinesIntoParagraphs(lines), wordCount: 0, mergedWords: 0 };
  }
  const mergedWords = mergeOverlappingWords(words, options);
  const lines = groupWordsIntoLines(mergedWords, options);
  const paragraphs = mergeLinesIntoParagraphs(lines, options);
  return {
    ...result,
    words: mergedWords,
    lines,
    paragraphs,
    wordCount: mergedWords.length,
    originalWordCount: words.length,
    duplicateWordsMerged: words.length - mergedWords.length,
  };
}

export function ocrReadback(result) {
  const lines = Array.isArray(result?.lines) ? result.lines : [];
  return {
    ok: true,
    lineCount: lines.length,
    wordCount: Number(result?.wordCount ?? 0),
    text: lines.map((l) => l.text).filter(Boolean).join('\n').slice(0, 4000),
    boxesPresent: lines.filter((l) => l.box).length,
  };
}

export function diffOcrReadback(expectedText, actualResult) {
  const norm = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
  const actual = norm(ocrReadback(actualResult).text);
  const expected = norm(expectedText);
  const tokensE = expected.split(' ').filter(Boolean);
  const tokensA = actual.split(' ').filter(Boolean);
  const setA = new Set(tokensA);
  const missing = tokensE.filter((t) => !setA.has(t));
  const extra = tokensA.filter((t) => !new Set(tokensE).has(t));
  return { ok: missing.length === 0, expectedTokens: tokensE.length, actualTokens: tokensA.length, missing: missing.slice(0, 20), extra: extra.slice(0, 20), exact: expected === actual };
}