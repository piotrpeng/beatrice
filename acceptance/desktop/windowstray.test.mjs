// Requires an interactive Windows session on the test VM.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { acc, app, detach, go, press, showDevWindow, test } from './desktop.mjs';

function trayAction(action, mainHandle = 0) {
  const script = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
Add-Type -Name Mouse -Namespace TrayTest -MemberDefinition @'
[DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
[DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
[DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
[DllImport("user32.dll")] public static extern void mouse_event(int flags, int x, int y, int data, IntPtr extra);
'@
[TrayTest.Mouse]::SetProcessDPIAware() | Out-Null
${action === 'main-handle' ? `
$process = Get-Process electron -ErrorAction SilentlyContinue |
  Where-Object { $_.MainWindowHandle -ne 0 -and $_.Path -like '*\\client\\node_modules\\electron\\*' } |
  Select-Object -First 1
if (-not $process) { throw '找不到 Kwork-dev 主窗口' }
$process.MainWindowHandle.ToInt64()
return
` : ''}
${action === 'assert-visible' ? `
if (-not [TrayTest.Mouse]::IsWindowVisible([IntPtr]${mainHandle})) { throw '托盘左键未打开主窗口' }
return
` : ''}
${action === 'assert-hidden' ? `
if ([TrayTest.Mouse]::IsWindowVisible([IntPtr]${mainHandle})) { throw '托盘操作恢复了主窗口' }
return
` : ''}
$root = [Windows.Automation.AutomationElement]::RootElement
function FindVisible($name, $controlType) {
  $condition = New-Object Windows.Automation.PropertyCondition -ArgumentList @(
    [Windows.Automation.AutomationElement]::ControlTypeProperty, $controlType)
  $root.FindAll([Windows.Automation.TreeScope]::Descendants, $condition) |
    Where-Object { $_.Current.Name -match $name -and -not $_.Current.IsOffscreen } |
    Select-Object -First 1
}
function MoveToItem($item) {
  $rect = $item.Current.BoundingRectangle
  [TrayTest.Mouse]::SetCursorPos([int]($rect.Left + $rect.Width / 2), [int]($rect.Top + $rect.Height / 2)) | Out-Null
}
function ClickItem($item, $right) {
  MoveToItem $item
  if ($right) {
    [TrayTest.Mouse]::mouse_event(8, 0, 0, 0, [IntPtr]::Zero)
    [TrayTest.Mouse]::mouse_event(16, 0, 0, 0, [IntPtr]::Zero)
  } else {
    [TrayTest.Mouse]::mouse_event(2, 0, 0, 0, [IntPtr]::Zero)
    [TrayTest.Mouse]::mouse_event(4, 0, 0, 0, [IntPtr]::Zero)
  }
}
$button = [Windows.Automation.ControlType]::Button
${action === 'inside' ? `
$item = FindVisible '^(打开|Open) Kwork$' $button
if (-not $item) { throw '托盘浮窗里找不到打开 Kwork 按钮' }
MoveToItem $item
return
` : ''}
${action === 'away' ? `
[TrayTest.Mouse]::SetCursorPos(5, 5) | Out-Null
return
` : ''}
$item = FindVisible '^Kwork$' $button
if (-not $item) {
  $overflow = FindVisible 'Show hidden icons|显示隐藏的图标' $button
  if ($overflow) {
    ClickItem $overflow $false
    Start-Sleep -Milliseconds 400
    $item = FindVisible '^Kwork$' $button
  }
}
if (-not $item) { throw 'Windows 托盘里找不到 Kwork 图标' }
${action === 'hover' ? 'MoveToItem $item' : `ClickItem $item ${action === 'menu' ? '$true' : '$false'}`}
${action === 'menu' ? `
Start-Sleep -Milliseconds 400
$menuType = [Windows.Automation.ControlType]::MenuItem
$open = FindVisible '^(打开|Open) Kwork$' $menuType
$quit = FindVisible '^(退出|Quit) Kwork$' $menuType
(New-Object -ComObject WScript.Shell).SendKeys('{ESC}')
if (-not $open -or -not $quit) { throw '托盘右键菜单缺少打开或退出' }
` : ''}
`;
  return execFileSync('powershell.exe', ['-NoProfile', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], {
    timeout: 15_000, stdio: 'pipe', encoding: 'utf8',
  });
}

async function showPanel(page) {
  const popup = page.context().waitForEvent('page', { timeout: 7000 });
  trayAction('hover');
  const child = await popup;
  await child.getByRole('heading', { name: '额度概览' }).waitFor({ timeout: 7000 });
  await child.getByRole('button', { name: '今日用量' }).waitFor();
  assert.ok(await child.evaluate(() => outerWidth <= 350 && outerHeight <= 542), '应该打开托盘大小的独立窗口');
  return child;
}

test(acc.case('D-2297', 'Windows 托盘浮窗在 Solo / Team 打开、关闭和跳转'), {
  skip: process.platform !== 'win32' ? '需在 Windows 测试虚拟机的交互桌面运行' : false,
}, async () => {
  const { page } = await app();
  const originalRoute = new URL(page.url()).hash;
  const group = page.getByRole('radiogroup', { name: '选择关闭主窗口时的行为' });
  const tray = group.getByRole('radio', { name: '收起到托盘' });
  const quit = group.getByRole('radio', { name: '退出 Kwork' });
  const close = () => page.getByRole('button', { name: '关闭', exact: true }).first().click();
  const switcher = page.getByRole('button', { name: '切换模式' });
  let panel;
  await go(page, '#/settings?tab=general');
  const wasQuit = await quit.getAttribute('aria-checked') === 'true';
  assert.ok(wasQuit || await tray.getAttribute('aria-checked') === 'true',
    'Windows 测试环境须先选定关闭主窗口时的行为，以便用例还原设置');
  try {
    if (await tray.getAttribute('aria-checked') !== 'true') await tray.click();
    await go(page, '#/cc-agent');
    await press(switcher);
    await press(page.getByRole('menuitem', { name: /^个人/ }).first());
    const mainHandle = Number(trayAction('main-handle').trim());
    assert.ok(Number.isSafeInteger(mainHandle) && mainHandle !== 0);
    await close();
    trayAction('away');
    panel = await showPanel(page);
    trayAction('assert-hidden', mainHandle);
    trayAction('inside');
    await panel.getByRole('button', { name: '设置', exact: true }).click();
    await panel.getByRole('heading', { name: '托盘设置' }).waitFor();
    trayAction('assert-hidden', mainHandle);
    await panel.getByRole('button', { name: '返回' }).click();
    await panel.getByRole('heading', { name: '额度概览' }).waitFor();
    assert.equal(panel.isClosed(), false, '移入浮窗后应保持显示');
    const hoveredAway = panel.waitForEvent('close');
    trayAction('away');
    await hoveredAway;
    panel = await showPanel(page);
    trayAction('assert-hidden', mainHandle);
    const dismissed = panel.waitForEvent('close');
    await panel.keyboard.press('Escape');
    await dismissed;
    trayAction('click');
    trayAction('assert-visible', mainHandle);
    await switcher.waitFor();
    await press(switcher);
    const team = page.locator('[role="menuitem"][aria-keyshortcuts]').first();
    await press(team);
    await page.waitForURL(/#\/team\//);
    await close();
    panel = await showPanel(page);
    trayAction('assert-hidden', mainHandle);
    await panel.getByRole('button', { name: '进行中' }).click();
    await panel.getByRole('button', { name: /用量历史/ }).click();
    await page.waitForURL(/#\/settings\?tab=usage/);
    trayAction('menu');
  } finally {
    if (panel && !panel.isClosed()) await panel.close();
    showDevWindow(9);
    if (wasQuit) {
      await go(page, '#/settings?tab=general');
      await quit.click();
    }
    if (originalRoute) await go(page, originalRoute);
    await detach();
  }
});
