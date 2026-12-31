plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
    id("org.jetbrains.kotlin.plugin.compose")
}

android {
    namespace = "tw.family.widget"
    compileSdk = 35
    defaultConfig {
        applicationId = "tw.family.widget"
        minSdk = 26
        targetSdk = 35
        // CI 用執行編號：越新越大，才能直接蓋過舊版安裝
        versionCode = System.getenv("WIDGET_VERSION_CODE")?.toInt() ?: 1
        versionName = "1.$versionCode"
    }
    // 固定的簽章檔（make-keystore.sh 產生）。沒給就用這台電腦的 debug 簽章
    val keystore = System.getenv("WIDGET_KEYSTORE")
    if (keystore != null) signingConfigs.create("fixed") {
        storeFile = file(keystore)
        storeType = "pkcs12"
        // 密碼不是秘密：保護靠的是簽章檔本身不公開
        storePassword = "family-widget"
        keyAlias = "widget"
        keyPassword = "family-widget"
    }
    buildTypes.getByName("release") {
        signingConfig = signingConfigs.getByName(if (keystore != null) "fixed" else "debug")
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions { jvmTarget = "17" }
    testOptions.unitTests.isIncludeAndroidResources = true
}

dependencies {
    implementation("androidx.glance:glance-appwidget:1.1.1")
    implementation("androidx.work:work-runtime-ktx:2.10.0")
    testImplementation("junit:junit:4.13.2")
    testImplementation("org.robolectric:robolectric:4.14.1")
}
