package com.prime.app

import android.app.Application
import com.facebook.react.PackageList
import com.facebook.react.ReactApplication
import com.facebook.react.ReactHost
import com.facebook.react.ReactNativeApplicationEntryPoint.loadReactNative
import com.facebook.react.ReactNativeHost
import com.facebook.react.ReactPackage
import com.facebook.react.defaults.DefaultReactHost.getDefaultReactHost
import com.facebook.react.defaults.DefaultReactNativeHost
import com.prime.app.download.DownloadPackage
import com.prime.app.storage.StoragePackage
import com.prime.app.vector.VectorBoxPackage
import com.prime.app.webscraper.WebScraperPackage
import com.prime.app.pdfparser.PdfParserPackage
import com.prime.app.scheduledjobs.ScheduledJobsPackage
import com.prime.app.sharedcontent.SharedContentPackage
import com.prime.app.quickcontext.QuickContextPackage
import com.prime.app.assistant.AssistantPackage
import com.prime.app.messaging.MessagingPackage
import com.prime.app.alarms.AlarmPackage
import com.prime.app.appactions.AppActionsPackage
import com.prime.app.loopbackauth.LoopbackAuthPackage
import com.prime.app.network.SafeCookieJarContainer

class MainApplication : Application(), ReactApplication {

  override val reactNativeHost: ReactNativeHost =
      object : DefaultReactNativeHost(this) {
        override fun getPackages(): List<ReactPackage> =
            PackageList(this).packages.apply {
              add(DeviceInfoPackage())
              add(KeepAwakePackage())
              add(ScreenLockPackage())
              add(DownloadPackage())
              add(StoragePackage())
              add(VectorBoxPackage())
              add(WebScraperPackage())
              add(PdfParserPackage())
              add(ScheduledJobsPackage())
              add(SharedContentPackage())
              add(QuickContextPackage())
              add(AssistantPackage())
              add(MessagingPackage())
              add(AlarmPackage())
              add(AppActionsPackage())
              add(LoopbackAuthPackage())
            }

        override fun getJSMainModuleName(): String = "index"

        override fun getUseDeveloperSupport(): Boolean = BuildConfig.DEBUG

        override val isNewArchEnabled: Boolean = BuildConfig.IS_NEW_ARCHITECTURE_ENABLED
        override val isHermesEnabled: Boolean = BuildConfig.IS_HERMES_ENABLED
      }

  override val reactHost: ReactHost
    get() = getDefaultReactHost(applicationContext, reactNativeHost)

  override fun onCreate() {
    super.onCreate()
    SafeCookieJarContainer.install(this)
    loadReactNative(this)
  }
}
