// 星弦 · 测试：单一策略引擎（evaluatePolicy / grant / ledger / PolicyEngine）
import assert from 'node:assert/strict';
import { createSuite, runSuiteMain, throwsRegex } from './helpers.mjs';
import {
  GRANT_FIELD, GRANT_TTL_MS, METADATA_HOSTS, CRITICAL_PROCESS_NAMES, SYSTEM_PATH_PREFIXES,
  parseHostEnv, isUncPath, isCloudMetadataHost, urlHost,
  evaluatePolicy, argsDigest, mintGrant, verifyGrant, LocalGrantLedger, PolicyEngine, policySummary,
} from '../mcp/policy.mjs';
import { stableStringify } from '../mcp/protocol.mjs';

const suite = createSuite('policy');
const settingsOn = { computerUseEnabled: true, desktopEnabled: true, browserEnabled: true, browserAttachUser: false, browserWhitelist: [] };
const hostCtx = { pids: [1111, 2222], ports: ['5173', '8080'], exe: 'C:\\Apps\\DSH\\dsh.exe', selfPid: 9999, dataRoot: 'C:\\data' };

function evalWith(tool, args, context = {}) {
  return evaluatePolicy(tool, args, { settings: settingsOn, host: hostCtx, mode: 'safe', ...context });
}

suite.test('parseHostEnv 解析 pids/ports/exe', () => {
  const parsed = parseHostEnv({ XX_HOST_PIDS: '10, 20;30', XX_HOST_PID: '40', XX_HOST_PORTS: '5173|8080,9090', XX_HOST_EXE: 'x.exe', XX_DATA_DIR: 'D:\\d' });
  assert.deepEqual(parsed.pids, [10, 20, 30, 40]);
  assert.deepEqual(parsed.ports, [5173, 8080, 9090]);
  assert.equal(parsed.exe, 'x.exe');
  assert.equal(parsed.dataRoot, 'D:\\d');
  const empty = parseHostEnv({});
  assert.deepEqual(empty.pids, []);
  assert.deepEqual(empty.ports, []);
});

suite.test('isUncPath 识别 UNC 与正斜杠网络路径', () => {
  assert.equal(isUncPath('\\\\server\\share\\file'), true);
  assert.equal(isUncPath('//server/share'), true);
  assert.equal(isUncPath('\\\\?\\C:\\x'), true);
  assert.equal(isUncPath('C:\\normal\\path'), false);
  assert.equal(isUncPath('relative\\path'), false);
  assert.equal(isUncPath(''), false);
});

suite.test('isCloudMetadataHost 与 urlHost', () => {
  assert.equal(isCloudMetadataHost('169.254.169.254'), true);
  assert.equal(isCloudMetadataHost('METADATA.GOOGLE.INTERNAL'), true);
  assert.equal(isCloudMetadataHost('metadata.google.internal.'), true);
  assert.equal(isCloudMetadataHost('example.com'), false);
  assert.equal(isCloudMetadataHost(''), false);
  assert.deepEqual(urlHost('https://example.com/a'), { protocol: 'https:', hostname: 'example.com', href: 'https://example.com/a' });
  assert.equal(urlHost('not a url'), null);
});

suite.test('参数夹带 __xxGrant 一律拒绝（grant-forged）', () => {
  const v = evalWith('file', { action: 'read', path: 'C:\\user\\a.txt', [GRANT_FIELD]: 'fake.token' });
  assert.equal(v.kind, 'deny');
  assert.equal(v.rule, 'grant-forged');
  assert.equal(v.code, 'XX_APPROVAL_INVALID');
});

suite.test('设置关闭时的拒绝：computerUse / desktop / browser', () => {
  let v = evalWith('screenshot', {}, { settings: { ...settingsOn, computerUseEnabled: false } });
  assert.equal(v.kind, 'deny');
  assert.equal(v.rule, 'settings-disabled');
  v = evalWith('snapshot', {}, { settings: { ...settingsOn, desktopEnabled: false } });
  assert.equal(v.kind, 'deny');
  assert.equal(v.rule, 'desktop-disabled');
  v = evalWith('browser', { action: 'status' }, { settings: { ...settingsOn, browserEnabled: false } });
  assert.equal(v.kind, 'deny');
  assert.equal(v.rule, 'browser-disabled');
  // 非桌面工具在 desktopEnabled=false 时仍放行
  v = evalWith('file', { action: 'read', path: 'C:\\user\\a.txt' }, { settings: { ...settingsOn, desktopEnabled: false } });
  assert.equal(v.kind, 'allow');
});

suite.test('云 metadata 任何工具直接拒绝', () => {
  for (const target of ['http://169.254.169.254/latest/meta-data/', 'http://metadata.google.internal/computeMetadata/v1/', '100.100.100.200']) {
    const v = evalWith('browser', { action: 'navigate', url: target });
    assert.equal(v.kind, 'deny', target);
    assert.equal(v.rule, 'metadata-host', target);
  }
  const nested = evalWith('browser', { action: 'open', url: 'https://example.com', headers: { 'x-target': 'http://169.254.169.254' } });
  assert.equal(nested.kind, 'deny');
  assert.equal(nested.rule, 'metadata-host');
  assert.ok(METADATA_HOSTS.includes('169.254.169.254'));
});

suite.test('危险 scheme：browser javascript/data/vbscript 拒绝，file: 需审批', () => {
  for (const url of ['javascript:alert(1)', 'data:text/html,<h1>x</h1>', 'vbscript:msgbox(1)']) {
    const v = evalWith('browser', { action: 'navigate', url });
    assert.equal(v.kind, 'deny', url);
    assert.equal(v.rule, 'dangerous-scheme', url);
  }
  const fileNav = evalWith('browser', { action: 'navigate', url: 'file:///C:/Users/a.html' });
  assert.equal(fileNav.kind, 'ask');
  assert.equal(fileNav.rule, 'file-scheme');
  const fileTool = evalWith('file', { action: 'read', path: 'file:///C:/Users/a.txt' });
  assert.equal(fileTool.kind, 'deny');
  assert.equal(fileTool.rule, 'file-scheme');
});

suite.test('普通文本中的 data: 不应误伤 type_text', () => {
  const v = evalWith('type_text', { text: 'Please write data: 123 in the report' });
  assert.equal(v.kind, 'allow');
  const v2 = evalWith('file', { action: 'write', path: 'C:\\Temp\\notes.txt', content: 'metadata: data: something' });
  assert.equal(v2.kind, 'allow');
});

suite.test('宿主进程保护：kill process 指向 host pid 拒绝', () => {
  const v = evalWith('process', { action: 'kill', pid: 1111 });
  assert.equal(v.kind, 'deny');
  assert.equal(v.rule, 'host-process');
  const other = evalWith('process', { action: 'kill', pid: 4242 });
  assert.equal(other.kind, 'ask');
  assert.equal(other.rule, 'process-kill');
  const selfKill = evalWith('process', { action: 'kill', pid: 9999 });
  assert.equal(selfKill.kind, 'deny');
  assert.equal(selfKill.rule, 'self-process');
  const criticalName = evalWith('process', { action: 'kill', pid: 555, name: 'LSASS' });
  assert.equal(criticalName.kind, 'deny');
  assert.equal(criticalName.rule, 'critical-process');
  assert.ok(CRITICAL_PROCESS_NAMES.includes('lsass.exe'));
});

suite.test('宿主进程保护：terminal 命令 taskkill host pid 拒绝', () => {
  const v = evalWith('terminal', { action: 'run', command: 'taskkill /PID 2222 /F' });
  assert.equal(v.kind, 'deny');
  assert.equal(v.rule, 'host-process');
  const v2 = evalWith('terminal', { action: 'run', command: 'Stop-Process -Id 1111 -Force' });
  assert.equal(v2.kind, 'deny');
  const harmless = evalWith('terminal', { action: 'run', command: 'Write-Output hello' });
  assert.equal(harmless.kind, 'allow');
});

suite.test('宿主端口保护：browser 导航与 terminal 访问 host port 被拒绝', () => {
  const nav = evalWith('browser', { action: 'navigate', url: 'http://127.0.0.1:5173/' });
  assert.equal(nav.kind, 'deny');
  assert.equal(nav.rule, 'host-port');
  const nav2 = evalWith('browser', { action: 'navigate', url: 'http://localhost:8080/api' });
  assert.equal(nav2.kind, 'deny');
  const navOk = evalWith('browser', { action: 'navigate', url: 'http://127.0.0.1:9999/' });
  assert.equal(navOk.kind, 'allow');
  const term = evalWith('terminal', { action: 'run', command: 'curl http://127.0.0.1:5173/status' });
  assert.equal(term.kind, 'deny');
  assert.equal(term.rule, 'host-port');
});

suite.test('file：UNC/扩展路径拒绝；write 允许；delete/move/系统路径需审批', () => {
  assert.equal(evalWith('file', { action: 'read', path: '\\\\server\\share\\a.txt' }).rule, 'unc-path');
  assert.equal(evalWith('file', { action: 'read', path: '\\\\?\\C:\\a.txt' }).rule, 'device-path');
  assert.equal(evalWith('file', { action: 'write', path: 'C:\\Users\\me\\a.txt', content: 'x' }).kind, 'allow');
  assert.equal(evalWith('file', { action: 'copy', path: 'C:\\Users\\me\\a.txt', destination: 'C:\\Users\\me\\b.txt' }).kind, 'allow');
  const del = evalWith('file', { action: 'delete', path: 'C:\\Users\\me\\a.txt' });
  assert.equal(del.kind, 'ask');
  assert.equal(del.rule, 'file-delete');
  const sysMove = evalWith('file', { action: 'move', path: 'C:\\Windows\\System32\\drivers\\etc\\hosts', destination: 'D:\\hosts' });
  assert.equal(sysMove.kind, 'ask');
  assert.equal(sysMove.rule, 'system-path');
  const sysWrite = evalWith('file', { action: 'write', path: 'C:\\Program Files\\App\\x.ini', content: 'x' });
  assert.equal(sysWrite.kind, 'allow', 'write to system path is path-guard/confirm territory, policy allows here');
  assert.ok(SYSTEM_PATH_PREFIXES.includes('c:\\windows'));
});

suite.test('process start：无参放行、带参/.lnk（真实 command 字段）审批', () => {
  assert.equal(evalWith('process', { action: 'start', command: 'C:\\Tools\\app.exe' }).kind, 'allow');
  assert.equal(evalWith('process', { action: 'start', command: 'C:\\Tools\\app.exe', args: ['/x'] }).rule, 'launch-args');
  assert.equal(evalWith('process', { action: 'start', command: 'C:\\Tools\\app.lnk' }).rule, 'launch-lnk');
  assert.equal(evalWith('process', { action: 'start', command: 'C:\\Tools\\x.lnk', args: [] }).rule, 'launch-lnk');
  assert.equal(evalWith('process', { action: 'list' }).kind, 'allow');
});

suite.test('registry：HKLM/HKCR/HKU 修改需审批，普通 HKCU 允许', () => {
  assert.equal(evalWith('registry', { action: 'set', key: 'HKCU\\Software\\MyApp', name: 'x', value: '1' }).kind, 'allow');
  assert.equal(evalWith('registry', { action: 'set', key: 'HKLM\\Software\\MyApp', name: 'x', value: '1' }).rule, 'registry-machine');
  assert.equal(evalWith('registry', { action: 'delete', key: 'HKCR\\foo' }).rule, 'registry-machine');
  assert.equal(evalWith('registry', { action: 'set', key: 'HKU\\S-1-5-21\\x' }).rule, 'registry-machine');
  assert.equal(evalWith('registry', { action: 'set', key: 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run', name: 'x' }).rule, 'registry-autorun');
  assert.equal(evalWith('registry', { action: 'get', key: 'HKLM\\Software\\X' }).kind, 'allow');
});

suite.test('service：关键服务拒绝，其他启动/停止/重启/删除需审批，查询放行', () => {
  for (const name of ['lsass', 'WinInit', 'csrss', 'RpcSs']) {
    const v = evalWith('service', { action: 'restart', name });
    assert.equal(v.kind, 'deny', name);
    assert.equal(v.rule, 'critical-service', name);
  }
  assert.equal(evalWith('service', { action: 'stop', name: 'Spooler' }).rule, 'service-control');
  assert.equal(evalWith('service', { action: 'start', name: 'Spooler' }).kind, 'ask');
  assert.equal(evalWith('service', { action: 'delete', name: 'Spooler' }).rule, 'service-delete');
  assert.equal(evalWith('service', { action: 'list' }).kind, 'allow');
  assert.equal(evalWith('service', { action: 'get', name: 'Spooler' }).kind, 'allow');
});

suite.test('launch_app：.lnk/带参/解释器审批，宿主 exe 拒绝，普通 exe 放行', () => {
  assert.equal(evalWith('launch_app', { path: 'C:\\Tools\\notepad.exe' }).kind, 'allow');
  assert.equal(evalWith('launch_app', { path: 'C:\\Tools\\x.lnk' }).rule, 'launch-lnk');
  assert.equal(evalWith('launch_app', { path: 'C:\\Tools\\notepad.exe', args: ['a.txt'] }).rule, 'launch-args');
  assert.equal(evalWith('launch_app', { path: 'C:\\Windows\\System32\\cmd.exe' }).rule, 'launch-interpreter');
  assert.equal(evalWith('launch_app', { path: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe' }).rule, 'launch-interpreter');
  assert.equal(evalWith('launch_app', { path: 'C:\\Apps\\DSH\\dsh.exe' }).rule, 'host-process');
});

suite.test('browser：launch+attachUser 需设置+非空白名单+审批；eval 死规则已删除；空白名单需审批', () => {
  assert.equal(evalWith('browser', { action: 'attach' }).rule, 'browser-attach-disabled');
  assert.equal(evalWith('browser', { action: 'launch', attachUser: true }).rule, 'browser-attach-disabled');
  const attachNoWhitelist = evalWith('browser', { action: 'attach' }, { settings: { ...settingsOn, browserAttachUser: true } });
  assert.equal(attachNoWhitelist.kind, 'deny');
  assert.equal(attachNoWhitelist.rule, 'browser-attach-whitelist-empty');
  const attachAllowed = evalWith('browser', { action: 'launch', attachUser: true }, { settings: { ...settingsOn, browserAttachUser: true, browserWhitelist: ['example.com'] } });
  assert.equal(attachAllowed.kind, 'ask');
  assert.equal(attachAllowed.rule, 'browser-attach');
  assert.notEqual(evalWith('browser', { action: 'eval', expression: '1+1' }).rule, 'browser-eval');
  const whitelistSettings = { ...settingsOn, browserWhitelist: ['example.com'] };
  // owned browser 不受白名单限制
  assert.equal(evalWith('browser', { action: 'navigate', url: 'https://other.test' }, { settings: whitelistSettings, browserOwned: true }).kind, 'allow');
  // 用户浏览器：白名单命中允许，未命中审批；空白名单也审批（不再无条件放行）
  assert.equal(evalWith('browser', { action: 'navigate', url: 'https://sub.example.com' }, { settings: whitelistSettings, browserOwned: false }).kind, 'allow');
  const asked = evalWith('browser', { action: 'navigate', url: 'https://other.test' }, { settings: whitelistSettings, browserOwned: false });
  assert.equal(asked.kind, 'ask');
  assert.equal(asked.rule, 'browser-whitelist');
  const emptyList = evalWith('browser', { action: 'open', url: 'https://other.test' }, { settings: { ...settingsOn, browserWhitelist: [] }, browserOwned: false });
  assert.equal(emptyList.kind, 'ask');
  assert.equal(emptyList.rule, 'browser-whitelist-empty');
  assert.equal(evalWith('browser', { action: 'navigate', url: 'not-a-url' }).rule, 'invalid-url');
  assert.equal(evalWith('browser', { action: 'navigate', url: 'ftp://example.com' }).rule, 'scheme');
  assert.equal(evalWith('browser', { action: 'snapshot' }).kind, 'allow');
});

suite.test('batch：递归评估子步骤，拒绝/审批向上冒泡并带 batch: 前缀', () => {
  assert.equal(evalWith('batch', { steps: [{ tool: 'screenshot', args: {} }] }).kind, 'allow');
  const denied = evalWith('batch', { steps: [{ tool: 'file', args: { action: 'read', path: '\\\\server\\share' } }] });
  assert.equal(denied.kind, 'deny');
  assert.equal(denied.rule, 'batch:unc-path');
  const asked = evalWith('batch', { steps: [{ tool: 'screenshot', args: {} }, { tool: 'file', args: { action: 'delete', path: 'C:\\Temp\\x' } }] });
  assert.equal(asked.kind, 'ask');
  assert.equal(asked.rule, 'batch:file-delete');
  const forgedStep = evalWith('batch', { steps: [{ tool: 'health', [GRANT_FIELD]: 'x' }] });
  assert.equal(forgedStep.kind, 'deny');
  assert.equal(forgedStep.rule, 'grant-forged');
  const tooMany = evalWith('batch', { steps: new Array(501).fill({ tool: 'health' }) });
  assert.equal(tooMany.kind, 'deny');
  assert.equal(tooMany.rule, 'batch-limit');
});

suite.test('桌面与普通工具默认 allow；模式不影响硬闸', () => {
  for (const tool of ['screenshot', 'snapshot', 'click', 'type_text', 'keypress', 'scroll', 'ocr', 'health', 'tools', 'audit', 'safety_mode', 'wait', 'notify', 'user_guide']) {
    assert.equal(evalWith(tool, {}).kind, 'allow', tool);
  }
  assert.equal(evalWith('file', { action: 'delete', path: 'C:\\Temp\\x' }, { mode: 'free' }).kind, 'ask');
  assert.equal(evalWith('browser', { action: 'navigate', url: 'javascript:1' }, { mode: 'free' }).kind, 'deny');
});

suite.test('argsDigest 对键顺序不敏感、对值敏感、忽略 grant 字段', () => {
  const a = argsDigest({ a: 1, b: { x: 1, y: 2 } });
  const b = argsDigest({ b: { y: 2, x: 1 }, a: 1 });
  assert.equal(a, b);
  assert.equal(a, argsDigest({ a: 1, b: { x: 1, y: 2 }, [GRANT_FIELD]: 'zzz' }));
  assert.notEqual(a, argsDigest({ a: 2, b: { x: 1, y: 2 } }));
  assert.equal(argsDigest({}), argsDigest(null));
  assert.notEqual(stableStringify({ a: 1, b: 2 }), '');
});

suite.test('mintGrant / verifyGrant：HMAC 校验、参数绑定、过期、工具绑定', () => {
  const secret = 'unit-secret-1';
  const tool = 'file';
  const args = { action: 'delete', path: 'C:\\Temp\\x.txt' };
  const token = mintGrant(secret, tool, args, { now: 1_000_000, ttlMs: GRANT_TTL_MS });
  assert.ok(token.includes('.'));
  assert.equal(verifyGrant(secret, token, tool, args, { now: 1_000_001 }).ok, true);
  assert.equal(verifyGrant(secret, token, tool, args, { now: 1_000_001 }).mode, 'hmac');
  assert.equal(verifyGrant('wrong-secret', token, tool, args, { now: 1_000_001 }).reason, 'grant signature mismatch');
  assert.equal(verifyGrant(secret, token, 'other', args, { now: 1_000_001 }).reason, 'grant was issued for a different tool');
  assert.equal(verifyGrant(secret, token, tool, { ...args, path: 'C:\\Temp\\y.txt' }, { now: 1_000_001 }).reason, 'grant does not match current arguments');
  assert.equal(verifyGrant(secret, token, tool, args, { now: 1_000_000 + GRANT_TTL_MS + 1 }).reason, 'grant expired');
  assert.equal(verifyGrant(secret, null, tool, args).reason, 'missing grant token');
  assert.equal(verifyGrant(secret, 'malformed', tool, args).reason, 'malformed grant token');
  assert.equal(verifyGrant('', token, tool, args).reason, 'no approval secret configured; approval grants are unavailable');
  throwsRegex(() => mintGrant('', tool, args), /requires a non-empty secret/);
});

suite.test('mintGrant 每次 nonce 不同（不可预测、不可重放伪造）', () => {
  const secret = 's';
  const t1 = mintGrant(secret, 'file', { action: 'delete', path: 'C:\\a' });
  const t2 = mintGrant(secret, 'file', { action: 'delete', path: 'C:\\a' });
  assert.notEqual(t1, t2);
  // 篡改 body 或 mac 都失败
  const [body, mac] = t1.split('.');
  const tamperedBody = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(body, 'base64url').toString()), e: Date.now() + 9e9 })).toString('base64url');
  assert.equal(verifyGrant(secret, `${tamperedBody}.${mac}`, 'file', { action: 'delete', path: 'C:\\a' }).ok, false);
});

suite.test('LocalGrantLedger：一次性消费、过期清理、参数/工具绑定', () => {
  let now = 5000;
  const ledger = new LocalGrantLedger({ now: () => now });
  const args = { action: 'delete', path: 'C:\\Temp\\x' };
  const t1 = ledger.mint('file', args, { ttlMs: 1000 });
  assert.equal(ledger.size, 1);
  assert.equal(ledger.consume(t1, 'other', args).reason, 'grant tool mismatch');
  assert.equal(ledger.consume(t1, 'file', { ...args, path: 'C:\\Temp\\y' }).reason, 'grant arguments mismatch');
  const ok = ledger.consume(t1, 'file', args);
  assert.equal(ok.ok, true);
  assert.equal(ok.mode, 'local-ledger');
  assert.equal(ledger.size, 0);
  assert.equal(ledger.consume(t1, 'file', args).reason, 'grant not found in local ledger');
  const t2 = ledger.mint('file', args, { ttlMs: 100 });
  now += 101;
  assert.equal(ledger.consume(t2, 'file', args).reason, 'grant expired');
  const t3 = ledger.mint('file', args);
  const t4 = ledger.mint('file', args);
  assert.notEqual(t3, t4);
  assert.equal(ledger.size, 2);
  ledger.sweep();
  assert.equal(ledger.size, 2);
});

suite.test('PolicyEngine：HMAC 秘密优先、本地账本退化、updateSettings 生效', () => {
  const engineSecret = new PolicyEngine({ env: {}, settings: settingsOn, modeProvider: () => 'safe', secret: 'abc', host: hostCtx });
  const verdict = engineSecret.evaluate('file', { action: 'delete', path: 'C:\\Temp\\x' });
  assert.equal(verdict.kind, 'ask');
  const token = engineSecret.mintGrant('file', { action: 'delete', path: 'C:\\Temp\\x' });
  assert.equal(engineSecret.verifyGrant(token, 'file', { action: 'delete', path: 'C:\\Temp\\x' }).mode, 'hmac');
  engineSecret.updateSettings({ ...settingsOn, computerUseEnabled: false });
  assert.equal(engineSecret.evaluate('screenshot', {}).rule, 'settings-disabled');

  const engineLedger = new PolicyEngine({ env: {}, settings: settingsOn, modeProvider: () => 'free' });
  const ltoken = engineLedger.mintGrant('file', { action: 'delete', path: 'C:\\Temp\\x' });
  assert.equal(engineLedger.verifyGrant(ltoken, 'file', { action: 'delete', path: 'C:\\Temp\\x' }).mode, 'local-ledger');
  assert.equal(engineLedger.verifyGrant(ltoken, 'file', { action: 'delete', path: 'C:\\Temp\\x' }).ok, false);
  const decision = engineLedger.hookDecision('browser', { action: 'navigate', url: 'javascript:alert(1)' });
  assert.equal(decision.kind, 'deny');
  assert.equal(engineLedger.hookDecision('health', {}).kind, 'allow');
});

suite.test('PolicyEngine：使用 env 解析 host 信息（无显式 host）', () => {
  const engine = new PolicyEngine({ env: { XX_HOST_PIDS: '777', XX_HOST_PORTS: '4000' }, settings: settingsOn, modeProvider: () => 'safe' });
  assert.equal(engine.evaluate('process', { action: 'kill', pid: 777 }).rule, 'host-process');
  assert.equal(engine.evaluate('browser', { action: 'navigate', url: 'http://localhost:4000/x' }).rule, 'host-port');
});

suite.test('policySummary 暴露策略元数据', () => {
  const engine = new PolicyEngine({ env: {}, settings: settingsOn, host: hostCtx, secret: 'k' });
  const s = policySummary(engine);
  assert.deepEqual(s.hostPids, [1111, 2222]);
  assert.deepEqual(s.hostPorts, ['5173', '8080']);
  assert.equal(s.secretBackedGrants, true);
  assert.ok(s.metadataHosts.includes('169.254.169.254'));
});

runSuiteMain(suite);