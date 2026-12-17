#Requires -Version 7
# 默认离线构建回环联测包。只有显式指定 -ResolveDependencies 时才让 Gradle 联网补齐依赖。
param(
    [switch]$Preview,
    [switch]$ResolveDependencies,
    [string]$Sdk = $env:ANDROID_HOME,
    [string]$GradleHome = $env:GRADLE_HOME
)

$ErrorActionPreference = 'Stop'
if (!$Sdk -or !$env:JAVA_HOME) {
    throw '请指定 Android SDK 和 JAVA_HOME。'
}
$gradle = if ($GradleHome) { Join-Path $GradleHome 'bin/gradle.bat' } else { (Get-Command gradle.bat).Source }
$tools = Join-Path $Sdk 'build-tools/35.0.0'
$jdk = Join-Path $env:JAVA_HOME 'bin'
$secrets = Join-Path $PSScriptRoot 'secrets'
$output = [IO.Path]::GetFullPath("$PSScriptRoot/../../output/android")
$flavor = if ($Preview) { 'preview' } else { 'lab' }
$name = "LycanSync-Android-$flavor"
$apk = Join-Path $output "$name.apk"
$work = Join-Path $output ([guid]::NewGuid().ToString('N'))

function Invoke-BuildTool {
    $program, $parameters = $args
    & $program @parameters
    if ($LASTEXITCODE) { throw "$program 执行失败，退出码 $LASTEXITCODE" }
}

$environment = @{
    ANDROID_HOME = $Sdk
    ANDROID_USER_HOME = "$output/user"
    GRADLE_USER_HOME = "$output/gradle"
    TEMP = "$output/tmp"
    TMP = "$output/tmp"
    JAVA_TOOL_OPTIONS = "$env:JAVA_TOOL_OPTIONS `"-Djava.io.tmpdir=$output/tmp`" `"-Duser.home=$output/user`""
}
$original = @{}
Push-Location $PSScriptRoot
try {
    New-Item -ItemType Directory -Force -Path $work, "$output/tmp", "$output/user", "$output/res/drawable-nodpi" | Out-Null
    foreach ($key in $environment.Keys) {
        $original[$key] = [Environment]::GetEnvironmentVariable($key)
        [Environment]::SetEnvironmentVariable($key, $environment[$key])
    }
    Copy-Item -LiteralPath '../../services/api/src/main/resources/qq-site/site-icon.png' -Destination "$output/res/drawable-nodpi/lycansync.png"
    Invoke-BuildTool npm.cmd --prefix ../web run build:android-chat
    $flags = @('--no-daemon', '--max-workers', '4', '--project-cache-dir', "$output/project-cache")
    if (!$ResolveDependencies) { $flags += '--offline' }
    $task = if ($Preview) { 'assemblePreviewRelease' } else { 'assembleLabRelease' }
    Invoke-BuildTool $gradle @flags $task
    $unsigned = "$output/build/outputs/apk/$flavor/release/LycanSync-$flavor-release-unsigned.apk"
    New-Item -ItemType Directory -Path $secrets -Force | Out-Null
    if ($Preview) {
        $key = "$secrets/preview.p12"
        $password = "$secrets/preview.pass"
        if (!(Test-Path -LiteralPath $key)) {
            if (Test-Path -LiteralPath $password) { throw '试用签名不完整，请先恢复原签名文件。' }
            $bytes = [byte[]]::new(32)
            [Security.Cryptography.RandomNumberGenerator]::Fill($bytes)
            Set-Content -LiteralPath "$work/preview.pass" -Value ([Convert]::ToBase64String($bytes)) -Encoding ascii
            Invoke-BuildTool "$jdk/keytool.exe" -genkeypair -keystore "$work/preview.p12" -keyalg RSA -keysize 2048 -validity 10000 `
                -alias preview '-storepass:file' "$work/preview.pass" -dname 'CN=LycanSync Android Preview'
            Move-Item -LiteralPath "$work/preview.p12", "$work/preview.pass" -Destination $secrets
        }
        $keyPass = "file:$password"
    } else {
        $key = "$secrets/debug.keystore"
        if (!(Test-Path -LiteralPath $key)) {
            Invoke-BuildTool "$jdk/keytool.exe" -genkeypair -keystore $key -keyalg RSA -keysize 2048 -validity 10000 `
                -alias androiddebugkey -storepass android -keypass android -dname 'CN=Android Debug,O=Android,C=US'
        }
        $keyPass = 'pass:android'
    }
    Invoke-BuildTool "$tools/apksigner.bat" sign --ks $key --ks-pass $keyPass `
        --v4-signing-enabled false --out "$work/signed.apk" $unsigned
    Invoke-BuildTool "$tools/apksigner.bat" verify --verbose "$work/signed.apk"
    Copy-Item -LiteralPath "$work/signed.apk" -Destination $apk
    $digest = Get-FileHash -LiteralPath $apk -Algorithm SHA256
    Set-Content -LiteralPath "$apk.sha256" -Value "$($digest.Hash)  $(Split-Path $apk -Leaf)" -Encoding ascii
    $digest
} finally {
    foreach ($key in $original.Keys) { [Environment]::SetEnvironmentVariable($key, $original[$key]) }
    Pop-Location
    $folder = Get-Item -LiteralPath $work -ErrorAction SilentlyContinue
    if ($folder -and $folder.Parent.FullName -eq $output -and !$folder.LinkType -and
        !($folder.Parent.LinkType) -and !(Get-ChildItem -LiteralPath $work -Recurse -Force -Attributes ReparsePoint)) {
        Remove-Item -LiteralPath $work -Recurse -Force
    }
}
