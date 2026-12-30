plugins {
    alias(libs.plugins.android.application) apply false
    alias(libs.plugins.compose.compiler) apply false
    alias(libs.plugins.kotlin.serialization) apply false
    alias(libs.plugins.hilt) apply false
    alias(libs.plugins.ksp) apply false
    alias(libs.plugins.roborazzi) apply false
}

// aapt2 is one jar per OS, and a build downloads only its own. This resolves all of them, so
// scripts/ci/android-verification-metadata.sh records a checksum for every host.
tasks.register("resolveEveryHostAapt2") {
    description = "Resolves the aapt2 jar of every host OS (dependency verification metadata)."
    doLast {
        // AGP releases aapt2-proto and aapt2 under one version.
        val version = buildscript.configurations.getByName("classpath").incoming.resolutionResult
            .allComponents.mapNotNull { it.moduleVersion }
            .single { it.group == "com.android.tools.build" && it.name == "aapt2-proto" }
            .version
        val jars = listOf("linux", "osx", "windows")
            .map { dependencies.create("com.android.tools.build:aapt2:$version:$it") }
        configurations.detachedConfiguration(*jars.toTypedArray()).files.forEach { logger.lifecycle(it.name) }
    }
}

// Build-tool dependencies with a high or critical advisory, raised to a patched release
// (versions and why: gradle/libs.versions.toml). A constraint only raises a module that is
// already in a graph; it adds nothing to one.
val patchedBuildDependencies = listOf(
    libs.bouncycastle.prov,
    libs.bouncycastle.pkix,
    libs.bouncycastle.util,
    libs.guava,
    libs.jose4j,
    libs.jdom2,
)

// The plugins' own classpath: AGP signs the APK with these.
buildscript {
    dependencies {
        constraints {
            listOf(
                libs.bouncycastle.prov,
                libs.bouncycastle.pkix,
                libs.bouncycastle.util,
                libs.guava,
                libs.jose4j,
                libs.jdom2,
            ).forEach { classpath(it) }
        }
    }
}

// Every other configuration: the lint tool, the annotation processors, AGP's internal ones.
allprojects {
    configurations.configureEach {
        // Only what is resolved: Gradle refuses a constraint on a publishing configuration.
        if (isCanBeResolved) patchedBuildDependencies.forEach {
            dependencyConstraints.add(project.dependencies.constraints.create(it.get()))
        }
    }
}
