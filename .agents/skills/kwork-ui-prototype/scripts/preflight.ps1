# 画原型 / 量界面前的检查（本机 PowerShell）：dev 在不在、dev 锁有没有人占、主窗口是不是最小化、本机检出在哪个提交。
# 用法：pwsh -File <本机检出>\.agents\skills\kwork-ui-prototype\scripts\preflight.ps1
$repo = Resolve-Path (Join-Path $PSScriptRoot '..\..\..\..')

try {
  $v = (Invoke-WebRequest -UseBasicParsing -TimeoutSec 3 http://127.0.0.1:9222/json/version).Content | ConvertFrom-Json
  "cdp: ok ($($v.'User-Agent' -replace '.*(KworkDev/\S+).*','$1'))"
} catch { "cdp: 不通 —— Kwork-dev 没在跑，按 AGENTS.md「手动重启」起 dev" }

$lock = 'C:\Temp\kwork-dev.lock'
if (Test-Path $lock) { "dev-lock: 被占 —— $(Get-Content "$lock\owner" -ErrorAction SilentlyContinue)" } else { "dev-lock: 空闲" }

Add-Type @'
using System; using System.Runtime.InteropServices; using System.Text; using System.Collections.Generic;
public class UiProtoWin {
  delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc f, IntPtr l);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  public static List<string> List(uint[] pids) {
    var res = new List<string>();
    EnumWindows((h, l) => { uint p; GetWindowThreadProcessId(h, out p);
      if (Array.IndexOf(pids, p) >= 0 && IsWindowVisible(h)) { var sb = new StringBuilder(256); GetWindowText(h, sb, 256);
        res.Add("window: '" + sb + "' " + (IsIconic(h) ? "最小化 —— 截图会卡住，请用户把窗口打开" : "正常")); }
      return true; }, IntPtr.Zero);
    return res;
  }
}
'@
$pids = [uint32[]]@((Get-Process electron -ErrorAction SilentlyContinue).Id)
if ($pids.Count) { [UiProtoWin]::List($pids) } else { "window: 没有 electron 进程" }

Push-Location $repo
"checkout: $(git log --oneline -1)"
Pop-Location
