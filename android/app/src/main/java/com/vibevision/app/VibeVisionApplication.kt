package com.vibevision.app

import android.app.Application
import com.meta.wearable.Wearables

class VibeVisionApplication : Application() {
    override fun onCreate() {
        super.onCreate()
        Wearables.initialize(this)
    }
}
