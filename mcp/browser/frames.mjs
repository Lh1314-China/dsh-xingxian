// 星弦 · iframe / frame 树处理与 CDP frame 上下文辅助
// 从 Page.getFrameTree 提取扁平 frame 列表，按 URL/name/id 解析目标 frame；对缺失/跨进程 frame 给出可解释错误。

import { ERROR_CODES, XxError } from '../errors.mjs';

export function flattenFrameTree(tree, { maxFrames = 200, maxDepth = 12 } = {}) {
  const out = [];
  if (!tree || typeof tree !== 'object') return out;
  const stack = [{ node: tree, depth: 0, parentId: null }];
  while (stack.length && out.length < maxFrames) {
    const { node, depth, parentId } = stack.pop();
    if (!node || typeof node !== 'object' || depth > maxDepth) continue;
    const f = node.frame || node;
    const id = String(f.id ?? '');
    if (!id) continue;
    const url = String(f.url ?? '');
    const name = String(f.name ?? '');
    const parentFrameId = parentId ?? (f.parentId ? String(f.parentId) : null);
    out.push({
      id,
      parentId: parentFrameId,
      url,
      name,
      loaderId: f.loaderId ? String(f.loaderId) : undefined,
      depth,
      crossOriginIsolated: f.crossOriginIsolated === true,
      isMain: parentFrameId === null,
    });
    const children = Array.isArray(node.childFrames) ? node.childFrames : [];
    for (let i = children.length - 1; i >= 0; i--) stack.push({ node: children[i], depth: depth + 1, parentId: id });
  }
  return out.sort((a, b) => a.depth - b.depth);
}

export function findFrame(frames, selector = {}) {
  if (!Array.isArray(frames) || frames.length === 0) throw new XxError(ERROR_CODES.BROWSER_ERROR, 'no frames available');
  const { frameId, frameUrl, frameName, frameIndex } = selector;
  if (frameId) {
    const hit = frames.find((f) => f.id === String(frameId));
    if (!hit) throw new XxError(ERROR_CODES.BROWSER_ERROR, `frame not found by id: ${frameId}`);
    return hit;
  }
  if (frameUrl) {
    const needle = String(frameUrl).toLowerCase();
    const hit = frames.find((f) => f.url.toLowerCase().includes(needle));
    if (!hit) throw new XxError(ERROR_CODES.BROWSER_ERROR, `frame not found by url substring: ${frameUrl}`);
    return hit;
  }
  if (frameName) {
    const hit = frames.find((f) => f.name === String(frameName));
    if (!hit) throw new XxError(ERROR_CODES.BROWSER_ERROR, `frame not found by name: ${frameName}`);
    return hit;
  }
  if (frameIndex !== undefined && frameIndex !== null) {
    const i = Number(frameIndex);
    if (!Number.isInteger(i) || i < 0 || i >= frames.length) throw new XxError(ERROR_CODES.INVALID_ARGUMENTS, `frameIndex out of range: ${frameIndex}`);
    return frames[i];
  }
  const main = frames.find((f) => f.isMain);
  if (!main) throw new XxError(ERROR_CODES.BROWSER_ERROR, 'main frame missing');
  return main;
}

export function frameSummary(frames) {
  return frames.map((f) => ({ id: f.id, parentId: f.parentId, name: f.name, url: f.url.length > 160 ? `${f.url.slice(0, 157)}...` : f.url, depth: f.depth, isMain: f.isMain }));
}

export async function getFrameTreeViaCdp(send, { sessionId = undefined, timeoutMs = 8000 } = {}) {
  if (typeof send !== 'function') throw new XxError(ERROR_CODES.INTERNAL_ERROR, 'getFrameTreeViaCdp requires send function');
  const res = await send('Page.getFrameTree', {}, { sessionId, timeoutMs });
  return flattenFrameTree(res?.frameTree);
}

export async function evaluateInFrameViaCdp(send, { expression, frameSelector = {}, returnByValue = true, awaitPromise = true, timeoutMs = 8000, sessionId = undefined } = {}) {
  if (typeof send !== 'function') throw new XxError(ERROR_CODES.INTERNAL_ERROR, 'evaluateInFrameViaCdp requires send function');
  const frames = await getFrameTreeViaCdp(send, { sessionId, timeoutMs });
  const frame = findFrame(frames, frameSelector);
  const exec = await send('Page.createIsolatedWorld', { frameId: frame.id, worldName: 'xingxian' }, { sessionId, timeoutMs });
  const evalRes = await send('Runtime.evaluate', {
    expression: String(expression ?? ''),
    contextId: exec?.executionContextId,
    returnByValue,
    awaitPromise,
  }, { sessionId, timeoutMs });
  return {
    ok: !evalRes?.exceptionDetails,
    frame: { id: frame.id, url: frame.url, name: frame.name },
    value: evalRes?.result?.value ?? null,
    type: evalRes?.result?.type ?? null,
    exception: evalRes?.exceptionDetails ? String(evalRes.exceptionDetails.text ?? 'exception').slice(0, 300) : undefined,
  };
}