# 一次性初始化沙箱账户（需要管理员权限）：
#   1. 建本地账户 pog_sandbox（随机密码，密码永不过期）
#   2. 给它在项目目录的修改权限，但拒绝读 .env 与凭据文件
#   3. 用 DPAPI（当前用户）加密密码，落盘 data/sandbox-credential.json
# 用法：右键「以管理员身份运行 PowerShell」，执行
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\sandbox-setup.ps1
param(
  [string]$UserName = 'pog_sandbox'
)

$ErrorActionPreference = 'Stop'

$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$principal = New-Object Security.Principal.WindowsPrincipal($identity)
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
  Write-Host '需要管理员权限：请以管理员身份打开 PowerShell 后重新运行。' -ForegroundColor Red
  exit 1
}

$projectRoot = Split-Path -Parent $PSScriptRoot
$credentialPath = Join-Path $projectRoot 'data\sandbox-credential.json'
$tmpDir = Join-Path $projectRoot 'data\sandbox-tmp'
$computer = 'WinNT://' + $env:COMPUTERNAME + ',computer'
$account = $env:COMPUTERNAME + '\' + $UserName

Write-Host "项目目录: $projectRoot"
Write-Host "沙箱账户: $UserName"

# ---- 1. 建账户（已存在则重置密码，保证凭据文件与账户一致）----
$bytes = New-Object byte[] 24
$rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
$rng.GetBytes($bytes)
$rng.Dispose()
$password = ([Convert]::ToBase64String($bytes) -replace '[+/=]', 'x') + 'aA1!'

$host_ = [ADSI]$computer
$existing = $null
try { $existing = $host_.Children.Find($UserName, 'user') } catch { $existing = $null }

if ($existing) {
  Write-Host '账户已存在，重置密码…'
  $existing.SetPassword($password)
  $existing.SetInfo()
} else {
  Write-Host '创建账户…'
  $created = $host_.Create('User', $UserName)
  $created.SetPassword($password)
  $created.SetInfo()
  $created.Put('Description', 'POG command sandbox account (managed by scripts/sandbox-setup.ps1)')
  $created.SetInfo()
}

$accountEntry = $host_.Children.Find($UserName, 'user')
# UF_DONT_EXPIRE_PASSWD = 0x10000
$flags = [int]$accountEntry.UserFlags.Value -bor 0x10000
$accountEntry.Put('UserFlags', $flags)
$accountEntry.SetInfo()

# 确保只在 Users 组里（有本地登录/批处理登录权限，没有管理员权限）
$usersGroup = [ADSI]($computer.Replace(',computer', '/Users,group'))
try {
  $usersGroup.Add('WinNT://' + $env:COMPUTERNAME + '/' + $UserName)
} catch {
  # 已在组里时会报错，忽略
}

# ---- 2. ACL：项目目录可改，.env 与凭据文件拒绝访问 ----
Write-Host '设置目录权限…'
if (-not (Test-Path -LiteralPath $tmpDir)) {
  New-Item -ItemType Directory -Path $tmpDir -Force | Out-Null
}

& icacls.exe $projectRoot /grant "${account}:(OI)(CI)M" | Out-Null
if ($LASTEXITCODE -ne 0) { throw "授予项目目录权限失败（icacls exit=$LASTEXITCODE）" }

$envFile = Join-Path $projectRoot '.env'
if (Test-Path -LiteralPath $envFile) {
  & icacls.exe $envFile /deny "${account}:(F)" | Out-Null
}

# 凭据文件本身不能让沙箱账户读到，否则它就能反过来调用其它身份（写入后再单独收紧权限）
if (-not (Test-Path -LiteralPath (Split-Path -Parent $credentialPath))) {
  New-Item -ItemType Directory -Path (Split-Path -Parent $credentialPath) -Force | Out-Null
}

# ---- 3. DPAPI 加密密码（只有当前用户能解开）----
$secure = ConvertTo-SecureString -String $password -AsPlainText -Force
$cipher = ConvertFrom-SecureString -SecureString $secure

$payload = [ordered]@{
  user      = $UserName
  password  = $cipher
  createdAt = (Get-Date).ToString('o')
  note      = 'DPAPI CurrentUser 加密，只能由运行本项目的 Windows 账户解开'
} | ConvertTo-Json -Depth 3

$utf8 = New-Object System.Text.UTF8Encoding($false)
[System.IO.File]::WriteAllText($credentialPath, $payload, $utf8)

# 收紧凭据文件权限：只留当前账户，显式拒绝沙箱账户
& icacls.exe $credentialPath /inheritance:r /grant "${env:USERNAME}:(F)" /deny "${account}:(F)" | Out-Null

Write-Host ''
Write-Host '完成：' -ForegroundColor Green
Write-Host "  账户        $account"
Write-Host "  凭据文件    $credentialPath"
Write-Host "  临时目录    $tmpDir"
Write-Host ''
Write-Host '现在重启项目即可生效；SANDBOX_MODE 在 .env 里配置（account / local / off）。'
