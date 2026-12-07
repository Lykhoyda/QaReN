plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

android {
    namespace = "dev.lykhoyda.qaren.androidrunner"
    compileSdk = 35

    defaultConfig {
        applicationId = "dev.lykhoyda.qaren.androidrunner"
        testApplicationId = "dev.lykhoyda.qaren.androidrunner.test"
        minSdk = 23
        targetSdk = 35
        versionCode = 1
        versionName = "0.1.0"
        testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"
    }

    // The distributed test APK declares no fixture activity and no launcher; fixture tests keep the full manifest.
    if (providers.gradleProperty("qarenRunnerDistribution").orNull == "true") {
        sourceSets.getByName("androidTest").manifest.srcFile("src/androidTestDistribution/AndroidManifest.xml")
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    kotlinOptions {
        jvmTarget = "17"
    }
}

dependencies {
    testImplementation("junit:junit:4.13.2")
    androidTestImplementation("androidx.test:runner:1.6.2")
    androidTestImplementation("androidx.test:rules:1.6.1")
    androidTestImplementation("androidx.test.ext:junit:1.2.1")
    androidTestImplementation("androidx.test.uiautomator:uiautomator:2.3.0")
    androidTestImplementation("org.nanohttpd:nanohttpd:2.3.1")
}
