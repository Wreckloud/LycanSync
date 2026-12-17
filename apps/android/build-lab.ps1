#Requires -Version 7
# 仅构建本地群聊联测包。使用 Android SDK 和 JDK，不下载工具，不连接设备。
param([string]$Sdk = $env:ANDROID_HOME)

$ErrorActionPreference = 'Stop'
if (!$Sdk -or !$env:JAVA_HOME) {
    throw '请指定 Android SDK 和 JAVA_HOME。'
}
$tools = Join-Path $Sdk 'build-tools/35.0.0'
$platform = Join-Path $Sdk 'platforms/android-35/android.jar'
$jdk = Join-Path $env:JAVA_HOME 'bin'
$key = Join-Path $PSScriptRoot 'secrets/debug.keystore'
$output = [IO.Path]::GetFullPath("$PSScriptRoot/../../output/android")
$apk = Join-Path $output 'LycanSync-chat-lab.apk'
$work = Join-Path $output ([guid]::NewGuid().ToString('N'))

function Invoke-BuildTool {
    $program, $parameters = $args
    & $program @parameters
    if ($LASTEXITCODE) { throw "$program 执行失败，退出码 $LASTEXITCODE" }
}

Push-Location $PSScriptRoot
try {
    New-Item -ItemType Directory -Path "$work/classes", "$work/dex" | Out-Null
    Invoke-BuildTool npm.cmd --prefix ../web run build:android-chat
    Invoke-BuildTool "$tools/aapt2.exe" compile --dir src/main/res -o "$work/res.zip"
    Invoke-BuildTool "$tools/aapt2.exe" link --manifest src/main/AndroidManifest.xml -I $platform --debug-mode `
        --version-code 1 --version-name 0.1.0-lab -o "$work/base.apk" "$work/res.zip"
    $sources = Get-ChildItem src/main/java -Recurse -File -Filter '*.java'
    Invoke-BuildTool "$jdk/javac.exe" --release 8 -encoding UTF-8 -cp $platform -d "$work/classes" @($sources.FullName)
    Invoke-BuildTool "$jdk/jar.exe" cf "$work/chat.jar" -C "$work/classes" .
    Invoke-BuildTool "$tools/d8.bat" --min-api 26 --lib $platform --output "$work/dex" "$work/chat.jar"

    # Windows 的 aapt2 -A 会把嵌套目录写成反斜杠，AssetManager 找不到脚本和样式。
    Copy-Item -LiteralPath "$output/web" -Destination "$work/assets" -Recurse
    Invoke-BuildTool "$jdk/jar.exe" uf "$work/base.apk" -C "$work/dex" classes.dex -C $work assets
    Invoke-BuildTool "$tools/zipalign.exe" -f 4 "$work/base.apk" "$work/aligned.apk"
    if (!(Test-Path -LiteralPath $key)) {
        New-Item -ItemType Directory -Path "$PSScriptRoot/secrets" -Force | Out-Null
        Invoke-BuildTool "$jdk/keytool.exe" -genkeypair -keystore $key -keyalg RSA -keysize 2048 -validity 10000 `
            -alias androiddebugkey -storepass android -keypass android -dname 'CN=Android Debug,O=Android,C=US'
    }
    Invoke-BuildTool "$tools/apksigner.bat" sign --ks $key --ks-pass pass:android --key-pass pass:android `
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
