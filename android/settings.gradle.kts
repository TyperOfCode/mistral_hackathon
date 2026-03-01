pluginManagement {
    repositories {
        google()
        mavenCentral()
        gradlePluginPortal()
    }
}

dependencyResolutionManagement {
    repositoriesMode.set(RepositoriesMode.FAIL_ON_PROJECT_REPOS)
    repositories {
        google()
        mavenCentral()

        // Meta Wearables SDK - GitHub Packages
        maven {
            url = uri("https://maven.pkg.github.com/facebook/meta-wearables-dat-android")
            credentials {
                val localProps = java.util.Properties().apply {
                    val f = file("local.properties")
                    if (f.exists()) load(f.inputStream())
                }
                val token = localProps.getProperty("github_token")
                    ?: providers.environmentVariable("GITHUB_TOKEN").orNull
                    ?: ""
                username = if (token.isNotEmpty()) "token" else ""
                password = token
            }
        }
    }
}

rootProject.name = "VibeVision"
include(":app")
