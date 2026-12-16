pluginManagement {
    repositories {
        google {
            content {
                includeGroupByRegex("com\\.android.*")
                includeGroupByRegex("com\\.google.*")
                includeGroupByRegex("androidx.*")
            }
        }
        // Never ask Maven Central for a Kotlin plugin marker. Repositories are tried in order, so
        // this was the build's first request to Central, and the one a 429 ejected merge groups
        // on. The Plugin Portal hosts these markers itself. It only redirects to Central for the
        // other plugins' files, so this filter does not make a cold build independent of Central:
        // the Gradle dependency cache does that (.github/workflows/android-cache-warm.yml).
        mavenCentral {
            content {
                excludeGroupByRegex("org\\.jetbrains\\.kotlin\\.plugin\\..*")
            }
        }
        gradlePluginPortal()
    }
}

dependencyResolutionManagement {
    repositoriesMode.set(RepositoriesMode.FAIL_ON_PROJECT_REPOS)
    repositories {
        google()
        mavenCentral()
        maven { url = uri("https://download.linphone.org/maven_repository/") }
    }
}

rootProject.name = "llamenos-android"
include(":app")
