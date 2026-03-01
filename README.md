# VibeVision

Stream live video from Meta Ray-Ban smart glasses to a web browser via an Android companion app and WebSocket relay server.

```
Ray-Ban Glasses → (Bluetooth/SDK) → Android App → (WebSocket JPEG frames) → Node.js Server → (WebSocket) → Browser
```

## Prerequisites

- **Node.js** v18+
- **Android Studio** (for building the Kotlin app)
- **Meta Ray-Ban smart glasses** paired with your Android phone
- **Meta AI app** on phone with **Developer Mode enabled**
- **GitHub PAT** with `read:packages` scope ([create one here](https://github.com/settings/tokens))
- Phone and computer on the **same Wi-Fi network** (or connected via USB)

## Setup

### 1. Server

```bash
cd server
npm install
```

### 2. Android App

Add your GitHub token and Android SDK path to `android/local.properties`:

```properties
sdk.dir=/Users/YOUR_USER/Library/Android/sdk
github_token=ghp_YOUR_TOKEN_HERE
```

Build:

```bash
cd android
./gradlew assembleDebug
```

If you don't have the Gradle wrapper, generate it first:

```bash
brew install gradle
cd android && gradle wrapper
```

## Running

### Start the relay server

```bash
cd server && node index.js
```

### Open the browser viewer

```bash
open frontend/index.html
```

Or with a custom WebSocket URL:

```
frontend/index.html?ws=ws://192.168.1.50:8080
```

### Install and run the Android app

```bash
adb install -r android/app/build/outputs/apk/debug/app-debug.apk
```

Set the server URL in the app and tap **Start Streaming**.

### ADB port forwarding (USB, no Wi-Fi needed)

```bash
adb reverse tcp:8080 tcp:8080
```

Then use `ws://localhost:8080` as the server URL in the app.

## Testing without glasses

Use the test sender to stream a static image through the pipeline:

```bash
cd server
node test-sender.js                              # defaults: localhost:8080, obama.jpg, 10fps
node test-sender.js ws://localhost:8080 ../obama.jpg 24  # custom URL, image, FPS
```

## Quick reference

| Command | What it does |
|---|---|
| `cd server && node index.js` | Start relay server on port 8080 |
| `cd android && ./gradlew assembleDebug` | Build Android APK |
| `adb install -r android/app/build/outputs/apk/debug/app-debug.apk` | Install APK on phone |
| `adb reverse tcp:8080 tcp:8080` | Forward port over USB |
| `adb logcat -s StreamService WearablesViewModel` | View Android app logs |
| `cd server && node test-sender.js` | Test pipeline with a static image |
| `ifconfig getifaddr en0` | Get your local IP (macOS) |

## Bump version

To verify a new build deployed correctly, bump the version in `android/app/build.gradle.kts`:

```kotlin
versionCode = N
versionName = "X.Y"
buildConfigField("String", "VERSION_DISPLAY", "\"X.Y\"")
```

The version displays at the bottom of the Android app screen.

## Troubleshooting

| Problem | Fix |
|---|---|
| `CLEARTEXT communication not permitted` | Add `android:networkSecurityConfig` to AndroidManifest (already done), or use ADB port forwarding |
| `401 Unauthorized` on Meta SDK | Check `github_token` in `android/local.properties` has `read:packages` scope |
| Sender rejected (max senders reached) | Restart the server to clear stale connections |
| Glasses not found | Enable Developer Mode in Meta AI app, check Bluetooth, set battery optimization to "No restrictions" |
| Frame too large / disconnect 1009 | Server `maxPayload` is 2MB — resize your test image |
