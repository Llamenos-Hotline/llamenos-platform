# llamenos-core JNI bindings — keep native method declarations and CryptoService public API
-keepclasseswithmembernames class org.llamenos.hotline.crypto.** {
    native <methods>;
}
-keepclassmembers class org.llamenos.hotline.crypto.CryptoService {
    <fields>;
    <init>(...);
}
-keepclassmembers class org.llamenos.hotline.crypto.EncryptedKeyData { <fields>; <init>(...); }
-keepclassmembers class org.llamenos.hotline.crypto.AuthToken { <fields>; <init>(...); }
-keepclassmembers class org.llamenos.hotline.crypto.Keypair { <fields>; <init>(...); }
-keepclassmembers class org.llamenos.hotline.crypto.EncryptedNote { <fields>; <init>(...); }
-keepclassmembers class org.llamenos.hotline.crypto.NoteEnvelope { <fields>; <init>(...); }
-keepclassmembers class org.llamenos.hotline.crypto.EncryptedMessage { <fields>; <init>(...); }
-keepclassmembers class org.llamenos.hotline.crypto.MessageEnvelope { <fields>; <init>(...); }
-keepclassmembers class org.llamenos.hotline.crypto.PinLockoutState$* { <fields>; <init>(...); }

# Keep UniFFI-generated Kotlin bindings (org.llamenos.core package per uniffi.toml)
-keep class org.llamenos.core.** { *; }

# JNA classes used by UniFFI
-keep class com.sun.jna.** { *; }
-dontwarn com.sun.jna.**

# kotlinx.serialization — keep @Serializable model classes (fields + constructors)
-keepattributes *Annotation*, InnerClasses
-dontnote kotlinx.serialization.AnnotationsKt
-keepclassmembers class kotlinx.serialization.json.** {
    *** Companion;
}
-keepclasseswithmembers class kotlinx.serialization.json.** {
    kotlinx.serialization.KSerializer serializer(...);
}
-keep,includedescriptorclasses class org.llamenos.hotline.**$$serializer { *; }
-keepclassmembers class org.llamenos.hotline.** {
    *** Companion;
}
-keepclasseswithmembers class org.llamenos.hotline.** {
    kotlinx.serialization.KSerializer serializer(...);
}

# API model classes — keep fields and constructors for serialization
-keepclassmembers class org.llamenos.hotline.api.models.** { <fields>; <init>(...); }
-keep @kotlinx.serialization.Serializable class org.llamenos.hotline.** { *; }

# Auth-related model classes
-keepclassmembers class org.llamenos.hotline.ui.auth.StoredKeyData { <fields>; <init>(...); }

# OkHttp
-dontwarn okhttp3.internal.platform.**
-dontwarn org.conscrypt.**
-dontwarn org.bouncycastle.**
-dontwarn org.openjsse.**

# Release logcat (#3916, #3940): remove the calls through which OkHttp and UnifiedPush write
# to logcat. The `checkReleaseLibraryLogcat` Gradle task runs R8 with this file and fails if a
# write survives.
# Platform.log(), whose Android implementations call android.util.Log.
-assumenosideeffects class okhttp3.internal.platform.Platform {
    public void log(...);
}
# AndroidLog's writer, used by its java.util.logging handler and, on Android 8–9, by
# StandardAndroidSocketAdapter.
-assumenosideeffects class okhttp3.internal.platform.android.AndroidLog {
    void androidLog$okhttp(...);
}
# UnifiedPush calls android.util.Log itself; this rule reaches only its classes. R8 (9.5.3)
# applies it to calls without a Throwable, which covers MessagingReceiver's exception message.
# WebPushKeysEntries23's Log.e with a stack trace survives it (recorded on #3916).
-maximumremovedandroidloglevel 7 class org.unifiedpush.android.connector.** { *; }

# Hilt
-dontwarn dagger.hilt.**

# Keep native methods
-keepclasseswithmembernames class * {
    native <methods>;
}

# Prevent R8 from stripping security-sensitive classes
-keep class androidx.security.crypto.EncryptedSharedPreferences { *; }
-keep class androidx.security.crypto.MasterKey { *; }
-keep class androidx.security.crypto.MasterKey$Builder { *; }

# Compose — keep lambda group classes and stability annotations intact
-keep class androidx.compose.** { *; }
-dontwarn androidx.compose.**
-keepclassmembers class * {
    @androidx.compose.runtime.Composable <methods>;
}

# Firebase Messaging — keep service and message handler entry points
-keep class com.google.firebase.messaging.FirebaseMessagingService { *; }
-keep class * extends com.google.firebase.messaging.FirebaseMessagingService { *; }
-dontwarn com.google.firebase.**

# CameraX — keep use-case and lifecycle integration classes
-keep class androidx.camera.** { *; }
-dontwarn androidx.camera.**

# ML Kit barcode scanning
-keep class com.google.mlkit.** { *; }
-dontwarn com.google.mlkit.**
-keep class com.google.android.gms.internal.mlkit_vision_barcode.** { *; }

# Linphone SDK — native bridge and listener interfaces must survive shrinking
-keep class org.linphone.** { *; }
-dontwarn org.linphone.**

# DataStore Preferences — keep generated Proto/Preferences serialization
-keep class androidx.datastore.** { *; }
-dontwarn androidx.datastore.**

# Kotlin coroutines — keep debug metadata and continuation classes
# R8 can nondeterministically refine emitAbort's Continuation parameter while merging this facade.
# Disabling optimization for it keeps release DEX and baseline profiles reproducible (#3841).
-keep,allowobfuscation class kotlinx.coroutines.flow.FlowKt__LimitKt { *; }
-keepclassmembernames class kotlinx.** {
    volatile <fields>;
}
-dontwarn kotlinx.coroutines.**

# Strip debug and verbose log calls from release builds (L05/L06).
# R8 treats these as side-effect-free and removes them entirely.
# This is a second layer only: the release logcat decision (#3916) is enforced by
# org.llamenos.hotline.logging.AppLog, the one place app log calls go through —
# never rely on this stripping alone.
-assumenosideeffects class android.util.Log {
    public static int d(...);
    public static int v(...);
}

# Keep exception class NAMES (#3916, F5). AppLog renders a release log's cause as its
# class name (e.g. "[ApiException HTTP 503]"); without this, R8 renames exceptions and a
# release log shows "[b]" — useless for diagnosis. Names only: members are still shrunk
# and obfuscated, and a class name carries no PII. allowshrinking lets unused ones go.
-keepnames class * extends java.lang.Throwable
