#Requires -Version 7
# 默认构建回环联测包。个人试用包使用独立签名，不下载工具、不连接设备。
param([switch]$Preview, [string]$Sdk = $env:ANDROID_HOME)

$ErrorActionPreference = 'Stop'
if (!$Sdk -or !$env:JAVA_HOME) {
    throw '请指定 Android SDK 和 JAVA_HOME。'
}
$tools = Join-Path $Sdk 'build-tools/35.0.0'
$platform = Join-Path $Sdk 'platforms/android-35/android.jar'
$jdk = Join-Path $env:JAVA_HOME 'bin'
$secrets = Join-Path $PSScriptRoot 'secrets'
$output = [IO.Path]::GetFullPath("$PSScriptRoot/../../output/android")
$name = if ($Preview) { 'LycanSync-Android-preview' } else { 'LycanSync-chat-lab' }
$apk = Join-Path $output "$name.apk"
$work = Join-Path $output ([guid]::NewGuid().ToString('N'))

function Invoke-BuildTool {
    $program, $parameters = $args
    & $program @parameters
    if ($LASTEXITCODE) { throw "$program 执行失败，退出码 $LASTEXITCODE" }
}

Push-Location $PSScriptRoot
try {
    New-Item -ItemType Directory -Path "$work/classes", "$work/dex", "$work/res/drawable-nodpi" | Out-Null
    Copy-Item -LiteralPath '../../services/api/src/main/resources/qq-site/site-icon.png' -Destination "$work/res/drawable-nodpi/lycansync.png"
    Copy-Item -LiteralPath src/main/res/mipmap-anydpi-v26 -Destination "$work/res" -Recurse
    $manifest = [xml](Get-Content -Raw src/main/AndroidManifest.xml)
    $flags = @()
    $version = '0.1.0-preview'
    if (!$Preview) {
        $manifest.manifest.package = 'com.lycansync.chat.lab'
        $app = $manifest.manifest.application
        $app.label = 'LycanSync 群聊联测'
        $null = $app.SetAttribute('networkSecurityConfig', 'http://schemas.android.com/apk/res/android', '@xml/network_security_config')
        Copy-Item -LiteralPath src/lab/res/xml -Destination "$work/res" -Recurse
        $flags = @('--debug-mode')
        $version = '0.1.0-lab'
    }
    $manifest.Save("$work/AndroidManifest.xml")
    Invoke-BuildTool npm.cmd --prefix ../web run build:android-chat
    Invoke-BuildTool "$tools/aapt2.exe" compile --dir "$work/res" -o "$work/res.zip"
    Invoke-BuildTool "$tools/aapt2.exe" link --manifest "$work/AndroidManifest.xml" -I $platform @flags `
        --version-code 1 --version-name $version -o "$work/base.apk" "$work/res.zip"
    $sources = Get-ChildItem src/main/java -Recurse -File -Filter '*.java'
    Invoke-BuildTool "$jdk/javac.exe" --release 8 -encoding UTF-8 -cp $platform -d "$work/classes" @($sources.FullName)
    Invoke-BuildTool "$jdk/jar.exe" cf "$work/chat.jar" -C "$work/classes" .
    Invoke-BuildTool "$tools/d8.bat" --min-api 26 --lib $platform --output "$work/dex" "$work/chat.jar"

    # Windows 的 aapt2 -A 会把嵌套目录写成反斜杠，AssetManager 找不到脚本和样式。
    Copy-Item -LiteralPath "$output/web" -Destination "$work/assets" -Recurse
    Invoke-BuildTool "$jdk/jar.exe" uf "$work/base.apk" -C "$work/dex" classes.dex -C $work assets
    Invoke-BuildTool "$tools/zipalign.exe" -f 4 "$work/base.apk" "$work/aligned.apk"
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
        --v4-signing-enabled false --out "$work/signed.apk" "$work/aligned.apk"
    Invoke-BuildTool "$tools/apksigner.bat" verify --verbose "$work/signed.apk"
    Copy-Item -LiteralPath "$work/signed.apk" -Destination $apk
    $digest = Get-FileHash -LiteralPath $apk -Algorithm SHA256
    Set-Content -LiteralPath "$apk.sha256" -Value "$($digest.Hash)  $(Split-Path $apk -Leaf)" -Encoding ascii
    $digest
} finally {
    Pop-Location
    $folder = Get-Item -LiteralPath $work -ErrorAction SilentlyContinue
    if ($folder -and $folder.Parent.FullName -eq $output -and !$folder.LinkType -and
        !($folder.Parent.LinkType) -and !(Get-ChildItem -LiteralPath $work -Recurse -Force -Attributes ReparsePoint)) {
        Remove-Item -LiteralPath $work -Recurse -Force
    }
}
