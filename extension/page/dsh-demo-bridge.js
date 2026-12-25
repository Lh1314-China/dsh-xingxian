// 星弦浏览器扩展 · 页面临时桥（ISOLATED world）
// 只做一件事：把 MAIN world 静态辅助脚本通过 window.postMessage 上报的演示录制事件，
// 以固定 kind=xx:demo 转发给 service worker。不执行任何来自页面的脚本或任意代码。
(function () {
  'use strict';
  if (window.__xingxianDemoBridgeInstalled) return;
  window.__xingxianDemoBridgeInstalled = true;

  window.addEventListener('message', function (ev) {
    if (ev.source !== window) return;
    var data = ev.data;
    if (!data || typeof data !== 'object' || data.source !== 'xingxian-dsh-demo') return;
    var kind = String(data.kind || '');
    if (kind !== 'record-start' && kind !== 'record-stop' && kind !== 'event') return;
    var text = String(data.payload || '{}');
    if (text.length > 65536) return;
    var payload;
    try { payload = JSON.parse(text); } catch (e) { return; }
    try {
      chrome.runtime.sendMessage({ kind: 'xx:demo', demoKind: kind, payload: payload }, function () { void chrome.runtime.lastError; });
    } catch (e) { /* extension context may be invalidated on reload; ignore */ }
  });
})();