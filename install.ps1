#Requires -Version 5.1
<#
.SYNOPSIS
    WorkBuddy 工具箱安装脚本（Windows）。

.DESCRIPTION
    默认行为：安装完成后立即注册并启动登录自启计划任务（面板服务 + 后台守护），下次登录 Windows 也会自动运行；
    如不想开启开机自启，可显式加 -NoAutostart。卸载（-Uninstall）会移除上述计划任务。

    仓库有两种用法，用的是同一份代码：
      standalone  独立工具：把工具箱复制到 %LOCALAPPDATA%\WorkBuddyToolbox，用浏览器打开面板或直接跑命令行（默认）。
      plugin      WorkBuddy 插件：把插件文件复制到 WorkBuddy 的本地插件市场目录，重启客户端后在插件页安装 / 启用。
      both        两者都装。

.PARAMETER Mode
    安装形态：standalone（默认）/ plugin / both。

.PARAMETER TargetDir
    独立工具的安装目录，默认 %LOCALAPPDATA%\WorkBuddyToolbox。

.PARAMETER Autostart
    兼容旧参数：注册两个登录自启的计划任务。自 v1.6.1 起默认就会注册并启动开机自启，无需显式传此参数。

.PARAMETER NoAutostart
    显式关闭「默认开启开机自启」，本次安装不注册/不启动自启计划任务（后续仍可在面板 设置 -> 通用 -> 开机自启 开启）。

.PARAMETER StartUI
    安装后额外打开浏览器面板（面板服务本身会随开机自启任务立即在后台启动）。

.PARAMETER Uninstall
    卸载所选形态：停止相关进程、移除上面两个计划任务、删除安装目录。
    账号数据（%USERPROFILE%\.workbuddy\toolbox）保留不动。

.PARAMETER TaskPrefix
    计划任务名前缀，默认 WorkBuddyToolbox。

.PARAMETER Port
    面板服务端口，默认 8765（-Autostart / -StartUI 时使用）。

.PARAMETER PluginDir
    插件安装目录，默认 %USERPROFILE%\.workbuddy\plugins\marketplaces\workbuddy-plugins-local\workbuddy-toolbox。

.EXAMPLE
    .\install.ps1                       （默认安装并开启开机自启）
    .\install.ps1 -StartUI              （默认开启自启，并自动打开浏览器面板）
    .\install.ps1 -NoAutostart          （本次不开启开机自启）
    .\install.ps1 -Mode plugin
    .\install.ps1 -Mode both -StartUI
    .\install.ps1 -Uninstall
#>
[CmdletBinding()]
param(
    [ValidateSet('standalone', 'plugin', 'both')]
    [string]$Mode = 'standalone',

    [string]$TargetDir = '',

    [switch]$Autostart,

    [switch]$NoAutostart,

    [switch]$StartUI,

    [switch]$Uninstall,

    [string]$TaskPrefix = 'WorkBuddyToolbox',

    [int]$Port = 8765,

    [string]$PluginDir = ''
)

$ErrorActionPreference = 'Stop'
# 自 v1.6.1 起：安装默认开启开机自启（-Autostart 保留向后兼容；只有显式传 -NoAutostart 才不开启）
$EnableAutostart = [bool]($Autostart -or (-not $NoAutostart))

# ---------------------------------------------------------------------------
# 路径与开关
# ---------------------------------------------------------------------------
$RepoRoot = $PSScriptRoot
$SkillFolderName = 'workbuddy-toolbox'
$SrcSkillDir = Join-Path $RepoRoot "skills\$SkillFolderName"
$SrcMain = Join-Path $SrcSkillDir 'scripts\wb_toolbox.py'

if (-not (Test-Path -LiteralPath $SrcMain)) {
    throw "找不到 $SrcMain。请在克隆下来的仓库根目录运行 install.ps1。"
}

if ([string]::IsNullOrWhiteSpace($TargetDir)) {
    $TargetDir = Join-Path $env:LOCALAPPDATA 'WorkBuddyToolbox'
}
$TargetDir = [System.IO.Path]::GetFullPath($TargetDir)

$PluginMarketDir = Join-Path $env:USERPROFILE '.workbuddy\plugins\marketplaces\workbuddy-plugins-local'
if ([string]::IsNullOrWhiteSpace($PluginDir)) {
    $PluginDest = Join-Path $PluginMarketDir $SkillFolderName
} else {
    $PluginDest = $PluginDir
}
$PluginDest = [System.IO.Path]::GetFullPath($PluginDest)
$PluginMarketDir = Split-Path -Parent $PluginDest

$WantStandalone = ($Mode -eq 'standalone' -or $Mode -eq 'both')
$WantPlugin = ($Mode -eq 'plugin' -or $Mode -eq 'both')

function Write-Step([string]$Message) { Write-Host "==> $Message" -ForegroundColor Cyan }
function Write-Note([string]$Message) { Write-Host "    $Message" }

function Test-SamePath([string]$A, [string]$B) {
    if (-not $A -or -not $B) { return $false }
    $fa = [System.IO.Path]::GetFullPath($A).TrimEnd('\')
    $fb = [System.IO.Path]::GetFullPath($B).TrimEnd('\')
    return ($fa -ieq $fb)
}

function Copy-Dir {
    param([string]$From, [string]$To, [switch]$Clean)
    # robocopy 的退出码 0-7 都算成功，8 及以上才是失败
    $roboArgs = @($From, $To, '/E', '/NFL', '/NDL', '/NJH', '/NJS', '/NP', '/R:1', '/W:1', '/XD', '__pycache__', '/XF', '*.pyc', '*.pyo')
    if ($Clean) { $roboArgs += '/PURGE' }
    & robocopy @roboArgs | Out-Null
    $code = $LASTEXITCODE
    $global:LASTEXITCODE = 0
    if ($code -ge 8) { throw "复制失败：$From -> $To（robocopy 退出码 $code）" }
}

function Test-PythonExe {
    param([string]$Exe)
    if (-not $Exe) { return $false }
    if (-not (Test-Path -LiteralPath $Exe -PathType Leaf)) { return $false }
    try {
        $out = & $Exe -c "import sys; print('%d.%d' % sys.version_info[:2])" 2>$null
        if ($LASTEXITCODE -ne 0 -or -not $out) { return $false }
        $text = ($out | Select-Object -First 1).ToString().Trim()
        $ver = [version]'0.0'
        if (-not [version]::TryParse($text, [ref]$ver)) { return $false }
        return ($ver -ge [version]'3.8')
    } catch {
        return $false
    }
}

function Find-Python {
    $candidates = New-Object System.Collections.Generic.List[string]

    foreach ($name in @('python', 'python3')) {
        $cmd = Get-Command $name -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($cmd -and $cmd.Source -and ($cmd.Source -notmatch '\\Microsoft\\WindowsApps\\')) {
            $candidates.Add($cmd.Source)
        }
    }
    $launcher = Get-Command 'py' -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($launcher -and $launcher.Source) {
        try {
            $exe = & $launcher.Source -3 -c "import sys; print(sys.executable)" 2>$null | Select-Object -First 1
            if ($exe) { $candidates.Add($exe.Trim()) }
        } catch { }
    }
    $patterns = @(
        (Join-Path $env:LOCALAPPDATA 'Programs\Python\Python3*\python.exe'),
        (Join-Path $env:ProgramFiles 'Python3*\python.exe'),
        'C:\Python3*\python.exe',
        (Join-Path $env:USERPROFILE 'anaconda3\python.exe'),
        (Join-Path $env:USERPROFILE 'miniconda3\python.exe'),
        (Join-Path $env:USERPROFILE '.workbuddy\binaries\python\versions\*\python.exe')
    )
    foreach ($pattern in $patterns) {
        Get-ChildItem -Path $pattern -ErrorAction SilentlyContinue |
            Sort-Object FullName -Descending |
            ForEach-Object { $candidates.Add($_.FullName) }
    }
    foreach ($exe in $candidates) {
        if (Test-PythonExe $exe) { return $exe }
    }
    return $null
}

function Register-LogonTask {
    param([string]$Name, [string]$Exe, [string]$ArgLine, [string]$Description)
    $action = New-ScheduledTaskAction -Execute $Exe -Argument $ArgLine
    $trigger = New-ScheduledTaskTrigger -AtLogOn -User "$env:USERDOMAIN\$env:USERNAME"
    $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -MultipleInstances IgnoreNew -ExecutionTimeLimit ([TimeSpan]::Zero)
    Register-ScheduledTask -TaskName $Name -Action $action -Trigger $trigger -Settings $settings -Description $Description -Force | Out-Null
}

function Stop-ToolboxProcesses {
    param([string]$ScriptPath)
    $count = 0
    try {
        $procs = Get-CimInstance Win32_Process -Filter "Name = 'pythonw.exe' OR Name = 'python.exe'" -ErrorAction SilentlyContinue
        foreach ($p in $procs) {
            if ($p.CommandLine -and $p.CommandLine.IndexOf($ScriptPath, [System.StringComparison]::OrdinalIgnoreCase) -ge 0) {
                Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue
                $count++
            }
        }
    } catch { }
    return $count
}

# ---------------------------------------------------------------------------
# 卸载
# ---------------------------------------------------------------------------
if ($Uninstall) {
    $removed = @()

    foreach ($suffix in @('Web', 'Daemon')) {
        $taskName = "$TaskPrefix-$suffix"
        $task = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
        if ($task) {
            Stop-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
            Unregister-ScheduledTask -TaskName $taskName -Confirm:$false
            $removed += "计划任务 $taskName"
        }
    }

    if ($WantStandalone -and (Test-Path -LiteralPath $TargetDir)) {
        $targetMain = Join-Path $TargetDir 'scripts\wb_toolbox.py'
        if (-not (Test-Path -LiteralPath $targetMain)) {
            Write-Host "跳过删除 ${TargetDir}：它看起来不是工具箱的安装目录（没有 scripts\wb_toolbox.py）。" -ForegroundColor Yellow
        } elseif (Test-SamePath $TargetDir $RepoRoot) {
            Write-Host "跳过删除 ${TargetDir}：这就是当前仓库目录。" -ForegroundColor Yellow
        } else {
            $n = Stop-ToolboxProcesses -ScriptPath $targetMain
            if ($n -gt 0) { $removed += "进程 $n 个" }
            Remove-Item -LiteralPath $TargetDir -Recurse -Force
            $removed += "目录 $TargetDir"
        }
    }

    if ($WantPlugin -and (Test-Path -LiteralPath $PluginDest)) {
        if (Test-SamePath $PluginDest $RepoRoot) {
            Write-Host "插件目录就是当前仓库目录，未删除：$PluginDest" -ForegroundColor Yellow
            Write-Host '请在 WorkBuddy 客户端里移除插件，或手动删除该目录。'
        } else {
            $pluginMainToStop = Join-Path $PluginDest 'skills\workbuddy-toolbox\scripts\wb_toolbox.py'
            $stoppedN = Stop-ToolboxProcesses -ScriptPath $pluginMainToStop
            if ($stoppedN -gt 0) { $removed += "插件服务进程 $stoppedN 个" }

            # 同步清理 installed_plugins.json / marketplace.json 中指向被删插件目录的引用，避免留下悬空安装记录
            $pluginsRootDir = Split-Path -Parent (Split-Path -Parent $PluginMarketDir)
            $ipPath = Join-Path $pluginsRootDir 'installed_plugins.json'
            if (Test-Path -LiteralPath $ipPath) {
                try {
                    $ipObj = Get-Content -LiteralPath $ipPath -Raw -Encoding UTF8 | ConvertFrom-Json
                    $key = 'workbuddy-toolbox@workbuddy-plugins-local'
                    if ($ipObj.plugins -and $ipObj.plugins.PSObject.Properties[$key]) {
                        $entries = @($ipObj.plugins.$key)
                        $keep = @($entries | Where-Object {
                            $p = $_.installPath
                            if (-not $p) { return $true }
                            $pf = [System.IO.Path]::GetFullPath($p)
                            return ($pf -ne $PluginDest -and -not $pf.StartsWith($PluginDest + '\', [System.StringComparison]::OrdinalIgnoreCase))
                        })
                        if ($keep.Count -eq 0) {
                            $ipObj.plugins.PSObject.Properties.Remove($key)
                        } else {
                            $ipObj.plugins.$key = $keep
                        }
                        $ipObj | ConvertTo-Json -Depth 10 | Set-Content -LiteralPath $ipPath -Encoding UTF8
                        $removed += 'installed_plugins.json 引用'
                    }
                } catch {
                    Write-Host "清理 installed_plugins.json 失败（已跳过）：$($_.Exception.Message)" -ForegroundColor Yellow
                }
            }
            $mkPath = Join-Path $PluginMarketDir '.codebuddy-plugin\marketplace.json'
            if (Test-Path -LiteralPath $mkPath) {
                try {
                    $mkObj = Get-Content -LiteralPath $mkPath -Raw -Encoding UTF8 | ConvertFrom-Json
                    if ($mkObj.plugins) {
                        $mkKeep = @($mkObj.plugins | Where-Object {
                            -not ($_.name -eq $SkillFolderName -and $_.source -match ('^\./' + [regex]::Escape($SkillFolderName) + '$'))
                        })
                        if ($mkKeep.Count -ne @($mkObj.plugins).Count) {
                            $mkObj.plugins = $mkKeep
                            $mkObj | ConvertTo-Json -Depth 10 | Set-Content -LiteralPath $mkPath -Encoding UTF8
                            $removed += 'marketplace.json 引用'
                        }
                    }
                } catch {
                    Write-Host "清理 marketplace.json 失败（已跳过）：$($_.Exception.Message)" -ForegroundColor Yellow
                }
            }

            Remove-Item -LiteralPath $PluginDest -Recurse -Force
            $removed += "插件目录 $PluginDest"
        }
    }

    if ($removed.Count -eq 0) {
        Write-Host '没有找到需要卸载的内容。'
    } else {
        Write-Host ('已卸载：' + ($removed -join '；'))
    }
    Write-Host '账号快照、备份与日志仍保留在 %USERPROFILE%\.workbuddy\toolbox，如不再需要请手动删除。'
    return
}

# ---------------------------------------------------------------------------
# Python
# ---------------------------------------------------------------------------
$pythonExe = $null
if ($WantStandalone -or $EnableAutostart -or $StartUI) {
    $pythonExe = Find-Python
    if (-not $pythonExe) {
        throw '没有找到 Python 3.8 及以上版本。请先安装 Python 3（https://www.python.org/downloads/ ，安装时勾选 Add python.exe to PATH），再重新运行本脚本。'
    }
    Write-Step "使用 Python：$pythonExe"
}

# ---------------------------------------------------------------------------
# 独立工具
# ---------------------------------------------------------------------------
$standaloneScript = $null
if ($WantStandalone) {
    Write-Step "安装独立工具到 $TargetDir"
    if (Test-SamePath $TargetDir $RepoRoot) {
        throw "安装目录不能是仓库目录本身：$TargetDir"
    }
    if ((Test-Path -LiteralPath $TargetDir) -and -not (Test-Path -LiteralPath (Join-Path $TargetDir 'scripts\wb_toolbox.py'))) {
        $existing = @(Get-ChildItem -LiteralPath $TargetDir -Force -ErrorAction SilentlyContinue)
        if ($existing.Count -gt 0) {
            throw "目标目录已存在且不是工具箱的安装目录：$TargetDir。请换一个 -TargetDir，或先清空该目录。"
        }
    }
    New-Item -ItemType Directory -Force -Path $TargetDir | Out-Null
    Copy-Dir -From $SrcSkillDir -To $TargetDir -Clean
    $standaloneScript = Join-Path $TargetDir 'scripts\wb_toolbox.py'
    Write-Note '已复制：scripts / web / references / SKILL.md'
}

# ---------------------------------------------------------------------------
# WorkBuddy 插件
# ---------------------------------------------------------------------------
$pluginScript = $null
if ($WantPlugin) {
    Write-Step "安装 WorkBuddy 插件到 $PluginDest"
    if (Test-SamePath $PluginDest $RepoRoot) {
        Write-Note '仓库已经在插件目录里，无需复制。'
    } else {
        New-Item -ItemType Directory -Force -Path $PluginDest | Out-Null
        Copy-Dir -From (Join-Path $RepoRoot '.codebuddy-plugin') -To (Join-Path $PluginDest '.codebuddy-plugin') -Clean
        if (Test-Path -LiteralPath (Join-Path $RepoRoot 'ai.workbuddy')) {
            Copy-Dir -From (Join-Path $RepoRoot 'ai.workbuddy') -To (Join-Path $PluginDest 'ai.workbuddy') -Clean
        }
        Copy-Dir -From (Join-Path $RepoRoot 'skills') -To (Join-Path $PluginDest 'skills') -Clean
        if (Test-Path -LiteralPath (Join-Path $RepoRoot 'agents')) {
            Copy-Dir -From (Join-Path $RepoRoot 'agents') -To (Join-Path $PluginDest 'agents') -Clean
        }
        foreach ($f in @('README.md', 'LICENSE', 'install.ps1')) {
            $src = Join-Path $RepoRoot $f
            if (Test-Path -LiteralPath $src) { Copy-Item -LiteralPath $src -Destination (Join-Path $PluginDest $f) -Force }
        }
        Write-Note '已复制：.codebuddy-plugin / ai.workbuddy / skills / agents / README.md / LICENSE / install.ps1'
    }

    # 本地插件市场清单：客户端扫描目录后会自动生成，没有时先写一份
    $manifestPath = Join-Path $PluginMarketDir '.codebuddy-plugin\marketplace.json'
    if (-not (Test-Path -LiteralPath $manifestPath)) {
        $pluginJson = Get-Content -LiteralPath (Join-Path $PluginDest '.codebuddy-plugin\plugin.json') -Raw -Encoding UTF8 | ConvertFrom-Json
        $manifest = [ordered]@{
            name        = 'workbuddy-plugins-local'
            description = 'workbuddy-plugins-local marketplace (auto-generated)'
            plugins     = @(
                [ordered]@{
                    name        = [string]$pluginJson.name
                    source      = './workbuddy-toolbox'
                    description = [string]$pluginJson.description
                    version     = [string]$pluginJson.version
                }
            )
        }
        New-Item -ItemType Directory -Force -Path (Split-Path -Parent $manifestPath) | Out-Null
        $json = $manifest | ConvertTo-Json -Depth 6
        [System.IO.File]::WriteAllText($manifestPath, $json, (New-Object System.Text.UTF8Encoding($false)))
        Write-Note "已写入本地插件市场清单：$manifestPath"
    }
    $pluginScript = Join-Path $PluginDest 'skills\workbuddy-toolbox\scripts\wb_toolbox.py'
}

# ---------------------------------------------------------------------------
# 登录自启
# ---------------------------------------------------------------------------
if ($EnableAutostart -and -not $Uninstall) {
    $scriptForTasks = $standaloneScript
    if (-not $scriptForTasks) { $scriptForTasks = $pluginScript }
    $pythonwExe = Join-Path (Split-Path -Parent $pythonExe) 'pythonw.exe'
    if (-not (Test-Path -LiteralPath $pythonwExe)) { $pythonwExe = $pythonExe }

    $webTask = "$TaskPrefix-Web"
    $daemonTask = "$TaskPrefix-Daemon"
    $webArgs = "`"$scriptForTasks`" serve --port $Port --quiet"
    $daemonArgs = "`"$scriptForTasks`" daemon --silent --delay 45"

    Write-Step '注册登录自启计划任务'
    Register-LogonTask -Name $webTask -Exe $pythonwExe -ArgLine $webArgs -Description 'WorkBuddy 工具箱：登录后启动本地面板服务'
    Write-Note "$webTask -> $pythonwExe $webArgs"
    Register-LogonTask -Name $daemonTask -Exe $pythonwExe -ArgLine $daemonArgs -Description 'WorkBuddy 工具箱：登录后自动签到、派猫猫并定时领取，以及自动接力的定时检查'
    Write-Note "$daemonTask -> $pythonwExe $daemonArgs"

    try {
        Start-ScheduledTask -TaskName $webTask -ErrorAction Stop
        Start-ScheduledTask -TaskName $daemonTask -ErrorAction Stop
        Write-Note '任务已立即启动（以后每次登录 Windows 会自动运行）。'
    } catch {
        Write-Note "计划任务已注册，但立即启动失败（$($_.Exception.Message)）；下次登录 Windows 时会自动运行。"
    }
}

# ---------------------------------------------------------------------------
# 启动面板
# ---------------------------------------------------------------------------
if ($StartUI) {
    $scriptForUI = $standaloneScript
    if (-not $scriptForUI) { $scriptForUI = $pluginScript }
    if (-not $scriptForUI) { throw '找不到可启动的脚本。' }
    Write-Step '启动面板'
    if ($EnableAutostart -and $TaskPrefix -eq 'WorkBuddyToolbox') {
        # 开机自启任务已经把面板服务在后台拉起了，先等 /api/health 就绪再打开浏览器，避免打开过早白屏或拒绝连接
        $ready = $false
        for ($i = 0; $i -lt 20; $i++) {
            try {
                $null = Invoke-WebRequest -Uri "http://127.0.0.1:$Port/api/health" -UseBasicParsing -TimeoutSec 2 -ErrorAction Stop
                $ready = $true
                break
            } catch {
                Start-Sleep -Milliseconds 750
            }
        }
        if (-not $ready) {
            Write-Note "面板服务尚未在限定时间内就绪，仍将尝试打开浏览器（如未加载请稍后刷新）。" -ForegroundColor Yellow
        }
        try {
            Start-Process "http://127.0.0.1:$Port/" -ErrorAction Stop
            Write-Note "已在默认浏览器打开面板：http://127.0.0.1:$Port/（服务由计划任务托管运行）"
            $StartUI = $false
        } catch {
            Write-Note "自动打开浏览器失败（$($_.Exception.Message)），请手动访问 http://127.0.0.1:$Port/"
            $StartUI = $false
        }
    }
    $out = & $pythonExe $scriptForUI ui start --port $Port --open 2>&1 | Out-String
    try {
        $obj = $out | ConvertFrom-Json
        if ($obj.ok -and $obj.url) {
            Write-Note "面板地址：$($obj.url)"
        } else {
            Write-Host $out.Trim() -ForegroundColor Yellow
        }
    } catch {
        Write-Host $out.Trim() -ForegroundColor Yellow
    }
}

# ---------------------------------------------------------------------------
# 收尾
# ---------------------------------------------------------------------------
Write-Host ''
Write-Host '完成。' -ForegroundColor Green
if ($WantStandalone) {
    Write-Host "独立工具已装到：$TargetDir"
    Write-Host "  打开面板：& `"$pythonExe`" `"$standaloneScript`" ui start --port $Port --open"
    Write-Host "  命令行  ：& `"$pythonExe`" `"$standaloneScript`" status"
}
if ($WantPlugin) {
    Write-Host "插件已放到：$PluginDest"
    Write-Host '  接下来：重启 WorkBuddy -> 在插件页安装 / 启用「WorkBuddy 工具箱」-> 对话里说「打开工具箱面板」'
    Write-Host '  如果插件页里看不到：在插件页把它添加为本地插件目录（选上面那个目录的上一级 workbuddy-plugins-local）'
}
if ($EnableAutostart) {
    Write-Host '开机自启已默认开启：面板服务与后台守护已立即启动，之后每次登录 Windows 也会自动运行。'
    Write-Host '如需关闭：打开面板左下角 设置 -> 通用 -> 开机自启，或重跑 install.ps1 时加 -NoAutostart。'
} else {
    Write-Host '本次按 -NoAutostart 未开启开机自启；之后可在面板 设置 -> 通用 -> 开机自启 一键开启。'
}