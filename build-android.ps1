$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$tc = Join-Path $root '.toolchain'

# Resolve JAVA_HOME (prefer existing env, then common JDK 17 path, then java on PATH)
if (-not $env:JAVA_HOME -or -not (Test-Path (Join-Path $env:JAVA_HOME 'bin\keytool.exe'))) {
  $defaultJdk = 'D:\Program Files\jdk-17'
  if (Test-Path (Join-Path $defaultJdk 'bin\keytool.exe')) {
    $env:JAVA_HOME = $defaultJdk
  } else {
    $javaCmd = Get-Command java -ErrorAction SilentlyContinue
    if ($javaCmd) {
      $candidate = Split-Path -Parent (Split-Path -Parent $javaCmd.Source)
      if (Test-Path (Join-Path $candidate 'bin\keytool.exe')) {
        $env:JAVA_HOME = $candidate
      }
    }
  }
}
if (-not $env:JAVA_HOME -or -not (Test-Path (Join-Path $env:JAVA_HOME 'bin\keytool.exe'))) {
  throw '未找到 JDK 17+，请先设置 JAVA_HOME 环境变量指向 JDK 安装目录。'
}

# Resolve Go (prefer local .toolchain\go, fallback to PATH)
$localGoRoot = Join-Path $tc 'go'
$localGoExe = Join-Path $localGoRoot 'bin\go.exe'
if (Test-Path $localGoExe) {
  $env:GOROOT = $localGoRoot
  $go = $localGoExe
} else {
  $goCmd = Get-Command go -ErrorAction SilentlyContinue
  if (-not $goCmd) {
    throw '未找到 Go 工具链，请安装 Go 1.24+ 或配置 PATH。'
  }
  $go = $goCmd.Source
}

# Resolve Android SDK (prefer local .toolchain\android-sdk, fallback to ANDROID_HOME / ANDROID_SDK_ROOT)
$localSdk = Join-Path $tc 'android-sdk'
if (Test-Path $localSdk) {
  $env:ANDROID_HOME = $localSdk
  $env:ANDROID_SDK_ROOT = $localSdk
} elseif ($env:ANDROID_HOME -and (Test-Path $env:ANDROID_HOME)) {
  $env:ANDROID_SDK_ROOT = $env:ANDROID_HOME
} elseif ($env:ANDROID_SDK_ROOT -and (Test-Path $env:ANDROID_SDK_ROOT)) {
  $env:ANDROID_HOME = $env:ANDROID_SDK_ROOT
} else {
  throw '未找到 Android SDK，请设置 ANDROID_HOME 或 ANDROID_SDK_ROOT。'
}

# Resolve Gradle (prefer local .toolchain\gradle, fallback to PATH)
$localGradle = Join-Path $tc 'gradle\gradle-8.5\bin\gradle.bat'
if (Test-Path $localGradle) {
  $env:GRADLE_USER_HOME = Join-Path $tc 'gradle-home'
  $gradle = $localGradle
} else {
  $gradleCmd = Get-Command gradle -ErrorAction SilentlyContinue
  if (-not $gradleCmd) {
    throw '未找到 Gradle 8.5+，请安装 Gradle 或将其加入 PATH。'
  }
  $gradle = $gradleCmd.Source
}

$keytool = Join-Path $env:JAVA_HOME 'bin\keytool.exe'

Set-Location $root

Write-Output '=== [1/4] Cross-compiling Go core -> librobin.so (arm64) ==='
$jniDir = Join-Path $root 'android\app\src\main\jniLibs\arm64-v8a'
New-Item -ItemType Directory -Force -Path $jniDir | Out-Null
$soPath = Join-Path $jniDir 'librobin.so'

$ldflags = '-s -w'
if ($env:ROBIN_EMBED_OAUTH_CLIENT_ID) {
  $ldflags += " -X github.com/vilk/robin2api/internal/oauth.DefaultClientID=$($env:ROBIN_EMBED_OAUTH_CLIENT_ID)"
}
if ($env:ROBIN_EMBED_OAUTH_CLIENT_SECRET) {
  $ldflags += " -X github.com/vilk/robin2api/internal/oauth.DefaultClientSecret=$($env:ROBIN_EMBED_OAUTH_CLIENT_SECRET)"
}

$env:GOOS = 'linux'
$env:GOARCH = 'arm64'
$env:CGO_ENABLED = '0'
& $go build -tags robin_android -trimpath -ldflags $ldflags -o $soPath .\cmd\robin2api
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
Remove-Item Env:GOOS, Env:GOARCH, Env:CGO_ENABLED -ErrorAction SilentlyContinue

Write-Output '=== [2/4] Ensuring release keystore ==='
$ksDir = Join-Path $root 'android\keystore'
New-Item -ItemType Directory -Force -Path $ksDir | Out-Null
$ksFile = Join-Path $ksDir 'robin-release.jks'
if (-not (Test-Path $ksFile)) {
  $ksPass = if ($env:ROBIN_KS_PASS) { $env:ROBIN_KS_PASS } else { 'robin2026' }
  $keyAlias = if ($env:ROBIN_KEY_ALIAS) { $env:ROBIN_KEY_ALIAS } else { 'robin' }
  $keyPass = if ($env:ROBIN_KEY_PASS) { $env:ROBIN_KEY_PASS } else { 'robin2026' }
  & $keytool -genkeypair -v -keystore $ksFile -storepass $ksPass -alias $keyAlias -keypass $keyPass -keyalg RSA -keysize 2048 -validity 10000 -dname 'CN=Robin, OU=Mobile, O=Robin, L=Local, S=Local, C=CN'
  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
}

Write-Output '=== [3/4] Building Release APK via Gradle ==='
& $gradle -p (Join-Path $root 'android') :app:assembleRelease --no-daemon
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

Write-Output '=== [4/4] Copying APK to dist\ ==='
$distDir = Join-Path $root 'dist'
New-Item -ItemType Directory -Force -Path $distDir | Out-Null
$builtApk = Join-Path $root 'android\app\build\outputs\apk\release\app-release.apk'
$apkName = if ($env:ROBIN_APK_SUFFIX) { "Robin-v1.3.1-$($env:ROBIN_APK_SUFFIX)-arm64.apk" } else { 'Robin-v1.3.1-arm64.apk' }
Copy-Item $builtApk (Join-Path $distDir $apkName) -Force
Copy-Item $builtApk (Join-Path $distDir 'Robin.apk') -Force
Get-ChildItem $distDir | Select-Object Name, Length
