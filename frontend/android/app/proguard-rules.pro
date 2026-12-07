# Keep JavascriptInterface methods exposed to the Android WebView
-keepattributes *Annotation*
-keepclassmembers class com.zsystems.pos.VanPrinterBridge {
    @android.webkit.JavascriptInterface <methods>;
}
