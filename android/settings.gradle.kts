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
            url = uri("https://maven.pkg.github.com/anthropic/meta-wearables-dat-android")
            credentials {
                username = providers.gradleProperty("github_user").orElse("").get()
                password = providers.gradleProperty("github_token").orElse("").get()
            }
        }
    }
}

rootProject.name = "VibeVision"
include(":app")
