# End-to-end check of the Windows app, run by GitHub Actions: records copied
# text, pictures and files, opens with the hotkey and pastes over only the
# selected text. It deletes Clipnest's data, so it runs only on a CI machine.
param([Parameter(Mandatory)] [string] $Exe)
$ErrorActionPreference = 'Stop'
if (-not $env:CI) { throw 'Run only on a CI machine' }
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
Add-Type -Namespace Native -Name User32 -MemberDefinition '[DllImport("user32.dll")] public static extern System.IntPtr GetForegroundWindow(); [DllImport("user32.dll")] public static extern bool SetForegroundWindow(System.IntPtr w); [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y); [DllImport("user32.dll")] public static extern void mouse_event(uint f, uint x, uint y, uint d, System.UIntPtr e);'

$data = Join-Path $env:APPDATA 'com.vuthanhcong.clipnest.tauri'
$history = Join-Path $data 'history/items.json'
$shots = New-Item -ItemType Directory -Force dist/shots
Remove-Item -Recurse -Force $data -ErrorAction SilentlyContinue
# History of the old Electron version, which the first start takes over. It also
# means no settings window for new users covers the test.
$old = New-Item -ItemType Directory -Force (Join-Path $env:APPDATA 'Clipboard Sync/history')
Set-Content (Join-Path $old '../settings.json') '{"launchAtLogin":false,"sync":{"provider":"gdrive"}}'
Set-Content (Join-Path $old 'items.json') '{"version":1,"items":[{"id":"old","type":"text","text":"từ bản cũ","preview":"từ bản cũ","length":9,"hash":"h","copiedAt":1000,"updatedAt":1000,"pinned":false,"blobs":[]}]}'

function Pump($ms) {
  $end = (Get-Date).AddMilliseconds($ms)
  while ((Get-Date) -lt $end) { [Windows.Forms.Application]::DoEvents(); Start-Sleep -Milliseconds 30 }
}
function Shot($name) {
  $b = [Windows.Forms.Screen]::PrimaryScreen.Bounds
  $bmp = New-Object Drawing.Bitmap $b.Width, $b.Height
  $g = [Drawing.Graphics]::FromImage($bmp)
  $g.CopyFromScreen($b.Location, [Drawing.Point]::Empty, $b.Size)
  $bmp.Save((Join-Path $shots "$name.png")); $g.Dispose(); $bmp.Dispose()
}
# Counts pixels of one colour in a screenshot, to see that something is drawn.
function Pixels($name, $red, $green, $blue, $bottom = 100000) {
  $bmp = [Drawing.Bitmap]::FromFile((Join-Path $shots "$name.png")); $n = 0
  for ($x = 0; $x -lt $bmp.Width; $x += 4) { for ($y = 0; $y -lt [Math]::Min($bmp.Height, $bottom); $y += 4) {
    $c = $bmp.GetPixel($x, $y); if ([Math]::Abs($c.R - $red) + [Math]::Abs($c.G - $green) + [Math]::Abs($c.B - $blue) -lt 30) { $n++ }
  } }
  $bmp.Dispose(); $n
}
function OrangePixels($name) { Pixels $name 255 165 0 }
# Share of sampled pixels that differ between two screenshots, in percent.
function Difference($a, $b) {
  $p = [Drawing.Bitmap]::FromFile((Join-Path $shots "$a.png")); $q = [Drawing.Bitmap]::FromFile((Join-Path $shots "$b.png")); $n = 0; $all = 0
  for ($x = 0; $x -lt $p.Width; $x += 6) { for ($y = 0; $y -lt $p.Height; $y += 6) {
    $all++; if ($p.GetPixel($x, $y) -ne $q.GetPixel($x, $y)) { $n++ }
  } }
  $p.Dispose(); $q.Dispose(); 100 * $n / $all
}
function Items { if (Test-Path $history) { (Get-Content -Raw $history | ConvertFrom-Json).items } }
function Until($what, [scriptblock] $test) {
  foreach ($i in 1..60) { if (& $test) { Write-Host "ok: $what"; return }; Pump 250 }
  Shot 'error'
  Write-Host "app running: $(-not $app.HasExited) $(if ($app.HasExited) { $app.ExitCode })"
  Write-Host "data: $((Get-ChildItem -Recurse -Name $data -ErrorAction SilentlyContinue) -join ', ')"
  Write-Host "history: $(if (Test-Path $history) { Get-Content -Raw $history })"
  Write-Host "log: $(Get-Content -Raw $log -ErrorAction SilentlyContinue)"
  throw "Timed out: $what"
}

$log = Join-Path $shots 'app.log'
$app = Start-Process $Exe -PassThru -RedirectStandardError $log
try {
  # A first start can be slow; anything copied before this is not recorded.
  Until 'app is watching the clipboard' { Select-String -Quiet -SimpleMatch 'watching the clipboard' $log }
  Pump 3000
  if ($app.HasExited) { throw "app exited: $($app.ExitCode)" }

  Until 'old history taken over' { Items | Where-Object { $_.text -eq 'từ bản cũ' } }

  $file = Join-Path $env:TEMP 'tài liệu.txt'
  Set-Content $file 'x'
  $list = New-Object Collections.Specialized.StringCollection
  [void] $list.Add($file)
  [Windows.Forms.Clipboard]::SetFileDropList($list)
  Until 'copied file recorded' { Items | Where-Object { $_.type -eq 'files' -and $_.files[0].name -eq 'tài liệu.txt' } }

  $picture = New-Object Drawing.Bitmap 300, 200
  $g = [Drawing.Graphics]::FromImage($picture); $g.Clear([Drawing.Color]::Orange); $g.Dispose()
  [Windows.Forms.Clipboard]::SetImage($picture)
  Until 'copied picture recorded' { Items | Where-Object { $_.type -eq 'image' -and $_.width -eq 300 } }

  Set-Clipboard 'XIN CHÀO'
  Until 'copied text recorded' { Items | Where-Object { $_.text -eq 'XIN CHÀO' } }

  $form = New-Object Windows.Forms.Form
  $form.Text = 'target'; $form.Width = 500; $form.Height = 200
  $form.StartPosition = 'Manual'; $form.Location = New-Object Drawing.Point 50, 50
  $box = New-Object Windows.Forms.TextBox
  $box.Width = 400; $box.HideSelection = $false; $box.Text = 'AAA BBB CCC'
  $form.Controls.Add($box)
  $form.Show(); $form.Activate(); [void] [Native.User32]::SetForegroundWindow($form.Handle)
  Pump 1500
  $box.Focus() | Out-Null; $box.Select(4, 3); Pump 500
  if ([Native.User32]::GetForegroundWindow() -ne $form.Handle) { Shot 'error'; throw 'test window is not in front' }

  [Windows.Forms.SendKeys]::SendWait('^+v'); Pump 3000
  Shot '1-panel'
  if ((OrangePixels '1-panel') -lt 200) { throw 'the picture is not shown on its card' }
  $front = [Native.User32]::GetForegroundWindow()
  Write-Host "test window still in front with the panel open: $($front -eq $form.Handle)"
  [Windows.Forms.SendKeys]::SendWait('{ENTER}'); Pump 3000
  Shot '2-pasted'
  if ($box.Text -ne 'AAA XIN CHÀO CCC') { throw "paste gave: $($box.Text)" }
  if ($front -ne $form.Handle) { throw 'the panel took the focus' }
  Write-Host 'ok: paste replaced only the selection'

  # Preview of the picture, the second card.
  [Windows.Forms.SendKeys]::SendWait('^+v'); Pump 2000
  [Windows.Forms.SendKeys]::SendWait('{RIGHT}'); Pump 800
  Shot '3-before-preview'
  [Windows.Forms.SendKeys]::SendWait(' '); Pump 2500
  Shot '3-preview'
  if ((OrangePixels '3-preview') -lt 1000) { throw 'the picture is not shown in the preview' }
  Write-Host 'ok: picture shown on the card and in the preview'
  [Windows.Forms.SendKeys]::SendWait(' '); Pump 1500
  Shot '3-after-preview'
  $changed = Difference '3-before-preview' '3-after-preview'
  Write-Host "changed by opening and closing the preview: $changed %"
  if ($changed -gt 3) { throw 'the panel is not back as it was after the preview' }
  [Windows.Forms.SendKeys]::SendWait('{ESC}'); Pump 1000
  Shot '4-closed'
  $form.Close()

  # The settings button of the panel, near its top right corner.
  [Windows.Forms.SendKeys]::SendWait('^+v'); Pump 2000
  $area = [Windows.Forms.Screen]::PrimaryScreen.WorkingArea
  [void] [Native.User32]::SetCursorPos($area.Right - 41, $area.Bottom - 303); Pump 300
  [Native.User32]::mouse_event(2, 0, 0, 0, [UIntPtr]::Zero); Pump 60
  [Native.User32]::mouse_event(4, 0, 0, 0, [UIntPtr]::Zero); Pump 6000
  Shot '5-settings-button'
  # The light grey behind the settings; a page that did not load is white. The
  # taskbar has nearly the same grey, so it is left out.
  $page = Pixels '5-settings-button' 245 245 245 $area.Bottom
  Write-Host "settings page drawn: $page"
  if ($page -lt 3500) { throw 'the settings page is blank' }
  Set-Clipboard 'SAU KHI MỞ CÀI ĐẶT'
  Until 'still recording with settings open' { Items | Where-Object { $_.text -eq 'SAU KHI MỞ CÀI ĐẶT' } }

  # Starting it again opens the settings of the running app.
  Start-Process $Exe; Pump 6000
  Shot '6-settings-again'
  if ($app.HasExited) { throw "app exited: $($app.ExitCode)" }

  # A real incognito tab: skipped by default, recorded once turned on.
  function CopyIncognito($text) {
    $page = Join-Path $env:TEMP 'incognito.html'
    Set-Content $page "<meta charset=utf-8><body style='height:900px'>$text"
    $chromeData = Join-Path $env:TEMP "chrome-$(Get-Random)"
    $exe = "$env:ProgramFiles\Google\Chrome\Application\chrome.exe"
    Start-Process $exe '--incognito', '--no-first-run', '--no-default-browser-check', '--window-position=0,0', '--window-size=900,650', "--user-data-dir=$chromeData", "file:///$($page.Replace('\', '/'))"
    Pump 7000
    [void] [Native.User32]::SetCursorPos(450, 450); Pump 200
    [Native.User32]::mouse_event(2, 0, 0, 0, [UIntPtr]::Zero); Pump 60
    [Native.User32]::mouse_event(4, 0, 0, 0, [UIntPtr]::Zero); Pump 500
    [Windows.Forms.SendKeys]::SendWait('^a'); Pump 300
    [Windows.Forms.SendKeys]::SendWait('^c'); Pump 2500
    Shot "7-incognito-$text"
    $copied = [Windows.Forms.Clipboard]::GetText().Trim()
    $marked = [Windows.Forms.Clipboard]::GetDataObject().GetFormats() -contains 'CanIncludeInClipboardHistory'
    Write-Host "incognito copy: '$copied', marked: $marked"
    if ($copied -ne $text -or -not $marked) { throw 'the test did not copy from an incognito tab' }
    Get-Process chrome -ErrorAction SilentlyContinue | Stop-Process -Force; Pump 1000
  }
  CopyIncognito 'ANDANH1'
  if (Items | Where-Object { $_.text -like '*ANDANH1*' }) { throw 'recorded an incognito copy although that is off' }
  Write-Host 'ok: incognito copy skipped by default'

  Stop-Process -Id $app.Id -Force; Pump 1500
  $file = Join-Path $data 'settings.json'
  $saved = Get-Content -Raw $file | ConvertFrom-Json
  $saved | Add-Member -Force recordIncognito $true
  $saved | ConvertTo-Json -Depth 9 | Set-Content $file
  $log = Join-Path $shots 'app2.log'
  $app = Start-Process $Exe -PassThru -RedirectStandardError $log
  Until 'app is watching again' { Select-String -Quiet -SimpleMatch 'watching the clipboard' $log }
  Pump 3000
  CopyIncognito 'ANDANH2'
  Until 'incognito copy recorded when turned on' { Items | Where-Object { $_.text -like '*ANDANH2*' } }
} finally {
  if (-not $app.HasExited) { Stop-Process -Id $app.Id -Force }
}
