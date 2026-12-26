# progress-window.ps1 - native Windows window that follows a rebuild of the Delegations panel.
#
# Opened by openProgressWindow() in lib/t3-native.mjs. It only READS the job file and the build log
# (it never touches T3); "Retry" asks lib/t3-native.mjs for another rebuild. All the texts come in
# the JSON given with -Config, already in the interface language: this file stays plain ASCII
# because Windows PowerShell 5.1 misreads UTF-8 scripts without a BOM.
param([Parameter(Mandatory = $true)][string]$Config, [string]$Snapshot = '')

$ErrorActionPreference = 'Stop'
$script:errorLog = [IO.Path]::ChangeExtension($Config, '.log')

function Read-Shared([string]$Path) {
  # Shares delete too: the job file is replaced with a rename while it is being read.
  $share = [IO.FileShare]::ReadWrite -bor [IO.FileShare]::Delete
  $fs = New-Object IO.FileStream($Path, [IO.FileMode]::Open, [IO.FileAccess]::Read, $share)
  try {
    $reader = New-Object IO.StreamReader($fs, [Text.Encoding]::UTF8)
    return $reader.ReadToEnd()
  } finally { $fs.Dispose() }
}

try {
  $cfg = (Read-Shared $Config) | ConvertFrom-Json
  $t = $cfg.texts

  # One window per configuration: the one already open picks up the new job by itself.
  $md5 = [Security.Cryptography.MD5]::Create()
  $id = [BitConverter]::ToString($md5.ComputeHash([Text.Encoding]::UTF8.GetBytes($cfg.job.ToLowerInvariant()))).Replace('-', '')
  $created = $false
  $mutex = New-Object Threading.Mutex($true, "Local\delegations-rebuild-$id", [ref]$created)
  if (-not $created) { exit 0 }

  Add-Type -AssemblyName PresentationFramework, PresentationCore, WindowsBase

  [xml]$xaml = @'
<Window xmlns="http://schemas.microsoft.com/winfx/2006/xaml/presentation"
        xmlns:x="http://schemas.microsoft.com/winfx/2006/xaml"
        Width="820" Height="640" MinWidth="560" MinHeight="460" WindowStartupLocation="CenterScreen"
        Background="#18181B" Foreground="#E4E4E7" FontFamily="Segoe UI" FontSize="13">
  <Window.Resources>
    <Style TargetType="Button">
      <Setter Property="Foreground" Value="#E4E4E7"/>
      <Setter Property="Background" Value="#27272A"/>
      <Setter Property="BorderBrush" Value="#52525B"/>
      <Setter Property="Padding" Value="14,6"/>
      <Setter Property="Margin" Value="8,0,0,0"/>
      <Setter Property="Template">
        <Setter.Value>
          <ControlTemplate TargetType="Button">
            <Border x:Name="b" Background="{TemplateBinding Background}" BorderBrush="{TemplateBinding BorderBrush}"
                    BorderThickness="1" CornerRadius="5" Padding="{TemplateBinding Padding}">
              <ContentPresenter HorizontalAlignment="Center" VerticalAlignment="Center"/>
            </Border>
            <ControlTemplate.Triggers>
              <Trigger Property="IsMouseOver" Value="True"><Setter TargetName="b" Property="Background" Value="#3F3F46"/></Trigger>
              <Trigger Property="IsKeyboardFocused" Value="True"><Setter TargetName="b" Property="BorderBrush" Value="#60A5FA"/></Trigger>
              <Trigger Property="IsEnabled" Value="False"><Setter Property="Opacity" Value="0.5"/></Trigger>
            </ControlTemplate.Triggers>
          </ControlTemplate>
        </Setter.Value>
      </Setter>
    </Style>
  </Window.Resources>
  <Grid Margin="20">
    <Grid.RowDefinitions>
      <RowDefinition Height="Auto"/><RowDefinition Height="Auto"/><RowDefinition Height="Auto"/>
      <RowDefinition Height="Auto"/><RowDefinition Height="*"/><RowDefinition Height="Auto"/>
    </Grid.RowDefinitions>
    <DockPanel Grid.Row="0">
      <TextBlock x:Name="Elapsed" DockPanel.Dock="Right" VerticalAlignment="Center" Foreground="#A1A1AA" FontSize="15"/>
      <TextBlock x:Name="Heading" FontSize="19" FontWeight="SemiBold" TextWrapping="Wrap"/>
    </DockPanel>
    <ProgressBar x:Name="Bar" Grid.Row="1" Height="6" Margin="0,14,0,14" Minimum="0" Maximum="5"
                 Background="#27272A" Foreground="#3B82F6" BorderThickness="0"/>
    <StackPanel x:Name="Steps" Grid.Row="2"/>
    <Border x:Name="ResultBox" Grid.Row="3" Margin="0,12,0,0" Padding="12" CornerRadius="5" BorderThickness="1" Visibility="Collapsed">
      <ScrollViewer MaxHeight="170" VerticalScrollBarVisibility="Auto">
        <TextBlock x:Name="Result" TextWrapping="Wrap"/>
      </ScrollViewer>
    </Border>
    <TextBox x:Name="Log" Grid.Row="4" Margin="0,14,0,14" IsReadOnly="True" FontFamily="Consolas" FontSize="12"
             Background="#0F0F11" Foreground="#D4D4D8" BorderBrush="#3F3F46" Padding="8" TextWrapping="NoWrap"
             VerticalScrollBarVisibility="Auto" HorizontalScrollBarVisibility="Auto"/>
    <DockPanel Grid.Row="5" LastChildFill="False">
      <Button x:Name="Close" DockPanel.Dock="Right"/>
      <Button x:Name="Retry" DockPanel.Dock="Right" Visibility="Collapsed"/>
      <Button x:Name="Copy" DockPanel.Dock="Right"/>
      <Button x:Name="Open" DockPanel.Dock="Right"/>
    </DockPanel>
  </Grid>
</Window>
'@
  $window = [Windows.Markup.XamlReader]::Load((New-Object Xml.XmlNodeReader $xaml))
  $ui = @{}
  foreach ($n in 'Elapsed', 'Heading', 'Bar', 'Steps', 'ResultBox', 'Result', 'Log', 'Close', 'Retry', 'Copy', 'Open') { $ui[$n] = $window.FindName($n) }
  $window.Title = $t.title
  $ui.Close.Content = $t.close
  $ui.Retry.Content = $t.retry
  $ui.Copy.Content = $t.copy
  $ui.Open.Content = $t.openLog
  $brush = New-Object Windows.Media.BrushConverter

  $script:rows = @()
  foreach ($name in $t.steps) {
    $row = New-Object Windows.Controls.TextBlock
    $row.Margin = '0,2,0,2'
    [void]$ui.Steps.Children.Add($row)
    $script:rows += @{ block = $row; name = $name; seconds = $null }
  }

  $script:run = $null       # start of the job being shown: another value = another rebuild
  $script:offset = 0L
  $script:decoder = $null
  $script:partial = ''
  $script:step = 0
  $script:stepStart = $null
  $script:state = ''
  $script:missingPid = 0

  function Reset-View {
    $script:offset = 0L
    $script:decoder = [Text.Encoding]::UTF8.GetDecoder()
    $script:partial = ''
    $script:step = 0
    $script:stepStart = $null
    $script:state = ''
    $script:missingPid = 0
    foreach ($r in $script:rows) { $r.seconds = $null }
    $ui.Log.Clear()
    $ui.ResultBox.Visibility = 'Collapsed'
    $ui.Retry.Visibility = 'Collapsed'
    $ui.Retry.IsEnabled = $true
  }

  function Format-Span([double]$Seconds) {
    $s = [Math]::Max(0, [int][Math]::Floor($Seconds))
    return '{0}:{1:00}' -f [Math]::Floor($s / 60), ($s % 60)
  }

  function Complete-Step {
    if ($script:step -gt 0 -and $script:stepStart) {
      $script:rows[$script:step - 1].seconds = ([DateTime]::UtcNow - $script:stepStart).TotalSeconds
    }
  }

  function Read-NewLog {
    if (-not (Test-Path -LiteralPath $cfg.log)) { return }
    $share = [IO.FileShare]::ReadWrite -bor [IO.FileShare]::Delete
    $fs = New-Object IO.FileStream($cfg.log, [IO.FileMode]::Open, [IO.FileAccess]::Read, $share)
    try {
      if ($fs.Length -lt $script:offset) { $script:offset = 0L; $script:partial = ''; $ui.Log.Clear() }
      $pending = $fs.Length - $script:offset
      if ($pending -le 0) { return }
      $bytes = New-Object byte[] $pending
      [void]$fs.Seek($script:offset, [IO.SeekOrigin]::Begin)
      $read = $fs.Read($bytes, 0, $bytes.Length)
    } finally { $fs.Dispose() }
    $script:offset += $read
    # The decoder keeps a character cut in half between two reads.
    $chars = New-Object char[] ($script:decoder.GetCharCount($bytes, 0, $read))
    [void]$script:decoder.GetChars($bytes, 0, $read, $chars, 0)
    $text = (New-Object string (, $chars)) -replace "$([char]27)\[[0-9;?]*[A-Za-z]", '' -replace "`r`n", "`n" -replace "`r", "`n"

    $whole = $script:partial + $text
    $cut = $whole.LastIndexOf("`n") + 1
    $script:partial = $whole.Substring($cut)
    foreach ($m in [regex]::Matches($whole.Substring(0, $cut), '(?m)^== (\d)/\d ')) {
      $n = [int]$m.Groups[1].Value
      if ($n -ge 1 -and $n -le $script:rows.Count -and $n -ne $script:step) {
        Complete-Step
        $script:step = $n
        $script:stepStart = [DateTime]::UtcNow
      }
    }
    # Follows the end only if the reader has not scrolled up.
    $atEnd = ($ui.Log.VerticalOffset + $ui.Log.ViewportHeight) -ge ($ui.Log.ExtentHeight - 30)
    $ui.Log.AppendText($text.Replace("`n", "`r`n"))
    if ($atEnd) { $ui.Log.ScrollToEnd() }
  }

  function Show-Steps([string]$State) {
    for ($i = 0; $i -lt $script:rows.Count; $i++) {
      $r = $script:rows[$i]
      $n = $i + 1
      $mark = [char]0x25CB; $color = '#71717A'; $time = ''
      if ($State -eq 'ok' -or $n -lt $script:step) { $mark = [char]0x2713; $color = '#4ADE80' }
      elseif ($n -eq $script:step) {
        if ($State -eq 'error') { $mark = [char]0x2717; $color = '#F87171' }
        else { $mark = [char]0x25B6; $color = '#60A5FA' }
      }
      if ($null -ne $r.seconds) { $time = '   ' + (Format-Span $r.seconds) }
      elseif ($n -eq $script:step -and $State -eq 'running') { $time = '   ' + (Format-Span ([DateTime]::UtcNow - $script:stepStart).TotalSeconds) }
      $r.block.Text = "$mark  $n. $($r.name)$time"
      $r.block.Foreground = $brush.ConvertFromString($color)
    }
  }

  function Show-Result([string]$Text, [string]$Border, [string]$Background) {
    $ui.Result.Text = $Text
    $ui.ResultBox.BorderBrush = $brush.ConvertFromString($Border)
    $ui.ResultBox.Background = $brush.ConvertFromString($Background)
    $ui.ResultBox.Visibility = 'Visible'
  }

  function Update-View {
    $job = $null
    try { $job = (Read-Shared $cfg.job) | ConvertFrom-Json } catch { return }  # being replaced: next tick
    if (-not $job) { return }
    if ($job.start -ne $script:run) { $script:run = $job.start; Reset-View }
    try { Read-NewLog } catch [IO.IOException] { }

    $state = [string]$job.status
    $detail = [string]$job.error
    if ($state -eq 'running' -and $job.pid) {
      if (Get-Process -Id $job.pid -ErrorAction SilentlyContinue) { $script:missingPid = 0 }
      else { $script:missingPid++ }
      # A few ticks of margin: the result may be about to be written.
      if ($script:missingPid -ge 4) { $state = 'error'; $detail = $t.interrupted }
    }
    $start = [DateTimeOffset]::Parse($job.start, [Globalization.CultureInfo]::InvariantCulture).UtcDateTime
    $finish = [DateTime]::UtcNow
    if ($job.end) { $finish = [DateTimeOffset]::Parse($job.end, [Globalization.CultureInfo]::InvariantCulture).UtcDateTime }
    if ($state -eq 'running' -or $script:state -ne $state) { $ui.Elapsed.Text = Format-Span ($finish - $start).TotalSeconds }

    if ($state -ne $script:state) {
      $script:state = $state
      if ($state -ne 'running') { Complete-Step }
      $ui.Bar.IsIndeterminate = ($state -eq 'running')
      $version = [string]$job.t3Version
      if ($state -eq 'running') {
        $ui.Heading.Text = $t.running.Replace('{v}', $version)
      } elseif ($state -eq 'ok') {
        $ui.Heading.Text = $t.ok.Replace('{v}', $version)
        $ui.Bar.Value = 5
        $ui.Bar.Foreground = $brush.ConvertFromString('#22C55E')
        $message = [string]$job.message
        if (-not $message) { $message = $t.okText }
        Show-Result $message '#166534' '#0F2417'
        $window.Activate() | Out-Null
      } else {
        $ui.Heading.Text = $t.failed.Replace('{v}', $version)
        $ui.Bar.Value = [Math]::Max(1, $script:step)
        $ui.Bar.Foreground = $brush.ConvertFromString('#EF4444')
        $parts = @([string]$job.hint, $detail)
        if ($script:step -lt 5) { $parts += $t.failedText }  # step 5 is the one that writes the panel
        $parts = $parts | Where-Object { $_ }
        Show-Result ($parts -join "`r`n`r`n") '#991B1B' '#2A1215'
        $ui.Retry.Visibility = 'Visible'
        $ui.Log.ScrollToEnd()
        $window.Activate() | Out-Null
      }
      if ($state -eq 'running') { $ui.Bar.Foreground = $brush.ConvertFromString('#3B82F6') }
    }
    Show-Steps $state
  }

  $ui.Close.Add_Click({ $window.Close() })
  $ui.Open.Add_Click({ if (Test-Path -LiteralPath $cfg.log) { Start-Process notepad.exe -ArgumentList ('"' + $cfg.log + '"') } })
  $ui.Copy.Add_Click({ try { [Windows.Clipboard]::SetText($ui.Result.Text + "`r`n`r`n" + $ui.Log.Text) } catch { } })
  $ui.Retry.Add_Click({
    $ui.Retry.IsEnabled = $false
    $info = New-Object Diagnostics.ProcessStartInfo($cfg.node, ('"' + $cfg.launcher + '" --launch --no-window --dir "' + $cfg.dir + '"'))
    $info.UseShellExecute = $false
    $info.CreateNoWindow = $true
    $info.RedirectStandardError = $true
    $p = [Diagnostics.Process]::Start($info)
    $problem = $p.StandardError.ReadToEnd()
    $p.WaitForExit()
    if ($p.ExitCode -ne 0) {
      Show-Result $problem '#991B1B' '#2A1215'
      $ui.Retry.IsEnabled = $true
    }
  })

  $timer = New-Object Windows.Threading.DispatcherTimer
  $timer.Interval = [TimeSpan]::FromMilliseconds(500)
  $timer.Add_Tick({ try { Update-View } catch { [IO.File]::AppendAllText($script:errorLog, "$(Get-Date -Format s) $_`r`n") } })

  if ($Snapshot) {
    # Tests: saves what the window shows as a PNG and closes it.
    $shot = New-Object Windows.Threading.DispatcherTimer
    $shot.Interval = [TimeSpan]::FromMilliseconds(4000)
    $shot.Add_Tick({
      $shot.Stop()
      $bmp = New-Object Windows.Media.Imaging.RenderTargetBitmap([int]$window.ActualWidth, [int]$window.ActualHeight, 96, 96, [Windows.Media.PixelFormats]::Pbgra32)
      $bmp.Render($window)
      $enc = New-Object Windows.Media.Imaging.PngBitmapEncoder
      $enc.Frames.Add([Windows.Media.Imaging.BitmapFrame]::Create($bmp))
      $out = [IO.File]::Create($Snapshot)
      try { $enc.Save($out) } finally { $out.Dispose() }
      $window.Close()
    })
    $shot.Start()
  }
  $window.Add_ContentRendered({ $window.Topmost = $true; [void]$window.Activate(); $window.Topmost = $false })
  $window.Add_Closed({ $timer.Stop() })
  Reset-View
  $ui.Heading.Text = $t.title
  Update-View
  $timer.Start()
  [void]$window.ShowDialog()
  $mutex.ReleaseMutex()
} catch {
  [IO.File]::AppendAllText($script:errorLog, "$(Get-Date -Format s) $($_ | Out-String)`r`n")
  exit 1
}
