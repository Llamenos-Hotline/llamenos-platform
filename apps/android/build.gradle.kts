plugins {
    alias(libs.plugins.android.application) apply false
    alias(libs.plugins.compose.compiler) apply false
    alias(libs.plugins.kotlin.serialization) apply false
    alias(libs.plugins.hilt) apply false
    alias(libs.plugins.ksp) apply false
    alias(libs.plugins.roborazzi) apply false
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
