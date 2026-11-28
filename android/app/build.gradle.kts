import javax.inject.Inject

// AGP 9 compiles Kotlin itself (built-in Kotlin); do not apply org.jetbrains.kotlin.android here.
plugins {
    alias(libs.plugins.android.application)
}

android {
    namespace = "com.projx.app"
    compileSdk = 36

    defaultConfig {
        // Placeholder identifier: choose the final one before the first store upload; it cannot change afterwards.
        applicationId = "com.projx.app"
        minSdk = 26
        targetSdk = 36
        versionCode = 1
        versionName = "0.1.0"
    }

    buildTypes {
        release {
            isMinifyEnabled = false
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro",
            )
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
}

/** Copies the shared web UI (`mobile-ui/www`) into generated assets as `www/`. */
abstract class SyncMobileUiTask : DefaultTask() {
    @get:InputDirectory
    @get:PathSensitive(PathSensitivity.RELATIVE)
    abstract val webRoot: DirectoryProperty

    @get:OutputDirectory
    abstract val outputDirectory: DirectoryProperty

    @get:Inject
    abstract val fileSystem: FileSystemOperations

    @TaskAction
    fun sync() {
        fileSystem.sync {
            from(webRoot)
            into(outputDirectory.dir("www"))
        }
    }
}

val syncMobileUi = tasks.register<SyncMobileUiTask>("syncMobileUi") {
    webRoot.set(rootProject.layout.projectDirectory.dir("../mobile-ui/www"))
}

androidComponents {
    onVariants { variant ->
        variant.sources.assets?.addGeneratedSourceDirectory(syncMobileUi, SyncMobileUiTask::outputDirectory)
    }
}

dependencies {
    implementation(project(":core"))

    implementation(libs.androidx.core.ktx)
    implementation(libs.androidx.activity.ktx)
    implementation(libs.androidx.webkit)
}
