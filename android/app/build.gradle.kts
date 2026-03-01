plugins {
    alias(libs.plugins.android.application)
    alias(libs.plugins.kotlin.android)
    alias(libs.plugins.kotlin.compose)
}

android {
    namespace = "com.vibevision.app"
    compileSdk = 35

    defaultConfig {
        applicationId = "com.vibevision.app"
        minSdk = 31
        targetSdk = 35
        versionCode = 7
        versionName = "1.6"
        buildConfigField("String", "VERSION_DISPLAY", "\"1.6\"")
    }

    buildTypes {
        release {
            isMinifyEnabled = false
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    kotlinOptions {
        jvmTarget = "17"
    }

    buildFeatures {
        compose = true
        buildConfig = true
    }
}

dependencies {
    implementation(libs.androidx.core.ktx)
    implementation(libs.androidx.lifecycle.runtime.ktx)
    implementation(libs.androidx.lifecycle.viewmodel.compose)
    implementation(libs.androidx.activity.compose)
    implementation(platform(libs.androidx.compose.bom))
    implementation(libs.androidx.ui)
    implementation(libs.androidx.ui.graphics)
    implementation(libs.androidx.ui.tooling.preview)
    implementation(libs.androidx.material3)
    implementation(libs.google.material)

    // Meta Wearables SDK
    implementation(libs.meta.wearables.core)
    implementation(libs.meta.wearables.camera)

    // OkHttp for WebSocket client
    implementation(libs.okhttp)
}
