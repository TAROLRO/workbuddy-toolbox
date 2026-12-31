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

if (-not $Uninstall -and -not (Test-Path -LiteralPath $SrcMain)) {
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
    if ([string]::IsNullOrWhiteSpace($ScriptPath)) { return 0 }
    try {
        $procs = @(Get-CimInstance Win32_Process -Filter "Name = 'pythonw.exe' OR Name = 'python.exe'" -ErrorAction SilentlyContinue)
        foreach ($p in $procs) {
            if ($null -ne $p -and $p.CommandLine -and $p.CommandLine.IndexOf($ScriptPath, [System.StringComparison]::OrdinalIgnoreCase) -ge 0) {
                Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue
                $count++
            }
        }
    } catch {
        Write-Host "查询或停止工具箱进程时跳过部分项（$($_.Exception.Message)）。" -ForegroundColor Yellow
    }
    return $count
}

function Write-JsonNoBomAtomic {
    param([Parameter(Mandatory = $true)][string]$Path, [Parameter(Mandatory = $true)]$Data)
    $dir = Split-Path -Parent $Path
    if ($dir -and -not (Test-Path -LiteralPath $dir)) {
        New-Item -ItemType Directory -Force -Path $dir | Out-Null
    }
    $json = $Data | ConvertTo-Json -Depth 32
    $tmp = "$Path.tmp-$PID"
    try {
        [System.IO.File]::WriteAllText($tmp, $json, (New-Object System.Text.UTF8Encoding($false)))
        Move-Item -LiteralPath $tmp -Destination $Path -Force
    } finally {
        if (Test-Path -LiteralPath $tmp) {
            Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue
        }
    }
}

# 纯校验函数：只判断目录是否为可安全卸载的工具箱目录，绝不执行任何删除操作。
function Test-SafeToolboxUninstallDir {
    param(
        [Parameter(Mandatory = $true)][string]$Path,
        [Parameter(Mandatory = $true)][ValidateSet('plugin', 'standalone')][string]$Kind
    )
    if ([string]::IsNullOrWhiteSpace($Path)) {
        Write-Host '拒绝删除：目标路径为空。' -ForegroundColor Yellow
        return $false
    }
    if (-not (Test-Path -LiteralPath $Path -PathType Container)) {
        Write-Host "拒绝删除：目标目录不存在或不是目录：$Path" -ForegroundColor Yellow
        return $false
    }
    try {
        $full = [System.IO.Path]::GetFullPath($Path).TrimEnd('\')
    } catch {
        Write-Host "拒绝删除：路径无法规范化（$Path）。" -ForegroundColor Yellow
        return $false
    }

    # a) 盘符根目录、用户配置目录与系统目录一律拒绝
    if ($full.Length -le 3 -or $full -match '^[A-Za-z]:$') {
        Write-Host "拒绝删除盘符根目录：$full" -ForegroundColor Yellow
        return $false
    }
    $protectedPaths = @($env:USERPROFILE, $env:APPDATA, $env:LOCALAPPDATA, $env:windir, $env:ProgramData)
    foreach ($prot in $protectedPaths) {
        if (-not [string]::IsNullOrWhiteSpace($prot)) {
            try {
                $protFull = [System.IO.Path]::GetFullPath($prot).TrimEnd('\')
                if ($full -ieq $protFull) {
                    Write-Host "拒绝删除受保护系统/用户目录：$full" -ForegroundColor Yellow
                    return $false
                }
            } catch { }
        }
    }

    # b) 不能是 $RepoRoot / $PSScriptRoot / $PWD 本身或它们的祖先目录
    $targetWithSep = $full + '\'
    $basePaths = @($RepoRoot, $PSScriptRoot, $PWD.Path)
    foreach ($b in $basePaths) {
        if ([string]::IsNullOrWhiteSpace($b)) { continue }
        try {
            $bFull = [System.IO.Path]::GetFullPath($b).TrimEnd('\')
        } catch { continue }
        $bWithSep = $bFull + '\'
        if ($bWithSep.StartsWith($targetWithSep, [System.StringComparison]::OrdinalIgnoreCase)) {
            Write-Host "拒绝删除仓库/脚本/当前工作目录本身或其上级目录：$full（基准：$bFull）" -ForegroundColor Yellow
            return $false
        }
    }

    # c) 身份标记校验：必须确实是 workbuddy-toolbox 的安装目录
    if ($Kind -eq 'plugin') {
        $marker = Join-Path $full '.codebuddy-plugin\plugin.json'
        if (-not (Test-Path -LiteralPath $marker -PathType Leaf)) {
            Write-Host "目录内未找到 workbuddy-toolbox 插件标识文件，为避免误删已跳过删除该目录：$full" -ForegroundColor Yellow
            return $false
        }
        try {
            $pj = Get-Content -LiteralPath $marker -Raw -Encoding UTF8 | ConvertFrom-Json -ErrorAction Stop
        } catch {
            Write-Host "目录内未找到 workbuddy-toolbox 插件标识文件（plugin.json 解析失败），为避免误删已跳过删除该目录：$full" -ForegroundColor Yellow
            return $false
        }
        if ($null -eq $pj -or $pj.name -ne 'workbuddy-toolbox') {
            Write-Host "目录内未找到 workbuddy-toolbox 插件标识文件（name 不是 workbuddy-toolbox），为避免误删已跳过删除该目录：$full" -ForegroundColor Yellow
            return $false
        }
    } else {
        $marker = Join-Path $full 'scripts\wb_toolbox.py'
        if (-not (Test-Path -LiteralPath $marker -PathType Leaf)) {
            Write-Host "跳过删除 ${full}：它看起来不是工具箱的安装目录（没有 scripts\wb_toolbox.py）。" -ForegroundColor Yellow
            return $false
        }
        try {
            $head = (Get-Content -LiteralPath $marker -TotalCount 200 -Encoding UTF8) -join "`n"
            if ($head.IndexOf('WorkBuddy', [System.StringComparison]::OrdinalIgnoreCase) -lt 0 -and
                $head.IndexOf('wb_toolbox', [System.StringComparison]::OrdinalIgnoreCase) -lt 0) {
                Write-Host "跳过删除 ${full}：scripts\wb_toolbox.py 内容不含工具箱标识，为避免误删已跳过。" -ForegroundColor Yellow
                return $false
            }
        } catch {
            Write-Host "读取 ${marker} 失败，为避免误删已跳过：$($_.Exception.Message)" -ForegroundColor Yellow
            return $false
        }
    }
    return $true
}

# ---------------------------------------------------------------------------
# 卸载
# ---------------------------------------------------------------------------
if ($Uninstall) {
    $removed = @()
    $skippedUnsafe = @()

    foreach ($suffix in @('Web', 'Daemon')) {
        $taskName = "$TaskPrefix-$suffix"
        $task = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
        if ($task) {
            Stop-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
            Unregister-ScheduledTask -TaskName $taskName -Confirm:$false -ErrorAction SilentlyContinue
            $removed += "计划任务 $taskName"
        }
    }

    if ($WantStandalone -and (Test-Path -LiteralPath $TargetDir)) {
        $targetMain = Join-Path $TargetDir 'scripts\wb_toolbox.py'
        if (Test-SamePath $TargetDir $RepoRoot) {
            Write-Host "跳过删除 ${TargetDir}：这就是当前仓库目录。" -ForegroundColor Yellow
            $skippedUnsafe += "${TargetDir}（仓库目录）"
        } elseif (-not (Test-SafeToolboxUninstallDir -Path $TargetDir -Kind 'standalone')) {
            $skippedUnsafe += "${TargetDir}（安全保护未通过）"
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
            $skippedUnsafe += "${PluginDest}（仓库目录）"
        } elseif (-not (Test-SafeToolboxUninstallDir -Path $PluginDest -Kind 'plugin')) {
            $skippedUnsafe += "${PluginDest}（安全保护未通过）"
        } else {
            $pluginMainToStop = Join-Path $PluginDest 'skills\workbuddy-toolbox\scripts\wb_toolbox.py'
            $stoppedN = Stop-ToolboxProcesses -ScriptPath $pluginMainToStop
            if ($stoppedN -gt 0) { $removed += "插件服务进程 $stoppedN 个" }

            # 同步清理 installed_plugins.json / marketplace.json 中指向被删插件目录的引用（仅清理指向该目录的记录）
            $pluginsRootDir = Split-Path -Parent (Split-Path -Parent $PluginMarketDir)
            $ipPath = Join-Path $pluginsRootDir 'installed_plugins.json'
            if (Test-Path -LiteralPath $ipPath) {
                try {
                    $ipObj = Get-Content -LiteralPath $ipPath -Raw -Encoding UTF8 | ConvertFrom-Json -ErrorAction Stop
                    $key = 'workbuddy-toolbox@workbuddy-plugins-local'
                    if ($ipObj.plugins -and $ipObj.plugins.PSObject.Properties[$key]) {
                        $entries = @($ipObj.plugins.$key)
                        $keep = @($entries | Where-Object {
                            $p = $_.installPath
                            if (-not $p) { return $true }
                            $pf = [System.IO.Path]::GetFullPath($p)
                            return ($pf -ne $PluginDest -and -not $pf.StartsWith($PluginDest + '\', [System.StringComparison]::OrdinalIgnoreCase))
                        })
                        if ($keep.Count -ne $entries.Count) {
                            Copy-Item -LiteralPath $ipPath -Destination "$ipPath.bak-uninstall" -Force -ErrorAction SilentlyContinue
                            if ($keep.Count -eq 0) {
                                $ipObj.plugins.PSObject.Properties.Remove($key)
                            } else {
                                $ipObj.plugins.$key = $keep
                            }
                            Write-JsonNoBomAtomic -Path $ipPath -Data $ipObj
                            $removed += 'installed_plugins.json 引用'
                        }
                    }
                } catch {
                    Write-Host "清理 installed_plugins.json 失败（已跳过）：$($_.Exception.Message)" -ForegroundColor Yellow
                }
            }
            $mkPath = Join-Path $PluginMarketDir '.codebuddy-plugin\marketplace.json'
            if (Test-Path -LiteralPath $mkPath) {
                try {
                    $mkObj = Get-Content -LiteralPath $mkPath -Raw -Encoding UTF8 | ConvertFrom-Json -ErrorAction Stop
                    if ($mkObj.plugins) {
                        $pluginLeaf = Split-Path -Leaf $PluginDest
                        $srcPattern = '^\./' + [regex]::Escape($pluginLeaf) + '$'
                        $mkKeep = @($mkObj.plugins | Where-Object {
                            -not ($_.name -eq $SkillFolderName -and $_.source -match $srcPattern)
                        })
                        if ($mkKeep.Count -ne @($mkObj.plugins).Count) {
                            Copy-Item -LiteralPath $mkPath -Destination "$mkPath.bak-uninstall" -Force -ErrorAction SilentlyContinue
                            $mkObj.plugins = $mkKeep
                            Write-JsonNoBomAtomic -Path $mkPath -Data $mkObj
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
    if ($skippedUnsafe.Count -gt 0) {
        Write-Host ('未删除目录（安全保护未通过或跳过）：' + ($skippedUnsafe -join '；')) -ForegroundColor Yellow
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

    # 本地插件市场清单：按实际插件目录名写 source（无 BOM 原子写入），已存在时幂等更新本插件条目
    $manifestPath = Join-Path $PluginMarketDir '.codebuddy-plugin\marketplace.json'
    $pluginJson = Get-Content -LiteralPath (Join-Path $PluginDest '.codebuddy-plugin\plugin.json') -Raw -Encoding UTF8 | ConvertFrom-Json
    $pluginLeaf = Split-Path -Leaf $PluginDest
    $relSource = './' + $pluginLeaf
    if (-not (Test-Path -LiteralPath $manifestPath)) {
        $manifest = [ordered]@{
            name        = 'workbuddy-plugins-local'
            description = 'workbuddy-plugins-local marketplace (auto-generated)'
            plugins     = @(
                [ordered]@{
                    name        = [string]$pluginJson.name
                    source      = $relSource
                    description = [string]$pluginJson.description
                    version     = [string]$pluginJson.version
                }
            )
        }
        New-Item -ItemType Directory -Force -Path (Split-Path -Parent $manifestPath) | Out-Null
        Write-JsonNoBomAtomic -Path $manifestPath -Data $manifest
        Write-Note "已写入本地插件市场清单：$manifestPath"
    } else {
        try {
            $mkExisting = Get-Content -LiteralPath $manifestPath -Raw -Encoding UTF8 | ConvertFrom-Json -ErrorAction Stop
            if ($null -eq $mkExisting -or -not $mkExisting.PSObject.Properties['plugins'] -or $null -eq $mkExisting.plugins) {
                Write-Host "跳过更新 marketplace.json：现有清单缺少 plugins 字段，不强行覆盖：$manifestPath" -ForegroundColor Yellow
            } else {
                $mkList = @($mkExisting.plugins)
                $targetItem = $null
                foreach ($it in $mkList) {
                    if ($null -ne $it -and ($it.name -eq $pluginJson.name -or $it.name -eq $SkillFolderName)) {
                        $targetItem = $it
                        break
                    }
                }
                if ($null -eq $targetItem) {
                    $targetItem = [pscustomobject][ordered]@{
                        name        = [string]$pluginJson.name
                        source      = $relSource
                        description = [string]$pluginJson.description
                        version     = [string]$pluginJson.version
                    }
                    $mkExisting.plugins = @($mkList + $targetItem)
                } else {
                    $targetItem | Add-Member -MemberType NoteProperty -Name source -Value $relSource -Force
                    $targetItem | Add-Member -MemberType NoteProperty -Name version -Value ([string]$pluginJson.version) -Force
                    $targetItem | Add-Member -MemberType NoteProperty -Name name -Value ([string]$pluginJson.name) -Force
                }
                Write-JsonNoBomAtomic -Path $manifestPath -Data $mkExisting
                Write-Note "已更新本地插件市场清单：$manifestPath（source=$relSource）"
            }
        } catch {
            Write-Host "跳过更新 marketplace.json（解析或结构异常，未覆盖原文件）：$($_.Exception.Message)" -ForegroundColor Yellow
        }
    }
    $pluginScript = Join-Path $PluginDest 'skills\workbuddy-toolbox\scripts\wb_toolbox.py'
}

# ---------------------------------------------------------------------------
# 登录自启
# ---------------------------------------------------------------------------
$taskRegistered = $false
$taskStarted = $false
$taskStartFailed = $false
$noAutostartDisabled = $false
if ($EnableAutostart) {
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
    $taskRegistered = $true

    try {
        Start-ScheduledTask -TaskName $webTask -ErrorAction Stop
        Start-ScheduledTask -TaskName $daemonTask -ErrorAction Stop
        $taskStarted = $true
        Write-Note '任务已立即启动（以后每次登录 Windows 会自动运行）。'
    } catch {
        $taskStartFailed = $true
        Write-Note "计划任务已注册，但立即启动失败（$($_.Exception.Message)）；下次登录 Windows 时会自动运行。" -ForegroundColor Yellow
    }
} elseif ($NoAutostart) {
    # -NoAutostart：本次不注册自启，同时禁用已存在的同名开机自启任务（不杀当前正在运行的进程）
    foreach ($suffix in @('Web', 'Daemon')) {
        $taskName = "$TaskPrefix-$suffix"
        try {
            $existingTask = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
            if ($existingTask) {
                Disable-ScheduledTask -TaskName $taskName -ErrorAction Stop | Out-Null
                $noAutostartDisabled = $true
            }
        } catch {
            Write-Host "未能禁用已有计划任务 $taskName，请在任务计划程序手动禁用（$($_.Exception.Message)）" -ForegroundColor Yellow
        }
    }
}

# ---------------------------------------------------------------------------
# 启动面板
# ---------------------------------------------------------------------------
$failedStart = $false
$skipUiStart = $false
if ($StartUI) {
    $scriptForUI = $standaloneScript
    if (-not $scriptForUI) { $scriptForUI = $pluginScript }
    if (-not $scriptForUI) { throw '找不到可启动的脚本。' }
    Write-Step '启动面板'
    if ($EnableAutostart -and $TaskPrefix -eq 'WorkBuddyToolbox' -and $taskStarted) {
        # 开机自启任务已启动，先等 /api/health 就绪；只有健康检查通过才跳过下面的 ui start 兜底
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
        if ($ready) {
            try {
                Start-Process "http://127.0.0.1:$Port/" -ErrorAction Stop
                Write-Note "已在默认浏览器打开面板：http://127.0.0.1:$Port/（服务由计划任务托管运行）"
            } catch {
                Write-Note "自动打开浏览器失败（$($_.Exception.Message)），请手动访问 http://127.0.0.1:$Port/"
            }
            $skipUiStart = $true
        } else {
            Write-Host '计划任务面板服务未在限定时间内就绪，改用 ui start 兜底启动面板。' -ForegroundColor Yellow
        }
    }
    if (-not $skipUiStart) {
        $out = ''
        $uiExit = -1
        $oldEap = $ErrorActionPreference
        try {
            # PS 5.1 在 $ErrorActionPreference='Stop' 下会把原生命令 stderr 包装成 NativeCommandError 抛出，局部降为 Continue 并检查退出码
            $ErrorActionPreference = 'Continue'
            $out = & $pythonExe $scriptForUI ui start --port $Port --open 2>&1 | Out-String
            $uiExit = $LASTEXITCODE
        } catch {
            $out = "$out`n$($_.Exception.Message)"
            if ($LASTEXITCODE -ne 0) { $uiExit = $LASTEXITCODE } else { $uiExit = 1 }
        } finally {
            $ErrorActionPreference = $oldEap
        }
        $obj = $null
        try {
            if (-not [string]::IsNullOrWhiteSpace($out)) { $obj = $out | ConvertFrom-Json -ErrorAction Stop }
        } catch {
            $obj = $null
        }
        if ($uiExit -eq 0 -and $null -ne $obj -and $obj.ok -eq $true) {
            if ($obj.url) {
                Write-Note "面板地址：$($obj.url)"
            } else {
                Write-Note '面板服务已启动。'
            }
        } else {
            $summaryOut = if ($out) { $out.Trim() } else { '' }
            if ($summaryOut.Length -gt 500) { $summaryOut = $summaryOut.Substring(0, 500) }
            Write-Host "面板启动失败（ui start 退出码 $uiExit）：$summaryOut" -ForegroundColor Red
            $failedStart = $true
        }
    }
}

# ---------------------------------------------------------------------------
# 收尾
# ---------------------------------------------------------------------------
if ($failedStart -or ($taskRegistered -and $taskStartFailed -and $StartUI)) {
    Write-Host '' -ForegroundColor Red
    Write-Host '安装未完成：面板服务未能成功启动（请查看上方启动错误详情）。' -ForegroundColor Red
    throw '面板启动失败，安装脚本以非零退出码结束。'
}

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
if ($EnableAutostart -and $taskStarted) {
    Write-Host '开机自启已默认开启：面板服务与后台守护已立即启动，之后每次登录 Windows 也会自动运行。'
    Write-Host '如需关闭：打开面板左下角 设置 -> 通用 -> 开机自启，或重跑 install.ps1 时加 -NoAutostart。'
} elseif ($EnableAutostart -and $taskRegistered -and $taskStartFailed) {
    Write-Host '开机自启计划任务已注册，但未能自动立即启动；可稍后手动运行 wb_toolbox.py ui start，或注销/重启后由计划任务拉起。' -ForegroundColor Yellow
} elseif ($noAutostartDisabled) {
    Write-Host '已按 -NoAutostart 禁用现有开机自启任务（本次不新建）；之后可在面板 设置 -> 通用 -> 开机自启 重新开启。'
} else {
    Write-Host '本次按 -NoAutostart 未开启开机自启；之后可在面板 设置 -> 通用 -> 开机自启 一键开启。'
}