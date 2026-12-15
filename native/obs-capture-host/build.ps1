param([switch]$Offline, [switch]$BuildTestWindows)
$ErrorActionPreference = 'Stop'
# npm 可能继承另一版 PowerShell 的模块路径，固定使用当前宿主自带的哈希与 JSON 命令。
Import-Module (Join-Path $PSHOME 'Modules/Microsoft.PowerShell.Utility/Microsoft.PowerShell.Utility.psd1')
if ([Environment]::OSVersion.Platform -ne [PlatformID]::Win32NT -or -not [Environment]::Is64BitProcess) {
    throw 'OBS 宿主构建仅支持 Windows x64 PowerShell。'
}
$projectRoot = (Resolve-Path (Join-Path $PSScriptRoot '../..')).Path
$cacheDirectory = Join-Path $projectRoot 'release/build-cache/obs-32.2.2'
$downloadDirectory = Join-Path $cacheDirectory 'downloads'
$preparedDirectory = Join-Path $cacheDirectory 'prepared'
New-Item -ItemType Directory -Force -Path $downloadDirectory | Out-Null

$vswhere = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio/Installer/vswhere.exe'
if (-not (Test-Path -LiteralPath $vswhere)) { throw '需要已有的 Visual Studio C++ Build Tools；本脚本不会安装系统组件。' }
$visualStudio = & $vswhere -latest -products '*' -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -format json | ConvertFrom-Json
if ($LASTEXITCODE -ne 0 -or -not $visualStudio) { throw '未找到已有的 x64 C++ Build Tools。' }
$visualStudio = @($visualStudio)[0]
$toolsVersion = (Get-Content (Join-Path $visualStudio.installationPath 'VC/Auxiliary/Build/Microsoft.VCToolsVersion.default.txt') -Raw).Trim()
$toolsDirectory = Join-Path $visualStudio.installationPath "VC/Tools/MSVC/$toolsVersion/bin/Hostx64/x64"
$dumpbin = Join-Path $toolsDirectory 'dumpbin.exe'
$librarian = Join-Path $toolsDirectory 'lib.exe'
$cmake = Join-Path $visualStudio.installationPath 'Common7/IDE/CommonExtensions/Microsoft/CMake/CMake/bin/cmake.exe'
foreach ($tool in @($dumpbin, $librarian, $cmake)) {
    if (-not (Test-Path -LiteralPath $tool)) { throw "缺少已有构建工具：$tool；不会自动安装。" }
}

function Get-VerifiedArchive([string]$Name, [string]$Sha256, [string]$Url = '') {
    $archive = Join-Path $downloadDirectory $Name
    $cached = Test-Path -LiteralPath $archive -PathType Leaf
    if ($cached) {
        if ((Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash -ieq $Sha256) { return $archive }
        if ($Offline) { throw "离线缓存 SHA-256 不匹配：$archive。请联网运行构建脚本以重新下载。" }
    } elseif ($Offline) {
        throw "离线缓存缺少 $archive。"
    }

    $partialArchive = "$archive.download"
    Write-Host "下载固定版本官方文件：$Name"
    if (-not $Url) { $Url = "https://github.com/obsproject/obs-studio/releases/download/32.2.2/$Name" }
    & curl.exe --fail --location --silent --show-error --connect-timeout 20 --max-time 900 --retry 2 --continue-at - --output $partialArchive $Url
    if ($LASTEXITCODE -ne 0) { throw "下载失败：$Name；未完成文件仅留在构建缓存。" }
    if ((Get-FileHash -LiteralPath $partialArchive -Algorithm SHA256).Hash -ine $Sha256) {
        # 校验已失败的完整下载不能作为下次断点续传的起点。
        Remove-Item -LiteralPath $partialArchive
        throw "官方文件 SHA-256 不匹配：$Name；拒绝解压或使用。"
    }
    if ($cached) {
        [IO.File]::Replace($partialArchive, $archive, [NullString]::Value)
    } else {
        Move-Item -LiteralPath $partialArchive -Destination $archive
    }
    return $archive
}

function Build-Obs {
    $sourceHash = 'ec81fb66b03e75ddb3076b576f62679c39262e0e9960cef3e17a40dc5d68e6b4'
    $runtimeHash = '4d6e40e3ab155f56b30de517380566a206d74b63cdf5ad49aa596924768f97e1'
    $sourceArchive = Get-VerifiedArchive 'OBS-Studio-32.2.2-Sources.tar.gz' $sourceHash
    $runtimeArchive = Get-VerifiedArchive 'OBS-Studio-32.2.2-Windows-x64.zip' $runtimeHash
    $sourceDirectory = Join-Path $cacheDirectory 'source'
    $upstreamDirectory = Join-Path $cacheDirectory 'runtime-upstream'
    $gameDepsHash = '6f90e9598fa10cff5ad23cdcfae49b87868c07bf896b02cd464582b4ce2f2ba9'
    # 哈希与版本来自同一份已校验 OBS 源码归档中的 CMakePresets.json。
    $gameDepsArchive = Get-VerifiedArchive 'windows-deps-2026-07-15-x64.zip' $gameDepsHash 'https://github.com/obsproject/obs-deps/releases/download/2026-07-15/windows-deps-2026-07-15-x64.zip'
    $libobsSource = Join-Path $sourceDirectory 'obs-studio-32.2.2-sources/libobs'
    $gameSourceRoot = Join-Path $sourceDirectory 'obs-studio-32.2.2-sources'
    $gameDepsDirectory = Join-Path $cacheDirectory 'game-build-deps'
    $includeDirectory = Join-Path $preparedDirectory 'include'
    $libraryDirectory = Join-Path $preparedDirectory 'lib'
    $binaryDirectory = Join-Path $preparedDirectory 'bin/64bit'
    $pluginDirectory = Join-Path $preparedDirectory 'obs-plugins/64bit'
    $buildDirectory = Join-Path $cacheDirectory 'cmake-build'

    function Initialize-ObsSdk {
        New-Item -ItemType Directory -Force -Path $sourceDirectory, $upstreamDirectory | Out-Null
        # 只解压头文件所在目录及许可证，避免无关 Unix 格式化工具的符号链接。
        & tar.exe -xzf $sourceArchive -C $sourceDirectory 'obs-studio-32.2.2-sources/libobs' 'obs-studio-32.2.2-sources/COPYING'
        if ($LASTEXITCODE -ne 0) { throw '官方源码头文件解压失败。' }
        & tar.exe -xf $runtimeArchive -C $upstreamDirectory
        if ($LASTEXITCODE -ne 0) { throw '官方运行包解压失败。' }
        & tar.exe -xzf $sourceArchive -C $sourceDirectory 'obs-studio-32.2.2-sources/plugins/win-capture' 'obs-studio-32.2.2-sources/plugins/win-wasapi' 'obs-studio-32.2.2-sources/libobs-winrt' 'obs-studio-32.2.2-sources/shared/obs-hook-config' 'obs-studio-32.2.2-sources/shared/obs-inject-library' 'obs-studio-32.2.2-sources/shared/ipc-util' 'obs-studio-32.2.2-sources/shared/file-updater' 'obs-studio-32.2.2-sources/deps/w32-pthreads'
        if ($LASTEXITCODE -ne 0) { throw '游戏插件固定源码解压失败。' }
        & tar.exe -xzf $sourceArchive -C $sourceDirectory 'obs-studio-32.2.2-sources/libobs-d3d11'
        if ($LASTEXITCODE -ne 0) { throw 'DXGI 图形模块固定源码解压失败。' }
        & tar.exe -xzf $sourceArchive -C $sourceDirectory 'obs-studio-32.2.2-sources/plugins/obs-ffmpeg' 'obs-studio-32.2.2-sources/shared/media-playback' 'obs-studio-32.2.2-sources/shared/opts-parser'
        if ($LASTEXITCODE -ne 0) { throw '录像封装模块固定源码解压失败。' }
        New-Item -ItemType Directory -Force -Path $gameDepsDirectory | Out-Null
        & tar.exe -xf $gameDepsArchive -C $gameDepsDirectory 'include/curl' 'include/jansson.h' 'include/jansson_config.h' 'lib/jansson.lib' 'lib/libcurl_imp.lib' 'licenses'
        if ($LASTEXITCODE -ne 0) { throw '游戏插件依赖解压失败。' }
        & tar.exe -xf $gameDepsArchive -C $gameDepsDirectory 'include' 'lib/avcodec.lib' 'lib/avformat.lib' 'lib/avutil.lib' 'lib/avfilter.lib' 'lib/avdevice.lib' 'lib/swscale.lib' 'lib/swresample.lib'
        if ($LASTEXITCODE -ne 0) { throw '录像封装依赖解压失败。' }
        foreach ($patch in $patches) {
            & git -C $projectRoot apply --recount --whitespace=error-all --directory=release/build-cache/obs-32.2.2/source/obs-studio-32.2.2-sources $patch
            if ($LASTEXITCODE -ne 0) { throw "固定 OBS 补丁不适用，拒绝继续构建：$patch" }
        }
        New-Item -ItemType Directory -Force -Path $includeDirectory, $libraryDirectory, $binaryDirectory | Out-Null
        foreach ($header in Get-ChildItem -LiteralPath $libobsSource -File -Recurse | Where-Object { $_.Extension -in @('.h', '.hpp') }) {
            $destination = Join-Path $includeDirectory $header.FullName.Substring($libobsSource.Length + 1)
            New-Item -ItemType Directory -Force -Path (Split-Path $destination -Parent) | Out-Null
            Copy-Item -LiteralPath $header.FullName -Destination $destination -Force
        }
        Copy-Item -LiteralPath (Join-Path $libobsSource 'obsconfig.h.in') -Destination $includeDirectory -Force

        # 仅收集采集和录制需要的官方模块，不携带 OBS 桌面界面或浏览器。
        $runtimeFiles = @('obs.dll', 'libobs-d3d11.dll', 'libobs-winrt.dll', 'avcodec-62.dll', 'avformat-62.dll',
            'avutil-60.dll', 'swscale-9.dll', 'swresample-6.dll', 'w32-pthreads.dll', 'zlib.dll',
            'libx264-164.dll', 'librist.dll', 'srt.dll', 'libcurl.dll', 'avdevice-62.dll', 'avfilter-11.dll',
            'obs-ffmpeg-mux.exe', 'obs-nvenc-test.exe', 'obs-qsv-test.exe')
        foreach ($runtimeFile in $runtimeFiles) {
            Copy-Item -LiteralPath (Join-Path $upstreamDirectory "bin/64bit/$runtimeFile") -Destination $binaryDirectory -Force
        }
        $dataDirectory = Join-Path $preparedDirectory 'data'
        New-Item -ItemType Directory -Force -Path $pluginDirectory, $dataDirectory | Out-Null
        Copy-Item -LiteralPath (Join-Path $upstreamDirectory 'data/libobs') -Destination $dataDirectory -Recurse -Force
        New-Item -ItemType Directory -Force -Path (Join-Path $dataDirectory 'obs-plugins') | Out-Null
        foreach ($module in @('obs-ffmpeg', 'obs-nvenc', 'obs-qsv11', 'obs-text')) {
            Copy-Item -LiteralPath (Join-Path $upstreamDirectory "obs-plugins/64bit/$module.dll") -Destination $pluginDirectory -Force
            Copy-Item -LiteralPath (Join-Path $upstreamDirectory "data/obs-plugins/$module") -Destination (Join-Path $dataDirectory 'obs-plugins') -Recurse -Force
        }
        $captureDataSource = Join-Path $upstreamDirectory 'data/obs-plugins/win-capture'
        foreach ($captureFile in Get-ChildItem -LiteralPath $captureDataSource -File -Recurse | Where-Object { $_.Extension -ne '.pdb' }) {
            $destination = Join-Path $dataDirectory "obs-plugins/win-capture/$($captureFile.FullName.Substring($captureDataSource.Length + 1))"
            New-Item -ItemType Directory -Force -Path (Split-Path $destination -Parent) | Out-Null
            Copy-Item -LiteralPath $captureFile.FullName -Destination $destination -Force
        }
        $audioDataSource = Join-Path $upstreamDirectory 'data/obs-plugins/win-wasapi'
        foreach ($audioFile in Get-ChildItem -LiteralPath $audioDataSource -File -Recurse | Where-Object { $_.Extension -ne '.pdb' }) {
            $destination = Join-Path $dataDirectory "obs-plugins/win-wasapi/$($audioFile.FullName.Substring($audioDataSource.Length + 1))"
            New-Item -ItemType Directory -Force -Path (Split-Path $destination -Parent) | Out-Null
            Copy-Item -LiteralPath $audioFile.FullName -Destination $destination -Force
        }
        $licenseDirectory = Join-Path $preparedDirectory 'licenses'
        New-Item -ItemType Directory -Force -Path $licenseDirectory | Out-Null
        Copy-Item -LiteralPath (Join-Path $sourceDirectory 'obs-studio-32.2.2-sources/COPYING') -Destination (Join-Path $licenseDirectory 'OBS-COPYING.txt') -Force
        $dependencyLicenses = Join-Path $gameDepsDirectory 'licenses'
        foreach ($licenseFile in Get-ChildItem -LiteralPath $dependencyLicenses -File -Recurse) {
            $destination = Join-Path $licenseDirectory "dependencies/$($licenseFile.FullName.Substring($dependencyLicenses.Length + 1))"
            New-Item -ItemType Directory -Force -Path (Split-Path $destination -Parent) | Out-Null
            Copy-Item -LiteralPath $licenseFile.FullName -Destination $destination -Force
        }
        Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'LICENSE.md') -Destination (Join-Path $licenseDirectory 'LycanSync-OBS-LICENSE.md') -Force
        $rnnoiseLicenseDirectory = Join-Path $licenseDirectory 'voice-processing/rnnoise-obs-32.2.2'
        New-Item -ItemType Directory -Force -Path $rnnoiseLicenseDirectory | Out-Null
        Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'audio-processing/rnnoise/COPYING') -Destination (Join-Path $rnnoiseLicenseDirectory 'COPYING') -Force
        Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'audio-processing/rnnoise/NOTICES.txt') -Destination (Join-Path $rnnoiseLicenseDirectory 'NOTICES.txt') -Force

        $obsDll = Join-Path $binaryDirectory 'obs.dll'
        if ((Get-Item -LiteralPath $obsDll).VersionInfo.ProductVersion -cne '32.2.2') { throw '官方 obs.dll 文件版本不匹配。' }
        $exports = & $dumpbin /nologo /exports $obsDll
        if ($LASTEXITCODE -ne 0) { throw '无法读取官方 obs.dll 导出。' }
        $symbols = @($exports | ForEach-Object { if ($_ -match '^\s+\d+\s+[0-9A-F]+\s+[0-9A-F]+\s+(\S+)') { $Matches[1] } })
        if ($symbols.Count -ne 1784) { throw '固定版本 obs.dll 的导出表不符合预期。' }
        $definitionPath = Join-Path $libraryDirectory 'obs.def'
        @('LIBRARY obs.dll', 'EXPORTS') + $symbols | Set-Content -LiteralPath $definitionPath -Encoding ascii
        & $librarian /nologo "/def:$definitionPath" /machine:x64 "/out:$(Join-Path $libraryDirectory 'obs.lib')"
        if ($LASTEXITCODE -ne 0) { throw '真实 DLL 导出生成导入库失败。' }
        $pthreadExports = & $dumpbin /nologo /exports (Join-Path $binaryDirectory 'w32-pthreads.dll')
        if ($LASTEXITCODE -ne 0) { throw '无法读取固定 pthread DLL 导出。' }
        $pthreadSymbols = @($pthreadExports | ForEach-Object { if ($_ -match '^\s+\d+\s+[0-9A-F]+\s+[0-9A-F]+\s+(\S+)') { $Matches[1] } })
        if (-not $pthreadSymbols.Count) { throw '固定 pthread DLL 导出为空。' }
        $pthreadDefinition = Join-Path $libraryDirectory 'w32-pthreads.def'
        @('LIBRARY w32-pthreads.dll', 'EXPORTS') + $pthreadSymbols | Set-Content -LiteralPath $pthreadDefinition -Encoding ascii
        & $librarian /nologo "/def:$pthreadDefinition" /machine:x64 "/out:$(Join-Path $libraryDirectory 'w32-pthreads.lib')"
        if ($LASTEXITCODE -ne 0) { throw 'pthread 导入库生成失败。' }
        Set-Content -LiteralPath (Join-Path $preparedDirectory 'sdk-version.txt') -Value '32.2.2' -Encoding ascii
    }

    $preparationRecord = Join-Path $cacheDirectory 'sdk-inputs.txt'
    $patches = @('bound-game-capture', 'bound-window-capture', 'offline-capture-module', 'game-hook-on-demand',
        'bound-audio-capture', 'dxgi-output-compat', 'encoder-video-mux') | ForEach-Object {
        Join-Path $PSScriptRoot "patches/$_.patch"
    }
    $licenseInputs = @('LICENSE.md', 'audio-processing/rnnoise/COPYING', 'audio-processing/rnnoise/NOTICES.txt') |
        ForEach-Object { Join-Path $PSScriptRoot $_ }
    $preparationInputs = @($sourceHash, $runtimeHash, $gameDepsHash, $visualStudio.installationPath,
        $visualStudio.installationVersion, $toolsVersion) +
        @((Get-FileHash -LiteralPath (@($PSCommandPath) + $patches + $licenseInputs) -Algorithm SHA256).Hash)
    $preparationKey = $preparationInputs -join [Environment]::NewLine
    $requiredSdkFiles = @((Join-Path $preparedDirectory 'sdk-version.txt'), (Join-Path $includeDirectory 'obsconfig.h.in'),
        (Join-Path $libraryDirectory 'obs.lib'), (Join-Path $libraryDirectory 'w32-pthreads.lib'),
        (Join-Path $binaryDirectory 'obs.dll'), (Join-Path $gameSourceRoot 'plugins/win-capture/game-capture.c'),
        (Join-Path $gameDepsDirectory 'include/jansson.h'))
    $missingSdkFile = $requiredSdkFiles | Where-Object { -not (Test-Path -LiteralPath $_ -PathType Leaf) } | Select-Object -First 1
    if (-not $missingSdkFile -and (Test-Path -LiteralPath $preparationRecord -PathType Leaf) -and
        (Get-Content -LiteralPath $preparationRecord -Raw).TrimEnd() -ceq $preparationKey) {
        Write-Host '复用已准备的 OBS SDK，增量构建。'
    } else {
        Write-Host '重新准备 OBS SDK 并清理旧 CMake 输出。'
        $generatedDirectories = @($sourceDirectory, $upstreamDirectory, $gameDepsDirectory, $preparedDirectory, $buildDirectory)
        # 清理范围只限当前项目构建缓存内的生成目录。
        foreach ($directory in $generatedDirectories) {
            if (-not [IO.Path]::GetFullPath($directory).StartsWith(
                "$cacheDirectory\", [StringComparison]::OrdinalIgnoreCase)) {
                throw "拒绝清理 OBS 构建缓存以外的路径：$directory"
            }
            for ($path = $directory; $path -ne $projectRoot; $path = Split-Path $path -Parent) {
                if (Test-Path -LiteralPath $path) {
                    $item = Get-Item -LiteralPath $path -Force
                    if (-not $item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
                        throw "OBS 构建缓存路径不是普通目录：$path"
                    }
                }
            }
        }
        if (Test-Path -LiteralPath $preparationRecord) { Remove-Item -LiteralPath $preparationRecord -Force }
        foreach ($directory in $generatedDirectories) {
            if (Test-Path -LiteralPath $directory) { [IO.Directory]::Delete($directory, $true) }
        }
        Initialize-ObsSdk
        Set-Content -LiteralPath $preparationRecord -Value $preparationKey -Encoding utf8
    }
    # 旧发布清单不能代表本次正在构建的二进制。
    $manifestPath = Join-Path $preparedDirectory 'build-manifest.json'
    if (Test-Path -LiteralPath $manifestPath) { Remove-Item -LiteralPath $manifestPath -Force }

    $voiceTarget = Join-Path $cacheDirectory 'voice-processing-target'
    $voiceManifest = Join-Path $PSScriptRoot 'audio-processing/Cargo.toml'
    # RNNoise 的 C 源码由 Cargo 编译，需要完整的 MSVC 头文件、库和工具环境。
    Import-Module (Join-Path $visualStudio.installationPath 'Common7/Tools/Microsoft.VisualStudio.DevShell.dll')
    Enter-VsDevShell -VsInstallPath $visualStudio.installationPath -SkipAutomaticLocation -DevCmdArguments '-arch=x64 -host_arch=x64' | Out-Null
    $voiceArguments = @('build', '--release', '--locked', '--manifest-path', $voiceManifest, '--target-dir', $voiceTarget)
    $voiceVendor = Join-Path $PSScriptRoot 'audio-processing/vendor'
    if (Test-Path -LiteralPath $voiceVendor) {
        $voiceArguments += @('--config', 'source.crates-io.replace-with="vendored-sources"',
            '--config', ('source.vendored-sources.directory="' + $voiceVendor.Replace('\', '/') + '"'))
    }
    if ($Offline) { $voiceArguments += '--offline' }
    & cargo @voiceArguments
    if ($LASTEXITCODE -ne 0) { throw 'RNNoise / Sonora 静态音频处理库构建失败。' }
    $voiceLibrary = Join-Path $voiceTarget 'release/lycansync_obs_audio_processing.lib'
    # vswhere 的 productLineVersion 是年份，生成器主版本来自 installationVersion。
    $generator = "Visual Studio $($visualStudio.installationVersion.Split('.')[0]) $($visualStudio.catalog.productLineVersion)"
    & $cmake -S $PSScriptRoot -B $buildDirectory -G $generator -A x64 "-DLYCANSYNC_OBS_SDK=$preparedDirectory" "-DCMAKE_RUNTIME_OUTPUT_DIRECTORY_RELEASE=$binaryDirectory" "-DLYCANSYNC_OBS_SOURCE=$gameSourceRoot" "-DLYCANSYNC_OBS_DEPS=$gameDepsDirectory" "-DLYCANSYNC_VOICE_PROCESSING_LIBRARY=$voiceLibrary"
    if ($LASTEXITCODE -ne 0) { throw 'OBS 宿主 CMake 配置失败。' }
    & $cmake --build $buildDirectory --config Release --parallel 2
    if ($LASTEXITCODE -ne 0) { throw 'OBS 宿主构建失败。' }
    if ($BuildTestWindows) {
        & $cmake --build $buildDirectory --config Release --target lycansync-obs-test-windows lycansync-bound-game-target-tests lycansync-bound-audio-target-tests lycansync-screen-audio-pcm-tests lycansync-obs-test-d3d lycansync-game-failure-tests lycansync-window-failure-tests lycansync-gpu-frame-wait-tests lycansync-window-isolation-test --parallel 2
        if ($LASTEXITCODE -ne 0) { throw '测试色块窗口构建失败。' }
        & $cmake --build $buildDirectory --config Release --target lycansync-capture-access-tests --parallel 2
        if ($LASTEXITCODE -ne 0) { throw '采集权限协议测试构建失败。' }
    }
    $gamePlugin = Join-Path $buildDirectory 'game-plugin/win-capture.dll'
    # 开发包只有这一份精确绑定插件，不保留可被默认构建换回的原插件。
    Copy-Item -LiteralPath $gamePlugin -Destination (Join-Path $pluginDirectory 'win-capture.dll') -Force
    $audioPlugin = Join-Path $buildDirectory 'audio-plugin/win-wasapi.dll'
    Copy-Item -LiteralPath $audioPlugin -Destination (Join-Path $pluginDirectory 'win-wasapi.dll') -Force
    $graphicsModule = Join-Path $buildDirectory 'graphics-module/libobs-d3d11.dll'
    Copy-Item -LiteralPath $graphicsModule -Destination (Join-Path $binaryDirectory 'libobs-d3d11.dll') -Force
    $recordingPlugin = Join-Path $buildDirectory 'recording-plugin/obs-ffmpeg.dll'
    Copy-Item -LiteralPath $recordingPlugin -Destination (Join-Path $pluginDirectory 'obs-ffmpeg.dll') -Force

    # 静态检查 DLL 依赖；不加载 OBS、辅助程序或设备。API-set 由 Windows 装载器提供。
    $imports = @()
    $runtimeBinaries = @(Get-ChildItem -LiteralPath $binaryDirectory -File) + @(Get-ChildItem -LiteralPath $pluginDirectory -Filter '*.dll' -File)
    foreach ($binary in $runtimeBinaries) {
        $dependencies = & $dumpbin /nologo /dependents $binary.FullName
        if ($LASTEXITCODE -ne 0) { throw "无法静态检查运行依赖：$($binary.Name)" }
        foreach ($line in $dependencies) {
            if ($line -notmatch '^\s+([^\s]+\.dll)\s*$') { continue }
            $dependency = $Matches[1]
            if ($binary.Name -eq 'win-capture.dll' -and $dependency -match '^(libcurl[^\s]*|winhttp|wininet)\.dll$') {
                throw '固定采集插件不得包含独立在线更新依赖。'
            }
            $provided = Test-Path -LiteralPath (Join-Path $binaryDirectory $dependency)
            $systemProvided = $dependency -match '^(api|ext)-ms-' -or (Test-Path -LiteralPath (Join-Path $env:SystemRoot "System32/$dependency"))
            if (-not $provided -and -not $systemProvided) { throw "运行依赖缺失：$($binary.Name) → $dependency" }
            $imports += [ordered]@{ binary = $binary.Name; dependency = $dependency; provider = $(if ($provided) { 'bundle' } else { 'windows' }) }
        }
    }
    [ordered]@{ obsVersion = '32.2.2'; sourceSha256 = $sourceHash; dependencySha256 = $gameDepsHash;
        patchSha256 = (Get-FileHash -LiteralPath (Join-Path $PSScriptRoot 'patches/bound-game-capture.patch') -Algorithm SHA256).Hash.ToLowerInvariant();
        windowPatchSha256 = (Get-FileHash -LiteralPath (Join-Path $PSScriptRoot 'patches/bound-window-capture.patch') -Algorithm SHA256).Hash.ToLowerInvariant();
        modulePatchSha256 = (Get-FileHash -LiteralPath (Join-Path $PSScriptRoot 'patches/offline-capture-module.patch') -Algorithm SHA256).Hash.ToLowerInvariant();
        gameHookPatchSha256 = (Get-FileHash -LiteralPath (Join-Path $PSScriptRoot 'patches/game-hook-on-demand.patch') -Algorithm SHA256).Hash.ToLowerInvariant();
        binarySha256 = (Get-FileHash -LiteralPath $gamePlugin -Algorithm SHA256).Hash.ToLowerInvariant();
        bytes = (Get-Item -LiteralPath $gamePlugin).Length; importsChecked = $true;
        runtimeExecuted = $false; redistributionReady = $false } | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $buildDirectory 'game-plugin/build-manifest.json') -Encoding utf8
    [ordered]@{ obsVersion = '32.2.2'; sourceSha256 = $sourceHash;
        patchSha256 = (Get-FileHash -LiteralPath (Join-Path $PSScriptRoot 'patches/bound-audio-capture.patch') -Algorithm SHA256).Hash.ToLowerInvariant();
        binarySha256 = (Get-FileHash -LiteralPath $audioPlugin -Algorithm SHA256).Hash.ToLowerInvariant();
        bytes = (Get-Item -LiteralPath $audioPlugin).Length; importsChecked = $true;
        runtimeExecuted = $false; redistributionReady = $false } | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $buildDirectory 'audio-plugin/build-manifest.json') -Encoding utf8
    $files = @(Get-ChildItem -LiteralPath $preparedDirectory -File -Recurse | Where-Object {
        $_.FullName -notmatch '[\\/]include[\\/]|[\\/]lib[\\/]' -and $_.Name -notin @('build-manifest.json', 'sdk-version.txt')
    } | Sort-Object FullName | ForEach-Object {
        [pscustomobject][ordered]@{ path = $_.FullName.Substring($preparedDirectory.Length + 1).Replace('\', '/'); bytes = $_.Length;
            sha256 = (Get-FileHash -LiteralPath $_.FullName -Algorithm SHA256).Hash.ToLowerInvariant() }
    })
    $hostSources = @(Get-ChildItem -LiteralPath $PSScriptRoot -File -Recurse | Where-Object {
        $_.Extension -in @('.cpp', '.hpp', '.c', '.h', '.txt', '.cmake', '.ps1', '.patch', '.rs', '.toml', '.lock')
    } | Sort-Object FullName | ForEach-Object {
        [pscustomobject][ordered]@{ path = $_.FullName.Substring($projectRoot.Length + 1).Replace('\', '/'); bytes = $_.Length;
            sha256 = (Get-FileHash -LiteralPath $_.FullName -Algorithm SHA256).Hash.ToLowerInvariant() }
    })
    $manifest = [ordered]@{ obsVersion = '32.2.2'; architecture = 'x64'; sourceSha256 = $sourceHash; runtimeSha256 = $runtimeHash;
        voiceProcessing = [ordered]@{ name = 'aec3-rnnoise-sonora'; version = 'obs32.2.2+0.2.0'; sampleRate = 48000; channels = 1; chunkFrames = 480; baseDelayFrames = 960; processingDelayFrames = $null };
        sourceUrl = 'https://github.com/obsproject/obs-studio/releases/tag/32.2.2'; sourceArchive = (Split-Path $sourceArchive -Leaf);
        graphicsPatchSha256 = (Get-FileHash -LiteralPath (Join-Path $PSScriptRoot 'patches/dxgi-output-compat.patch') -Algorithm SHA256).Hash.ToLowerInvariant();
        windowPatchSha256 = (Get-FileHash -LiteralPath (Join-Path $PSScriptRoot 'patches/bound-window-capture.patch') -Algorithm SHA256).Hash.ToLowerInvariant();
        modulePatchSha256 = (Get-FileHash -LiteralPath (Join-Path $PSScriptRoot 'patches/offline-capture-module.patch') -Algorithm SHA256).Hash.ToLowerInvariant();
        gameHookPatchSha256 = (Get-FileHash -LiteralPath (Join-Path $PSScriptRoot 'patches/game-hook-on-demand.patch') -Algorithm SHA256).Hash.ToLowerInvariant();
        compiler = $toolsVersion; runtimeBytes = ($files | Measure-Object -Property bytes -Sum).Sum;
        recordingPatchSha256 = (Get-FileHash -LiteralPath (Join-Path $PSScriptRoot 'patches/encoder-video-mux.patch') -Algorithm SHA256).Hash.ToLowerInvariant();
        runtimeExecuted = $false; redistributionReady = $false; imports = $imports; sourceFiles = $hostSources; files = $files }
    $manifest | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath $manifestPath -Encoding utf8
    Write-Host "构建和静态依赖检查完成（未运行）：$preparedDirectory"
    Write-Host "运行文件合计 $($manifest.runtimeBytes) 字节；许可证和对应源码仍需发布前审查。"
}

$lockPath = Join-Path $cacheDirectory 'build.lock'
try {
    $buildLock = [IO.File]::Open($lockPath, [IO.FileMode]::OpenOrCreate, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None)
} catch [IO.IOException] {
    throw "无法独占 OBS 构建缓存，请确认没有另一个 OBS 构建正在使用：$lockPath"
}
try {
    Build-Obs
} finally {
    $buildLock.Dispose()
}
