'use strict';

const { promisify } = require('node:util');
const exec = promisify(require('node:child_process').execFile);
const path = require('node:path');

// Pass values as JSON, never interpolate paths into PowerShell source.
const script = String.raw`
$ErrorActionPreference='Stop'
[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
$p=$env:RL_LOGIN | ConvertFrom-Json
$root=[Microsoft.Win32.Registry]::CurrentUser
$key='Software\Microsoft\Windows\CurrentVersion\'
$r=$root.OpenSubKey($key+'Run')
$a=$root.OpenSubKey($key+'Explorer\StartupApproved\Run')
$n=$p.name
if (!$n) {
  $names=@('local.robocopy.lite','Robocopy Lite','robocopy-lite-gui','com.squirrel.robocopy-lite-gui.Robocopy Lite')
  if ($r) {
    foreach ($v in $r.GetValueNames()) {
      if ($r.GetValue($v) -match '(?i)^"?[^"]*\\Robocopy Lite(?: \d+\.\d+\.\d+)?\.exe"?(?:\s|$)') { $names+=$v }
    }
  }
  foreach ($v in $names) { if ($r -and $null -ne $r.GetValue($v)) { $n=$v; break } }
  if (!$n) { foreach ($v in $names) { if ($a -and $null -ne $a.GetValue($v)) { $n=$v; break } } }
  if (!$n) { $n=$names[0] }
}
if ($p.write) {
  $w=$root.CreateSubKey($key+'Run')
  if ($null -eq $p.command) { $w.DeleteValue($n,$false) } else { $w.SetValue($n,[string]$p.command) }
  $w.Close()
  $r=$root.OpenSubKey($key+'Run')
  if ($p.clear -and $a -and $null -ne $a.GetValue($n)) {
    $w=$root.OpenSubKey($key+'Explorer\StartupApproved\Run',$true)
    $w.DeleteValue($n,$false)
    $w.Close()
  }
}
$c=$null
$b=$null
if ($r) { $c=$r.GetValue($n) }
if ($a) { $b=$a.GetValue($n) }
if ($null -ne $b -and ($b -isnot [byte[]] -or !$b.Length)) { throw 'StartupApproved value invalid' }
@{name=$n;command=$c;disabled=[bool]($b -and ($b[0] -band 1))} | ConvertTo-Json -Compress
`;

async function registry(request = {}) {
  const ps = path.join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe');
  const { stdout } = await exec(ps, ['-NoProfile', '-NonInteractive', '-EncodedCommand',
    Buffer.from(script, 'utf16le').toString('base64')], {
    windowsHide: true, timeout: 8000, env: { ...process.env, RL_LOGIN: JSON.stringify(request) },
  }).catch(error => { throw new Error('无法读写 Windows 登录项。' + (error.code || '请检查系统权限。')); });
  return JSON.parse(stdout);
}

function target(app, settings) {
  const exe = process.env.PORTABLE_EXECUTABLE_FILE || process.execPath;
  const args = app.isPackaged ? [] : [app.getAppPath()];
  if (settings.autoStartSilent) args.push('--background');
  return [exe, ...args];
}

function status(settings, expected, row, message, repairedAt) {
  const desired = settings.autoStart;
  const [exePath] = expected;
  const tokens = (row.command || '').match(/"[^"]*"|[^\s"]+/g)?.map(s => s.replace(/^"|"$/g, '')) || [];
  const same = (a, b) => a.toLowerCase() === b.toLowerCase();
  const matches = tokens.length === expected.length && expected.every((arg, i) =>
    arg === '--background' ? tokens[i] === arg : same(arg, tokens[i]));
  const state = message ? 'error' : !desired ? 'off' : !matches ? 'mismatch' :
    row.disabled ? 'disabled_by_os' : repairedAt ? 'repaired' : 'active';
  return { state, desired, effective: matches && !row.disabled,
    silent: desired && (tokens.length ? tokens.includes('--background') : settings.autoStartSilent),
    exePath, registeredPath: tokens.length && same(tokens[0], exePath) ? exePath : tokens[0] || null,
    repairedAt, canRepair: desired && ['error', 'mismatch', 'disabled_by_os'].includes(state),
    message, checkedAt: Date.now() };
}

function startup(app, tasks, io = registry) {
  let cached, pending, row;
  let message = null, repairedAt = null;
  async function check(force = false) {
    if (pending) await pending;
    if (!force && cached && Date.now() - cached.checkedAt < 8000) return cached;
    pending = io().then(value => {
      row = value;
      cached = status(tasks.settings, target(app, tasks.settings), row, message, repairedAt);
    }).catch(error => {
      row = null;
      cached = status(tasks.settings, target(app, tasks.settings), {}, error.message, repairedAt);
    }).finally(() => { pending = null; });
    await pending;
    return cached;
  }

  async function write(settings, mode) {
    await check(true);
    if (!row) throw new Error(cached.message);
    if (mode === 'auto' && (row.disabled || cached.state !== 'mismatch')) return cached;
    const previous = row;
    const expected = target(app, settings);
    const command = settings.autoStart ? expected.map(x => x === '--background' ? x : '"' + x + '"').join(' ') : null;
    const restore = () => io({ write: true, name: previous.name, command: previous.command });
    try {
      const actual = await io({ write: true, name: previous.name, command,
        clear: mode === 'repair' && previous.disabled });
      const result = status(settings, expected, actual, null, null);
      // Saving records intent. Only an explicit repair may override Windows approval.
      const registered = result.effective || (mode === 'save' && result.state === 'disabled_by_os');
      if (settings.autoStart ? !registered : actual.command !== null) {
        throw new Error(actual.disabled ? '启动项被 Windows 禁用，请使用一键修复。' : 'Windows 登录项写入后核对失败。');
      }
      message = null;
      repairedAt = mode === 'auto' ? Date.now() : null;
      return restore;
    } catch (error) {
      message = error.message;
      if (mode === 'save') await restore().catch(() => { message += ' 登录项回滚失败。'; });
      throw new Error(message);
    }
  }

  async function repair() {
    if (!tasks.settings.autoStart) throw new Error('请先开启「登录 Windows 后启动」并保存设置。');
    try { await write(tasks.settings, 'repair'); }
    finally { await check(true); }
    if (!cached.effective || cached.state !== 'active') throw new Error(cached.message || '登录项尚未生效。');
    return cached;
  }

  async function init() {
    const first = await check();
    if (first.state !== 'mismatch' || row.disabled) return first;
    try {
      await write(tasks.settings, 'auto');
      if (repairedAt) tasks.recordProblem('开机自启已自动更新', target(app, tasks.settings).join(' '), null, 'done');
    } catch (error) { tasks.recordProblem('自动更新开机自启失败', error.message); }
    await tasks.save().catch(() => {});
    return check(true);
  }

  async function save(input) {
    const previous = tasks.settings;
    const updated = { autoStart: input.autoStart === true, autoStartSilent: input.autoStart === true &&
      input.autoStartSilent === true, tray: input.tray === true, notifications: input.notifications === true };
    let restore;
    try {
      if (previous.autoStart !== updated.autoStart || previous.autoStartSilent !== updated.autoStartSilent || message) {
        restore = await write(updated, 'save');
      }
      tasks.settings = updated;
      await tasks.save();
    } catch (error) {
      tasks.settings = previous;
      if (restore) await restore().catch(() => { message = '登录项回滚失败。'; });
      throw error;
    } finally { await check(true); }
  }
  return { check, repair, init, save };
}

module.exports = { startup, status, target, registry,
  hidden: (args, settings) => args.includes('--background') && settings.autoStartSilent };
