package com.example.tempalearn

import android.Manifest
import android.app.Activity
import android.app.AlarmManager
import android.app.AlertDialog
import android.app.NotificationManager
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Canvas
import android.net.Uri
import android.graphics.Color
import android.graphics.Paint
import android.graphics.Path
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.os.Build
import android.os.Bundle
import android.provider.Settings
import android.text.InputType
import android.text.method.LinkMovementMethod
import android.util.TypedValue
import android.view.Gravity
import android.view.View
import android.widget.Button
import android.widget.EditText
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import android.widget.Toast
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.Locale
import java.util.concurrent.Executors
import kotlin.math.ceil
import kotlin.math.floor
import kotlin.math.max

class MainActivity : Activity() {
    private val backgroundColor = Color.rgb(243, 247, 245)
    private val inkColor = Color.rgb(23, 47, 44)
    private val mutedColor = Color.rgb(105, 126, 121)
    private val greenColor = Color.rgb(8, 127, 107)
    private val prefs by lazy {
        getSharedPreferences(AppPreferences.PREFS_NAME, Context.MODE_PRIVATE)
    }
    private val executor = Executors.newSingleThreadExecutor()

    private lateinit var rootContainer: FrameLayout
    private lateinit var mainScreen: ScrollView
    private lateinit var settingsScreen: ScrollView
    private lateinit var locationInput: EditText
    private lateinit var locationSummaryText: TextView
    private lateinit var syncButton: Button
    private lateinit var statusText: TextView
    private lateinit var predictionText: TextView
    private lateinit var predictionSubtext: TextView
    private lateinit var storedCountText: TextView
    private lateinit var trainingCountText: TextView
    private lateinit var accuracyText: TextView
    private lateinit var accuracyDetailsText: TextView
    private lateinit var sharedModelText: TextView
    private lateinit var chartView: TemperatureChartView
    private lateinit var historyRows: LinearLayout
    private lateinit var historyCountText: TextView

    @Volatile private var syncInProgress = false
    private var uiBuilt = false
    private var pendingModelExportZip: ByteArray? = null
    private var pendingModelExportFilename: String? = null

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.statusBarColor = Color.rgb(18, 59, 56)
        window.navigationBarColor = backgroundColor
        window.decorView.systemUiVisibility = View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR

        val previouslySavedLocation = prefs.getString(AppPreferences.KEY_LOCATION, null)
        val preferenceMigration = prefs.edit()
        if (previouslySavedLocation == null) {
            preferenceMigration.putString(AppPreferences.KEY_LOCATION, AppPreferences.DEFAULT_LOCATION)
        } else if (previouslySavedLocation.equals("2780, NSW, Australia", ignoreCase = true)) {
            // Preserve the active dataset key while renaming the default place from postcode to Katoomba.
            preferenceMigration.putString(AppPreferences.KEY_LOCATION, AppPreferences.DEFAULT_LOCATION)
        }
        preferenceMigration.apply()
        val startupLocation = prefs.getString(AppPreferences.KEY_LOCATION, AppPreferences.DEFAULT_LOCATION)
            ?: AppPreferences.DEFAULT_LOCATION
        val startupLocationKey = AppPreferences.activeLocationKey(prefs, startupLocation)
        if (startupLocation.equals(AppPreferences.DEFAULT_LOCATION, ignoreCase = true) &&
            !prefs.contains(AppPreferences.weatherPointModeKey(startupLocationKey))
        ) {
            prefs.edit()
                .putString(AppPreferences.weatherPointModeKey(startupLocationKey), AppPreferences.WEATHER_POINT_MANUAL)
                .putString(AppPreferences.weatherPointNameKey(startupLocationKey), AppPreferences.DEFAULT_WEATHER_POINT_NAME)
                .apply()
        }
        val migrationDb = TemperatureDatabase(this)
        try {
            val savedProfile = migrationDb.getLocationProfile(startupLocationKey)
            if (startupLocation.equals(AppPreferences.DEFAULT_LOCATION, ignoreCase = true) &&
                savedProfile?.name.equals("2780", ignoreCase = true)
            ) {
                savedProfile?.let {
                    migrationDb.saveLocationProfile(
                        it.copy(
                            searchQuery = AppPreferences.DEFAULT_LOCATION,
                            name = "Katoomba",
                            admin1 = "New South Wales",
                            admin2 = null,
                            country = "Australia",
                            countryCode = "AU",
                            postcodes = listOf("2780")
                        )
                    )
                }
            }
        } finally {
            migrationDb.close()
        }
        NotificationHelper.createChannel(this)
        buildInterface()
        uiBuilt = true
        HourlySyncScheduler.ensureScheduled(applicationContext)
        refreshDashboard()
        val notificationPromptShown = requestNotificationPermissionIfNeeded()
        if (!notificationPromptShown) {
            rootContainer.post { maybePromptExactHourlyAlarmAccess() }
        }
        if (shouldAutoSync()) syncNow(manual = false)
    }

    override fun onResume() {
        super.onResume()
        if (uiBuilt) {
            refreshDashboard()
            // Recompute against the current phone timezone and exact-alarm permission state.
            HourlySyncScheduler.scheduleNext(applicationContext)
        }
    }

    override fun onDestroy() {
        super.onDestroy()
        executor.shutdown()
    }

    private fun buildInterface() {
        rootContainer = FrameLayout(this)
        mainScreen = ScrollView(this).apply {
            setBackgroundColor(backgroundColor)
            clipToPadding = false
            isFillViewport = true
        }
        val content = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(20), dp(22), dp(20), dp(30))
        }
        mainScreen.addView(content, FrameLayout.LayoutParams(-1, -2))
        rootContainer.addView(mainScreen, FrameLayout.LayoutParams(-1, -1))

        val header = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
        }
        content.addView(header, LinearLayout.LayoutParams(-1, -2))
        addText(header, "T E M P L E A R N · WEATHER LEARNING", 10.5f, greenColor, true).apply {
            layoutParams = LinearLayout.LayoutParams(0, -2, 1f)
        }
        val settingsButton = Button(this).apply {
            text = "Settings"
            isAllCaps = false
            textSize = 12f
            setTextColor(greenColor)
            background = roundedDrawable(Color.WHITE, 12, Color.rgb(221, 232, 227))
            minHeight = dp(42)
            stateListAnimator = null
            setPadding(dp(12), 0, dp(12), 0)
            setOnClickListener { showSettings(true) }
        }
        header.addView(settingsButton, LinearLayout.LayoutParams(-2, dp(42)).apply { marginStart = dp(8) })

        addText(content, "Weather has\npatterns.", 30f, inkColor, true).apply {
            setLineSpacing(dp(1).toFloat(), 1.0f)
            setPadding(0, dp(9), 0, dp(8))
        }
        addText(
            content,
            "View hourly weather and TempLearn's cloud forecasts. The weather archive stays cached on this phone; forecasting and learning run in the cloud.",
            14f,
            mutedColor,
            false
        ).apply { setLineSpacing(dp(3).toFloat(), 1.0f) }
        addSpacer(content, 20)

        val locationCard = newCard()
        content.addView(locationCard, cardLayoutParams())
        addText(locationCard, "CURRENT LOCATION", 11f, mutedColor, true)
        locationSummaryText = addText(
            locationCard,
            prefs.getString(AppPreferences.KEY_LOCATION, AppPreferences.DEFAULT_LOCATION)
                ?: AppPreferences.DEFAULT_LOCATION,
            17f,
            inkColor,
            true
        ).apply { setPadding(0, dp(7), 0, dp(3)) }
        addText(locationCard, "Change the postcode, town, or address in Settings.", 12f, mutedColor, false)
            .setPadding(0, dp(2), 0, 0)

        syncButton = Button(this).apply {
            text = "Refresh weather & learn"
            isAllCaps = false
            textSize = 15f
            setTextColor(Color.WHITE)
            typeface = Typeface.create("sans-serif-medium", Typeface.NORMAL)
            background = roundedDrawable(greenColor, 15)
            minHeight = dp(52)
            stateListAnimator = null
            setPadding(dp(12), dp(6), dp(12), dp(6))
            setOnClickListener { syncNow(manual = true) }
        }
        locationCard.addView(syncButton, LinearLayout.LayoutParams(-1, dp(52)).apply { topMargin = dp(15) })
        statusText = addText(locationCard, "Ready. The weather archive is cached here; forecasting and learning run in the cloud.", 12f, mutedColor, false)
        statusText.setPadding(0, dp(10), 0, 0)

        val predictionCard = newCard(Color.rgb(18, 59, 56)).apply { setPadding(dp(19), dp(19), dp(19), dp(18)) }
        content.addView(predictionCard, cardLayoutParams())
        addText(predictionCard, "MODEL'S NEXT-HOURLY TEMPERATURE ESTIMATE", 11f, Color.rgb(153, 219, 203), true)
        predictionText = addText(predictionCard, "— °C", 36f, Color.WHITE, true).apply {
            setPadding(0, dp(7), 0, dp(2))
        }
        predictionSubtext = addText(predictionCard, "Sync with TempLearn cloud to start or refresh the forecast.", 12f, Color.rgb(207, 226, 220), false)
        predictionSubtext.setLineSpacing(dp(2).toFloat(), 1.0f)

        val statRow = LinearLayout(this).apply { orientation = LinearLayout.HORIZONTAL }
        predictionCard.addView(statRow, LinearLayout.LayoutParams(-1, -2).apply { topMargin = dp(17) })
        val savedStat = metricBlock("STORED HOURS", "0")
        val trainingStat = metricBlock("TRAINING EXAMPLES", "0")
        val accuracyStat = metricBlock("ACCURACY", "—")
        storedCountText = savedStat.second
        trainingCountText = trainingStat.second
        accuracyText = accuracyStat.second
        statRow.addView(savedStat.first, LinearLayout.LayoutParams(0, -2, 1f).apply { marginEnd = dp(7) })
        statRow.addView(trainingStat.first, LinearLayout.LayoutParams(0, -2, 1f).apply { marginStart = dp(4); marginEnd = dp(4) })
        statRow.addView(accuracyStat.first, LinearLayout.LayoutParams(0, -2, 1f).apply { marginStart = dp(7) })
        accuracyDetailsText = addText(
            predictionCard,
            "Accuracy uses held-out hours; signed bias shows whether estimates tend to run warm or cool.",
            10.5f,
            Color.rgb(207, 226, 220),
            false
        ).apply { setPadding(0, dp(8), 0, 0) }
        sharedModelText = addText(
            predictionCard,
            "Shared weather patterns will be learned as data accumulates across locations.",
            10.5f,
            Color.rgb(207, 226, 220),
            false
        ).apply { setPadding(0, dp(8), 0, 0) }

        val historyCard = newCard()
        content.addView(historyCard, cardLayoutParams())
        val historyHeading = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
        }
        historyCard.addView(historyHeading, LinearLayout.LayoutParams(-1, -2))
        addText(historyHeading, "Last 24 hours", 18f, inkColor, true).apply {
            layoutParams = LinearLayout.LayoutParams(0, -2, 1f)
        }
        historyCountText = addText(historyHeading, "0 POINTS", 10f, mutedColor, true)
        chartView = TemperatureChartView(this)
        historyCard.addView(chartView, LinearLayout.LayoutParams(-1, dp(158)).apply { topMargin = dp(12) })
        addText(historyCard, "OLDER  ←  HOURLY TEMPERATURES  →  LATEST", 9f, mutedColor, true)
            .setPadding(0, dp(2), 0, dp(12))
        historyRows = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
        historyCard.addView(historyRows, LinearLayout.LayoutParams(-1, -2))

        val attribution = "Historical hourly temperature targets and predictors: Open-Meteo Historical Weather API, Best Match reanalysis. The complete published archive is downloaded once, retained in local SQLite as a cache, and transferred in resumable batches to the TempLearn cloud engine for training. The cloud fills gaps with up to 96 completed past hours, deduplicating timestamps already in the archive. Future provider temperature forecasts are not used. The temporary archive file is removed after the cloud has successfully received the history and trained its model. Other locations use a matching Open-Meteo archive. Missing values remain missing. Weather data by Open-Meteo.com (CC BY 4.0). Reanalysis is modelled historical weather, not a local station observation. Validation uses later unseen hours and is not a guarantee of forecast accuracy. The feedback correction compares completed predictions with later matching Open-Meteo Best Match hourly values; these are not independent station observations."
        addText(content, attribution, 11f, mutedColor, false).apply {
            val attributedText = android.text.SpannableString(attribution)
            val providerStart = attribution.indexOf("Open-Meteo.com")
            if (providerStart >= 0) {
                attributedText.setSpan(
                    android.text.style.URLSpan("https://open-meteo.com"),
                    providerStart,
                    providerStart + "Open-Meteo.com".length,
                    android.text.Spanned.SPAN_EXCLUSIVE_EXCLUSIVE
                )
            }
            val licenseStart = attribution.indexOf("CC BY 4.0")
            if (licenseStart >= 0) {
                attributedText.setSpan(
                    android.text.style.URLSpan("https://creativecommons.org/licenses/by/4.0/"),
                    licenseStart,
                    licenseStart + "CC BY 4.0".length,
                    android.text.Spanned.SPAN_EXCLUSIVE_EXCLUSIVE
                )
            }
            text = attributedText
            movementMethod = LinkMovementMethod.getInstance()
            linksClickable = true
            setLineSpacing(dp(2).toFloat(), 1.0f)
            setPadding(dp(2), dp(1), dp(2), dp(6))
        }

        buildSettingsScreen(rootContainer)
        setContentView(rootContainer)
    }

    private fun buildSettingsScreen(root: FrameLayout) {
        settingsScreen = ScrollView(this).apply {
            setBackgroundColor(backgroundColor)
            clipToPadding = false
            isFillViewport = true
            visibility = View.GONE
        }
        val content = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(20), dp(22), dp(20), dp(30))
        }
        settingsScreen.addView(content, FrameLayout.LayoutParams(-1, -2))
        root.addView(settingsScreen, FrameLayout.LayoutParams(-1, -1))

        addText(content, "T E M P L E A R N · SETTINGS", 11f, greenColor, true)
        addText(content, "Choose your location.", 28f, inkColor, true).apply {
            setPadding(0, dp(10), 0, dp(7))
        }
        addText(
            content,
            "Search for a town or postcode, then choose how Open-Meteo should place the weather data point: Automatic uses that place; Manual lets you choose a separate nearby location such as Mount Boyce. Both modes use Open-Meteo Best Match data.",
            14f,
            mutedColor,
            false
        ).apply { setLineSpacing(dp(3).toFloat(), 1.0f) }
        addSpacer(content, 16)

        val locationCard = newCard()
        content.addView(locationCard, cardLayoutParams())
        addText(locationCard, "WEATHER LOCATION", 11f, mutedColor, true)
        locationInput = createLocationInput(
            prefs.getString(AppPreferences.KEY_LOCATION, AppPreferences.DEFAULT_LOCATION)
                ?: AppPreferences.DEFAULT_LOCATION
        )
        locationCard.addView(locationInput, LinearLayout.LayoutParams(-1, dp(50)).apply { topMargin = dp(9) })
        addText(
            locationCard,
            "Examples: Katoomba, NSW, Australia · Blackheath, NSW, Australia · Perth, WA, Australia. After choosing the place, select Automatic or search for a separate Manual weather location (for example, Mount Boyce). The provider remains Open-Meteo.",
            12f,
            mutedColor,
            false
        ).apply { setPadding(0, dp(8), 0, 0) }

        val saveButton = Button(this).apply {
            text = "Save location & refresh"
            isAllCaps = false
            textSize = 15f
            setTextColor(Color.WHITE)
            typeface = Typeface.create("sans-serif-medium", Typeface.NORMAL)
            background = roundedDrawable(greenColor, 15)
            minHeight = dp(52)
            stateListAnimator = null
            setOnClickListener {
                val newLocation = locationInput.text.toString().trim()
                if (newLocation.length < 2) {
                    locationInput.error = "Enter a postcode, town or address."
                    return@setOnClickListener
                }
                searchAndSelectLocation(newLocation, this)
            }
        }
        content.addView(saveButton, LinearLayout.LayoutParams(-1, dp(52)).apply { topMargin = dp(5); bottomMargin = dp(10) })
        addSpacer(content, 18)
        val hourlyRefreshCard = newCard()
        content.addView(hourlyRefreshCard, cardLayoutParams())
        addText(hourlyRefreshCard, "AUTOMATIC HOURLY REFRESH", 11f, mutedColor, true)
        addText(
            hourlyRefreshCard,
            "TempLearn refreshes the saved weather location at the start of each hour using this phone's timezone, even when the app is closed. After the refresh and model update, it posts a success notification. Exact timing requires Android's Alarms & reminders access.",
            12f,
            mutedColor,
            false
        ).apply { setPadding(0, dp(7), 0, dp(10)); setLineSpacing(dp(2).toFloat(), 1.0f) }
        val exactAlarmButton = Button(this).apply {
            text = "Enable exact hourly timing"
            isAllCaps = false
            textSize = 14f
            setTextColor(greenColor)
            background = roundedDrawable(Color.WHITE, 13, Color.rgb(221, 232, 227))
            minHeight = dp(46)
            stateListAnimator = null
            setOnClickListener { openExactHourlyAlarmSettings() }
        }
        hourlyRefreshCard.addView(exactAlarmButton, LinearLayout.LayoutParams(-1, dp(46)))

        val backgroundTestCard = newCard()
        content.addView(backgroundTestCard, cardLayoutParams())
        addText(backgroundTestCard, "BACKGROUND SERVICE TEST", 11f, mutedColor, true)
        addText(
            backgroundTestCard,
            "Start a foreground service that posts a separate, visible alert every five seconds. Its quiet status notification stays in the notification shade while you leave TempLearn or swipe it away from Recents. Stop it here or use Stop test in the status notification.",
            12f,
            mutedColor,
            false
        ).apply { setPadding(0, dp(7), 0, dp(10)); setLineSpacing(dp(2).toFloat(), 1.0f) }

        val startBackgroundTestButton = Button(this).apply {
            text = "Start 5-second background test"
            isAllCaps = false
            textSize = 14f
            setTextColor(Color.WHITE)
            background = roundedDrawable(greenColor, 13)
            minHeight = dp(48)
            stateListAnimator = null
            setOnClickListener { startBackgroundNotificationTest() }
        }
        backgroundTestCard.addView(startBackgroundTestButton, LinearLayout.LayoutParams(-1, dp(48)))

        val stopBackgroundTestButton = Button(this).apply {
            text = "Stop background test"
            isAllCaps = false
            textSize = 14f
            setTextColor(greenColor)
            background = roundedDrawable(Color.WHITE, 13, Color.rgb(221, 232, 227))
            minHeight = dp(46)
            stateListAnimator = null
            setOnClickListener { stopBackgroundNotificationTest() }
        }
        backgroundTestCard.addView(
            stopBackgroundTestButton,
            LinearLayout.LayoutParams(-1, dp(46)).apply { topMargin = dp(7) }
        )

        val modelCard = newCard()
        content.addView(modelCard, cardLayoutParams())
        addText(modelCard, "PORTABLE MACHINE-LEARNING MODEL", 11f, mutedColor, true)
        addText(
            modelCard,
            "Export a complete, portable model package: learned parameters, 62-feature schema, preprocessing, ridge-regression algorithm, inference contract, Python inference and training code, evaluation metrics, training coverage and geographic metadata. It opens independently of TempLearn and contains no API keys or raw hourly history.",
            12f,
            mutedColor,
            false
        ).apply { setPadding(0, dp(7), 0, dp(10)); setLineSpacing(dp(2).toFloat(), 1.0f) }
        val exportLocalButton = Button(this).apply {
            text = "Export this location's model package (.zip)"
            isAllCaps = false
            textSize = 14f
            setTextColor(Color.WHITE)
            background = roundedDrawable(greenColor, 13)
            minHeight = dp(48)
            stateListAnimator = null
            setOnClickListener { beginModelExport(shared = false) }
        }
        modelCard.addView(exportLocalButton, LinearLayout.LayoutParams(-1, dp(48)))
        val exportSharedButton = Button(this).apply {
            text = "Export shared model package (.zip)"
            isAllCaps = false
            textSize = 14f
            setTextColor(greenColor)
            background = roundedDrawable(Color.WHITE, 13, Color.rgb(221, 232, 227))
            minHeight = dp(46)
            stateListAnimator = null
            setOnClickListener { beginModelExport(shared = true) }
        }
        modelCard.addView(exportSharedButton, LinearLayout.LayoutParams(-1, dp(46)).apply { topMargin = dp(7) })

        val cancelButton = Button(this).apply {
            text = "Cancel"
            isAllCaps = false
            textSize = 14f
            setTextColor(greenColor)
            background = roundedDrawable(Color.WHITE, 15, Color.rgb(221, 232, 227))
            minHeight = dp(48)
            stateListAnimator = null
            setOnClickListener { showSettings(false) }
        }
        content.addView(cancelButton, LinearLayout.LayoutParams(-1, dp(48)))
    }

    private fun showSettings(show: Boolean) {
        if (!::settingsScreen.isInitialized || !::mainScreen.isInitialized) return
        if (show && syncInProgress) {
            statusText.text = "Please let the current refresh finish before changing location."
            return
        }
        if (show) {
            locationInput.setText(
                prefs.getString(AppPreferences.KEY_LOCATION, AppPreferences.DEFAULT_LOCATION)
                    ?: AppPreferences.DEFAULT_LOCATION
            )
            mainScreen.visibility = View.GONE
            settingsScreen.visibility = View.VISIBLE
        } else {
            settingsScreen.visibility = View.GONE
            mainScreen.visibility = View.VISIBLE
        }
    }

    @Deprecated("Deprecated in Java")
    override fun onBackPressed() {
        if (::settingsScreen.isInitialized && settingsScreen.visibility == View.VISIBLE) {
            showSettings(false)
        } else {
            super.onBackPressed()
        }
    }

    private fun createLocationInput(value: String): EditText = EditText(this).apply {
        setText(value)
        hint = "e.g. 2780, NSW, Australia or Katoomba, NSW"
        textSize = 15f
        setTextColor(inkColor)
        setHintTextColor(mutedColor)
        inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_FLAG_CAP_SENTENCES
        setSingleLine(true)
        setSelectAllOnFocus(true)
        setPadding(dp(12), 0, dp(10), 0)
        background = roundedDrawable(Color.rgb(246, 249, 247), 12, Color.rgb(221, 232, 227))
    }

    private fun metricBlock(label: String, initialValue: String): Pair<LinearLayout, TextView> {
        val block = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(9), dp(10), dp(7), dp(10))
            background = roundedDrawable(Color.rgb(31, 76, 71), 12)
        }
        addText(block, label, 8.5f, Color.rgb(164, 205, 195), true)
        val value = addText(block, initialValue, 17f, Color.WHITE, true).apply {
            setPadding(0, dp(5), 0, 0)
            maxLines = 1
            setAutoSizeTextTypeWithDefaults(TextView.AUTO_SIZE_TEXT_TYPE_UNIFORM)
        }
        return block to value
    }

    private fun refreshDashboard() {
        if (!uiBuilt) return
        val location = prefs.getString(AppPreferences.KEY_LOCATION, AppPreferences.DEFAULT_LOCATION)
            ?.trim().orEmpty().ifBlank { AppPreferences.DEFAULT_LOCATION }
        if (location.length < 2) {
            predictionText.text = "— °C"
            predictionSubtext.text = "Enter a postcode, town, or address, then fetch data."
            chartView.setReadings(emptyList())
            historyRows.removeAllViews()
            historyCountText.text = "0 POINTS"
            storedCountText.text = "0"
            trainingCountText.text = "0"
            accuracyText.text = "—"
            accuracyDetailsText.text = "Not enough held-out predictions yet."
            return
        }

        val locationKey = AppPreferences.activeLocationKey(prefs, location)
        val db = TemperatureDatabase(this)
        try {
            val profile = db.getLocationProfile(locationKey)
            val selectedMode = prefs.getString(
                AppPreferences.weatherPointModeKey(locationKey),
                if (location.equals(AppPreferences.DEFAULT_LOCATION, ignoreCase = true)) AppPreferences.WEATHER_POINT_MANUAL
                else AppPreferences.WEATHER_POINT_AUTOMATIC
            ) ?: AppPreferences.WEATHER_POINT_AUTOMATIC
            val selectedPoint = prefs.getString(
                AppPreferences.weatherPointNameKey(locationKey),
                if (location.equals(AppPreferences.DEFAULT_LOCATION, ignoreCase = true)) AppPreferences.DEFAULT_WEATHER_POINT_NAME
                else profile?.displayName
            ) ?: profile?.displayName ?: location
            val modeLabel = if (selectedMode == AppPreferences.WEATHER_POINT_MANUAL) "Manual" else "Automatic"
            locationSummaryText.text = "${profile?.displayName ?: location}\nWeather data: $selectedPoint · $modeLabel"
            val zoneId = profile?.timezoneId ?: (prefs.getString(
                AppPreferences.timezoneKey(locationKey),
                ZoneId.systemDefault().id
            ) ?: ZoneId.systemDefault().id)
            val all = db.getLatestReadings(locationKey, 72)
            val recent = all.takeLast(24)
            val cachedDashboard = prefs.getString("cloud_dashboard_$locationKey", null)
            val cloudDashboard = cachedDashboard?.let {
                runCatching { org.json.JSONObject(it) }.getOrNull()
            }
            val cloudModelAvailable = cloudDashboard?.optJSONObject("model") != null
            val cloudSharedModelAvailable = cloudDashboard?.optJSONObject("sharedModel") != null
            // Old on-device models remain preserved for migration/export, but are not presented
            // as authoritative once the dashboard is cloud-owned.
            val model = if (cloudModelAvailable) db.getModel(locationKey) else null
            val sharedModel = if (cloudSharedModelAvailable) db.getModel(AppPreferences.SHARED_MODEL_KEY) else null
            chartView.setReadings(recent)
            storedCountText.text = db.getSavedCount(locationKey).toString()
            trainingCountText.text = model?.trainingExamples?.toString() ?: "0"
            val effectiveModelForMetrics = model ?: sharedModel?.takeIf { profile != null }
            if (effectiveModelForMetrics != null && effectiveModelForMetrics.validationExamples > 0 && effectiveModelForMetrics.validationMaeC.isFinite()) {
                accuracyText.text = String.format(Locale.getDefault(), "±%.1f°", effectiveModelForMetrics.validationMaeC)
                val bias = effectiveModelForMetrics.validationBiasC
                val biasText = when {
                    bias > 0.15 -> String.format(Locale.getDefault(), "+%.1f°C warm bias", bias)
                    bias < -0.15 -> String.format(Locale.getDefault(), "−%.1f°C cool bias", -bias)
                    else -> "no strong warm/cool bias"
                }
                accuracyDetailsText.text = String.format(
                    Locale.getDefault(),
                    "Held-out MAE %.1f°C · %s · %d unseen hours",
                    effectiveModelForMetrics.validationMaeC,
                    biasText,
                    effectiveModelForMetrics.validationExamples
                )
                if (model == null) accuracyDetailsText.text = "Shared-model validation · ${accuracyDetailsText.text}"
            } else {
                accuracyText.text = "—"
                accuracyDetailsText.text = "Not enough held-out hours to estimate accuracy yet."
            }
            historyCountText.text = "${recent.size} POINTS"
            renderHistory(recent, zoneId)

            sharedModelText.text = if (sharedModel != null) {
                "Shared model: ${sharedModel.trainingExamples} training examples across ${sharedModel.trainedLocationCount} geocoded training location(s). New places can borrow these patterns and adapt locally."
            } else {
                "Shared weather model is still learning. The first location builds a wider history; new postcodes can use shared patterns after this model is trained."
            }

            // Forecasting and learning now live in the cloud. Android reads the last
            // cached dashboard and never calls the local predictor from the UI.
            val cloudCounts = cloudDashboard?.optJSONObject("counts")
            val latestForecast = cloudDashboard?.optJSONObject("latestForecast")
            val prediction = latestForecast?.optJSONObject("prediction")
            val predictedTempC = prediction?.let { value ->
                if (value.has("predictedTempC") && !value.isNull("predictedTempC")) {
                    value.optDouble("predictedTempC", Double.NaN).takeIf { it.isFinite() }
                } else null
            }
            if (prediction != null && predictedTempC != null) {
                predictionText.text = String.format(Locale.getDefault(), "%.1f °C", predictedTempC)
                val targetTimestamp = prediction.optLong(
                    "targetTimestampSec",
                    runCatching { Instant.parse(latestForecast?.optString("targetTime")).epochSecond }.getOrDefault(0L)
                )
                val formatter = DateTimeFormatter.ofPattern("EEE, d MMM · h:mm a", Locale.US)
                val localTime = Instant.ofEpochSecond(targetTimestamp)
                    .atZone(runCatching { ZoneId.of(zoneId) }.getOrElse { ZoneId.systemDefault() })
                val modelDescription = when {
                    cloudModelAvailable -> "Cloud-trained location model"
                    cloudSharedModelAvailable -> "Cloud shared model · adapting to this location"
                    else -> "Cloud TempLearn model"
                }
                val replayChecks = cloudCounts?.optInt("walkForwardVerified", 0)
                    ?: db.getVerifiedPredictionCount(locationKey, PredictionVerificationMethod.WALK_FORWARD_REPLAY)
                val liveVerified = cloudCounts?.optInt("liveVerified", 0)
                    ?: db.getVerifiedPredictionCount(locationKey, PredictionVerificationMethod.LIVE)
                val pendingPredictions = cloudCounts?.optInt("pendingForecasts", 0)
                    ?: db.getPendingPredictionCount(locationKey)
                val correction = prediction.optDouble("correctionC", 0.0)
                val feedbackDescription = String.format(
                    Locale.getDefault(),
                    "%d walk-forward checks · %d live verified · correction %+.1f°C · %d pending",
                    replayChecks,
                    liveVerified,
                    correction,
                    pendingPredictions
                )
                predictionSubtext.text =
                    "$modelDescription · ${formatter.format(localTime)} local time · $feedbackDescription"
            } else {
                predictionText.text = "— °C"
                predictionSubtext.text = when {
                    cloudDashboard == null ->
                        "Connect to TempLearn cloud and refresh to retrieve its forecast."
                    cloudDashboard.optJSONObject("bootstrap")?.optBoolean("complete", false) != true ->
                        "The historical archive is still being transferred to the cloud."
                    all.size < 4 ->
                        "Waiting for enough completed hourly observations."
                    else ->
                        "The cloud model is training or waiting for its next completed hourly input."
                }
            }
        } finally {
            db.close()
        }
    }

    private fun renderHistory(readings: List<HourlyTemperature>, timezoneId: String) {
        historyRows.removeAllViews()
        if (readings.isEmpty()) {
            addText(historyRows, "No readings saved yet. Tap “Refresh weather & learn”.", 13f, mutedColor, false)
                .setPadding(0, dp(4), 0, dp(4))
            return
        }
        val formatter = DateTimeFormatter.ofPattern("EEE · h:mm a", Locale.US)
        val zone = runCatching { ZoneId.of(timezoneId) }.getOrElse { ZoneId.systemDefault() }
        readings.asReversed().forEachIndexed { index, reading ->
            val rowContent = LinearLayout(this).apply {
                orientation = LinearLayout.VERTICAL
                setPadding(0, dp(9), 0, dp(9))
            }
            val top = LinearLayout(this).apply {
                orientation = LinearLayout.HORIZONTAL
                gravity = Gravity.CENTER_VERTICAL
            }
            val time = Instant.ofEpochSecond(reading.timestampSec).atZone(zone)
            val timeView = addText(top, formatter.format(time), 12f, mutedColor, false)
            timeView.layoutParams = LinearLayout.LayoutParams(0, -2, 1.0f)
            val temperature = addText(
                top,
                String.format(Locale.getDefault(), "%.1f °C", reading.temperatureC),
                14f,
                inkColor,
                true
            )
            temperature.gravity = Gravity.END
            temperature.layoutParams = LinearLayout.LayoutParams(dp(82), -2)
            rowContent.addView(top, LinearLayout.LayoutParams(-1, -2))
            addText(rowContent, describeOtherWeather(reading), 10.5f, mutedColor, false).apply {
                setPadding(0, dp(3), 0, 0)
                setLineSpacing(dp(1).toFloat(), 1.0f)
            }
            historyRows.addView(rowContent, LinearLayout.LayoutParams(-1, -2))
            if (index != readings.lastIndex) {
                historyRows.addView(View(this).apply { setBackgroundColor(Color.rgb(235, 240, 237)) }, LinearLayout.LayoutParams(-1, dp(1)))
            }
        }
    }

    private fun describeOtherWeather(reading: HourlyTemperature): String {
        val parts = mutableListOf<String>()
        reading.dewPointC?.let { parts += String.format(Locale.getDefault(), "Dew %.1f°C", it) }
        reading.windSpeedKmh?.let { speed ->
            val gust = reading.windGustKmh?.let { String.format(Locale.getDefault(), " (gust %.0f)", it) }.orEmpty()
            parts += String.format(Locale.getDefault(), "Wind %.0f km/h%s", speed, gust)
        }
        reading.pressureHpa?.let { parts += String.format(Locale.getDefault(), "Pressure %.0f hPa", it) }
        reading.humidityPct?.let { parts += String.format(Locale.getDefault(), "RH %.0f%%", it) }
        reading.cloudCoverPct?.let { parts += String.format(Locale.getDefault(), "Cloud %.0f%%", it) }
        reading.precipitationMm?.let { parts += String.format(Locale.getDefault(), "Rain %.1f mm", it) }
        reading.surfacePressureHpa?.let { parts += String.format(Locale.getDefault(), "Surface pressure %.0f hPa", it) }
        reading.solarRadiationWm2?.let { parts += String.format(Locale.getDefault(), "Solar %.0f W/m²", it) }
        reading.apparentTemperatureC?.let { parts += String.format(Locale.getDefault(), "Feels-like %.1f°C", it) }
        reading.wetBulbTemperatureC?.let { parts += String.format(Locale.getDefault(), "Wet bulb %.1f°C", it) }
        reading.visibilityM?.let { parts += String.format(Locale.getDefault(), "Visibility %.1f km", it / 1000.0) }
        reading.showersMm?.let { parts += String.format(Locale.getDefault(), "Showers %.1f mm", it) }
        reading.snowfallCm?.let { parts += String.format(Locale.getDefault(), "Snow %.1f cm", it) }
        reading.cloudLowPct?.let { parts += String.format(Locale.getDefault(), "Low cloud %.0f%%", it) }
        reading.cloudMidPct?.let { parts += String.format(Locale.getDefault(), "Mid cloud %.0f%%", it) }
        reading.cloudHighPct?.let { parts += String.format(Locale.getDefault(), "High cloud %.0f%%", it) }
        reading.windDirectionDeg?.let { parts += String.format(Locale.getDefault(), "Wind direction %.0f°", it) }
        reading.soilTemperatureC?.let { parts += String.format(Locale.getDefault(), "Soil %.1f°C", it) }
        reading.soilMoisture01cm?.let { parts += String.format(Locale.getDefault(), "Soil moisture %.2f", it) }
        reading.vaporPressureDeficitKpa?.let { parts += String.format(Locale.getDefault(), "VPD %.2f kPa", it) }
        reading.evapotranspirationMm?.let { parts += String.format(Locale.getDefault(), "ET %.2f mm", it) }
        reading.et0Mm?.let { parts += String.format(Locale.getDefault(), "ET₀ %.2f mm", it) }
        reading.uvIndex?.let { parts += String.format(Locale.getDefault(), "UV %.1f", it) }
        reading.weatherCode?.let { parts += "WMO $it" }
        parts += "Air temperature: Open-Meteo Best Match"
        return parts.joinToString(" · ")
    }

    private fun syncNow(manual: Boolean) {
        if (syncInProgress) return
        val location = prefs.getString(AppPreferences.KEY_LOCATION, AppPreferences.DEFAULT_LOCATION)
            ?.trim().orEmpty().ifBlank { AppPreferences.DEFAULT_LOCATION }
        if (location.length < 2) {
            statusText.text = "Enter a postcode, town, or address first."
            return
        }
        syncInProgress = true
        syncButton.isEnabled = false
        syncButton.alpha = 0.7f
        val locationKey = AppPreferences.activeLocationKey(prefs, location)
        val initialImportNeeded = !prefs.getBoolean(AppPreferences.historyCompleteKey(locationKey), false)
        statusText.text = if (initialImportNeeded) {
            "Downloading the complete Open-Meteo historical archive and preparing the model…"
        } else if (manual) {
            "Auditing six months of hourly timestamps, repairing missing archive hours, and syncing the cloud model…"
        } else {
            "Refreshing weather data and updating the cloud model…"
        }
        executor.execute {
            try {
                val result = SyncRepository.sync(this, location, auditSixMonthHistory = manual)
                runOnUiThread {
                    syncInProgress = false
                    syncButton.isEnabled = true
                    syncButton.alpha = 1f
                    val importText = if (result.initialImportCompletedNow) {
                        "Initial 2000-present historical archive imported and used for model training"
                    } else {
                        "Recent Open-Meteo Forecast API hourly refresh completed"
                    }
                    val geoText = String.format(
                        Locale.getDefault(),
                        "%.4f°, %.4f° · %s m elevation",
                        result.locationProfile.latitude,
                        result.locationProfile.longitude,
                        result.locationProfile.elevationM?.let { String.format(Locale.getDefault(), "%.0f", it) } ?: "unknown"
                    )
                    locationSummaryText.text = result.resolvedAddress
                    val refreshWarning = result.recentUpdateWarning?.let {
                        " Yesterday-and-today refresh failed; historical learning is retained and the app will retry: $it"
                    }.orEmpty()
                    val integrityText = if (result.sixMonthCheckedHours > 0) {
                        " · six-month audit: ${result.sixMonthCheckedHours} hours checked, ${result.sixMonthRecoveredHours} restored, ${result.sixMonthMissingHoursAfter} gaps remaining"
                    } else ""
                    statusText.text = "${result.resolvedAddress} ($geoText): $importText · ${result.fetchedHours} new hourly rows (overlapping timestamps skipped)$integrityText · ${result.trainingExamples} cloud training examples · ${result.savedReadings} stored hourly records.$refreshWarning"
                    if (result.recentUpdateWarning == null) {
                        NotificationHelper.showSyncSuccess(this, result, source = if (manual) "manual" else "automatic")
                    }
                    refreshDashboard()
                }
            } catch (error: Exception) {
                runOnUiThread {
                    syncInProgress = false
                    syncButton.isEnabled = true
                    syncButton.alpha = 1f
                    statusText.text = "Sync failed: ${error.message ?: "please check your connection and try again."}"
                }
            }
        }
    }

    private fun searchAndSelectLocation(query: String, button: Button) {
        if (syncInProgress) {
            Toast.makeText(this, "Please let the current refresh finish first.", Toast.LENGTH_SHORT).show()
            return
        }
        button.isEnabled = false
        statusText.text = "Searching for matching places…"
        executor.execute {
            try {
                val matches = LocationGeocodingClient.search(query)
                runOnUiThread {
                    button.isEnabled = true
                    if (matches.isEmpty()) {
                        statusText.text = "No matching place found. Try adding its state and country."
                        AlertDialog.Builder(this)
                            .setTitle("No matching location")
                            .setMessage("Open-Meteo could not find that place. Try a more specific search, such as ‘Katoomba, NSW, Australia’.")
                            .setPositiveButton("OK", null)
                            .show()
                        return@runOnUiThread
                    }
                    val labels = matches.map { it.selectionLabel() }.toTypedArray()
                    AlertDialog.Builder(this)
                        .setTitle("Choose the correct place")
                        .setItems(labels) { _, index ->
                            chooseWeatherPoint(query, matches[index])
                        }
                        .setNegativeButton("Cancel") { _, _ -> statusText.text = "Location not changed." }
                        .show()
                }
            } catch (error: Exception) {
                runOnUiThread {
                    button.isEnabled = true
                    statusText.text = "Location search failed: ${error.message ?: "check your connection"}"
                }
            }
        }
    }

    /** Choose the data coordinates independently of the named town/postcode. */
    private fun chooseWeatherPoint(query: String, place: LocationGeocodingClient.Place) {
        AlertDialog.Builder(this)
            .setTitle("Choose Open-Meteo data location")
            .setMessage(
                "Automatic uses this place's coordinates and lets Open-Meteo Best Match select the model. Manual lets you choose a separate nearby weather location, such as Mount Boyce. Both modes use Open-Meteo."
            )
            .setPositiveButton("Automatic") { _, _ ->
                saveSelectedLocation(query, place, place, AppPreferences.WEATHER_POINT_AUTOMATIC)
            }
            .setNeutralButton("Manual…") { _, _ ->
                promptManualWeatherLocation(query, place)
            }
            .setNegativeButton("Cancel") { _, _ -> statusText.text = "Location not changed." }
            .show()
    }

    private fun promptManualWeatherLocation(
        query: String,
        place: LocationGeocodingClient.Place
    ) {
        val defaultStationQuery = if (query.equals(AppPreferences.DEFAULT_LOCATION, ignoreCase = true)) {
            "Mount Boyce, NSW, Australia"
        } else {
            ""
        }
        val stationInput = EditText(this).apply {
            hint = "Weather location, e.g. Mount Boyce, NSW"
            setText(defaultStationQuery)
            setSingleLine(true)
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_FLAG_CAP_SENTENCES
            setPadding(dp(12), dp(9), dp(12), dp(9))
        }
        AlertDialog.Builder(this)
            .setTitle("Choose manual weather location")
            .setMessage("Search Open-Meteo locations for the point you want the weather data to represent.")
            .setView(stationInput)
            .setPositiveButton("Search") { _, _ ->
                val stationQuery = stationInput.text.toString().trim()
                if (stationQuery.length < 2) {
                    Toast.makeText(this, "Enter a weather location.", Toast.LENGTH_SHORT).show()
                } else {
                    searchAndSelectManualWeatherLocation(query, place, stationQuery)
                }
            }
            .setNegativeButton("Back") { _, _ -> chooseWeatherPoint(query, place) }
            .show()
    }

    private fun searchAndSelectManualWeatherLocation(
        query: String,
        place: LocationGeocodingClient.Place,
        weatherQuery: String
    ) {
        statusText.text = "Searching for manual weather locations…"
        executor.execute {
            try {
                val matches = LocationGeocodingClient.search(weatherQuery)
                runOnUiThread {
                    if (matches.isEmpty()) {
                        statusText.text = "No matching manual weather location found."
                        AlertDialog.Builder(this)
                            .setTitle("No weather location found")
                            .setMessage("Open-Meteo could not find that place. Try a nearby town, named locality, or postcode.")
                            .setPositiveButton("Try again") { _, _ ->
                                promptManualWeatherLocation(query, place)
                            }
                            .setNegativeButton("Cancel", null)
                            .show()
                        return@runOnUiThread
                    }
                    val labels = matches.map { it.selectionLabel() }.toTypedArray()
                    AlertDialog.Builder(this)
                        .setTitle("Choose the manual weather location")
                        .setItems(labels) { _, index ->
                            saveSelectedLocation(query, place, matches[index], AppPreferences.WEATHER_POINT_MANUAL)
                        }
                        .setNegativeButton("Cancel") { _, _ -> statusText.text = "Location not changed." }
                        .show()
                }
            } catch (error: Exception) {
                runOnUiThread {
                    statusText.text = "Manual location search failed: ${error.message ?: "check your connection"}"
                    Toast.makeText(this, statusText.text, Toast.LENGTH_LONG).show()
                }
            }
        }
    }

    private fun saveSelectedLocation(
        query: String,
        place: LocationGeocodingClient.Place,
        weatherPlace: LocationGeocodingClient.Place,
        weatherPointMode: String
    ) {
        statusText.text = "Saving ${place.displayName}…"
        executor.execute {
            try {
                val elevation = weatherPlace.elevationM ?: runCatching {
                    OpenMeteoClient.fetchElevation(weatherPlace.latitude, weatherPlace.longitude)
                }.getOrNull()
                val locationKey: String
                val profile: LocationProfile
                val database = TemperatureDatabase(this)
                try {
                    val reusableProfile = database.getAllLocationProfiles().values.firstOrNull { candidate ->
                        val samePoint =
                            kotlin.math.abs(candidate.latitude - weatherPlace.latitude) <= 0.001 &&
                            kotlin.math.abs(candidate.longitude - weatherPlace.longitude) <= 0.001
                        val samePlace = candidate.geocodingId == place.id ||
                            (query.equals(AppPreferences.DEFAULT_LOCATION, ignoreCase = true) && candidate.geocodingId == 0L)
                        samePoint && samePlace
                    }
                    locationKey = reusableProfile?.locationKey
                        ?: AppPreferences.weatherDataLocationKey(place.id, weatherPlace.latitude, weatherPlace.longitude)
                    profile = place.toProfile(locationKey, query, elevation).copy(
                        latitude = weatherPlace.latitude,
                        longitude = weatherPlace.longitude,
                        elevationM = elevation,
                        timezoneId = weatherPlace.timezoneId
                    )
                    database.saveLocationProfile(profile)
                } finally {
                    database.close()
                }
                prefs.edit()
                    .putString(AppPreferences.KEY_LOCATION, query)
                    .putString(AppPreferences.KEY_ACTIVE_LOCATION_KEY, locationKey)
                    .putString(AppPreferences.timezoneKey(locationKey), profile.timezoneId)
                    .putString(AppPreferences.resolvedAddressKey(locationKey), profile.displayName)
                    .putString(AppPreferences.latitudeKey(locationKey), profile.latitude.toString())
                    .putString(AppPreferences.longitudeKey(locationKey), profile.longitude.toString())
                    .putString(AppPreferences.elevationKey(locationKey), profile.elevationM?.toString())
                    .putString(AppPreferences.weatherPointModeKey(locationKey), weatherPointMode)
                    .putString(AppPreferences.weatherPointNameKey(locationKey), weatherPlace.displayName)
                    .apply()
                HourlySyncScheduler.rescheduleForLocation(applicationContext)
                runOnUiThread {
                    showSettings(false)
                    refreshDashboard()
                    syncNow(manual = true)
                }
            } catch (error: Exception) {
                runOnUiThread {
                    statusText.text = "Could not save location: ${error.message ?: "please try again"}"
                }
            }
        }
    }

    private fun beginModelExport(shared: Boolean) {
        val location = prefs.getString(AppPreferences.KEY_LOCATION, AppPreferences.DEFAULT_LOCATION)
            ?.trim().orEmpty().ifBlank { AppPreferences.DEFAULT_LOCATION }
        val locationKey = AppPreferences.activeLocationKey(prefs, location)
        val database = TemperatureDatabase(this)
        val exportData = try {
            val model = database.getModel(if (shared) AppPreferences.SHARED_MODEL_KEY else locationKey)
            val profiles = database.getAllLocationProfiles()
            val profile = profiles[locationKey]
            if (model == null) null else Triple(model, profile, profiles.values.toList())
        } finally {
            database.close()
        }
        if (exportData == null) {
            Toast.makeText(this, if (shared) "The shared model is not trained yet." else "This location's model is not trained yet.", Toast.LENGTH_LONG).show()
            return
        }
        val (model, profile, allProfiles) = exportData
        val timezoneId = profile?.timezoneId
            ?: prefs.getString(AppPreferences.timezoneKey(locationKey), ZoneId.systemDefault().id)
            ?: ZoneId.systemDefault().id
        try {
            val profilesForExport = if (shared) allProfiles else listOfNotNull(profile)
            val zipBytes = WeatherModelExport.toZip(
                context = this,
                model = model,
                modelScope = if (shared) "shared" else "location",
                locationLabel = if (shared) "Shared model" else (profile?.displayName ?: location),
                timezoneId = timezoneId,
                defaultLocation = profile,
                trainingLocations = profilesForExport
            )
            val safeName = (profile?.name ?: location).lowercase(Locale.ROOT)
                .replace(Regex("[^a-z0-9]+"), "_").trim('_').take(36).ifBlank { "location" }
            pendingModelExportZip = zipBytes
            pendingModelExportFilename = if (shared) "templearn_shared_model_v3.zip" else "templearn_${safeName}_model_v3.zip"
            val intent = Intent(Intent.ACTION_CREATE_DOCUMENT).apply {
                addCategory(Intent.CATEGORY_OPENABLE)
                type = "application/zip"
                putExtra(Intent.EXTRA_TITLE, pendingModelExportFilename)
            }
            @Suppress("DEPRECATION")
            startActivityForResult(intent, REQUEST_EXPORT_MODEL)
        } catch (error: Exception) {
            Toast.makeText(this, "Model package could not be prepared: ${error.message ?: "export error"}", Toast.LENGTH_LONG).show()
        }
    }

    @Deprecated("Deprecated by Activity Result APIs; retained for broad Android compatibility.")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        super.onActivityResult(requestCode, resultCode, data)
        if (requestCode != REQUEST_EXPORT_MODEL) return
        val zipBytes = pendingModelExportZip
        pendingModelExportZip = null
        val filename = pendingModelExportFilename ?: "templearn_model_v3.zip"
        pendingModelExportFilename = null
        val uri = data?.data
        if (resultCode != RESULT_OK || uri == null || zipBytes == null) return
        try {
            contentResolver.openOutputStream(uri, "w")?.use { it.write(zipBytes) }
                ?: throw java.io.IOException("Android could not open the selected destination.")
            Toast.makeText(this, "Model package exported: $filename", Toast.LENGTH_LONG).show()
        } catch (error: Exception) {
            Toast.makeText(this, "Model export failed: ${error.message ?: "write error"}", Toast.LENGTH_LONG).show()
        }
    }

    private fun requestNotificationPermissionIfNeeded(): Boolean {
        if (Build.VERSION.SDK_INT < 33) return false
        if (checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED) return false
        if (prefs.getBoolean(AppPreferences.KEY_NOTIFICATION_PERMISSION_REQUESTED, false)) return false

        AlertDialog.Builder(this)
            .setTitle("Enable weather update notifications?")
            .setMessage("TempLearn can notify you when the cloud has refreshed hourly weather, verified forecasts and updated its learning model.")
            .setPositiveButton("Enable") { _, _ ->
                prefs.edit().putBoolean(AppPreferences.KEY_NOTIFICATION_PERMISSION_REQUESTED, true).apply()
                requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), REQUEST_POST_NOTIFICATIONS)
            }
            .setNegativeButton("Not now") { _, _ ->
                prefs.edit().putBoolean(AppPreferences.KEY_NOTIFICATION_PERMISSION_REQUESTED, true).apply()
                rootContainer.post { maybePromptExactHourlyAlarmAccess() }
            }
            .show()
        return true
    }

    private fun maybePromptExactHourlyAlarmAccess() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) return
        val alarmManager = getSystemService(Context.ALARM_SERVICE) as AlarmManager
        if (alarmManager.canScheduleExactAlarms()) return
        if (prefs.getBoolean(KEY_EXACT_HOURLY_ALARM_PROMPTED, false)) return

        prefs.edit().putBoolean(KEY_EXACT_HOURLY_ALARM_PROMPTED, true).apply()
        AlertDialog.Builder(this)
            .setTitle("Enable exact hourly updates?")
            .setMessage("Android requires Alarms & reminders access for TempLearn to refresh at exactly the start of each local hour. Without it, Android may delay an hourly refresh by up to an hour.")
            .setPositiveButton("Open Alarms & reminders") { _, _ ->
                openExactHourlyAlarmSettings()
            }
            .setNegativeButton("Use flexible timing", null)
            .show()
    }

    private fun openExactHourlyAlarmSettings() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) {
            Toast.makeText(this, "Exact hourly timing is available automatically on this Android version.", Toast.LENGTH_SHORT).show()
            return
        }
        val alarmManager = getSystemService(Context.ALARM_SERVICE) as AlarmManager
        if (alarmManager.canScheduleExactAlarms()) {
            HourlySyncScheduler.scheduleNext(applicationContext)
            Toast.makeText(this, "Exact hourly refresh is already enabled.", Toast.LENGTH_SHORT).show()
            return
        }
        try {
            startActivity(
                Intent(Settings.ACTION_REQUEST_SCHEDULE_EXACT_ALARM).apply {
                    data = Uri.parse("package:$packageName")
                }
            )
        } catch (error: Exception) {
            Toast.makeText(this, "Could not open Alarms & reminders settings: ${error.message ?: "settings unavailable"}", Toast.LENGTH_LONG).show()
        }
    }

    override fun onRequestPermissionsResult(
        requestCode: Int,
        permissions: Array<out String>,
        grantResults: IntArray
    ) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        if (requestCode == REQUEST_POST_NOTIFICATIONS) {
            rootContainer.post { maybePromptExactHourlyAlarmAccess() }
            return
        }
        if (requestCode == REQUEST_BACKGROUND_TEST_NOTIFICATIONS) {
            if (grantResults.firstOrNull() == PackageManager.PERMISSION_GRANTED) {
                startBackgroundNotificationTest()
            } else {
                Toast.makeText(
                    this,
                    "Notification permission was denied; the background alert test cannot display alerts.",
                    Toast.LENGTH_LONG
                ).show()
            }
        }
    }

    private fun startBackgroundNotificationTest() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
            checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
        ) {
            Toast.makeText(
                this,
                "Allow notifications, then tap Start again.",
                Toast.LENGTH_LONG
            ).show()
            requestPermissions(
                arrayOf(Manifest.permission.POST_NOTIFICATIONS),
                REQUEST_BACKGROUND_TEST_NOTIFICATIONS
            )
            return
        }

        val notificationManager = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        if (!notificationManager.areNotificationsEnabled()) {
            AlertDialog.Builder(this)
                .setTitle("TempLearn notifications are blocked")
                .setMessage("Enable app notifications in Android settings to see the five-second test alerts.")
                .setPositiveButton("Open notification settings") { _, _ ->
                    startActivity(
                        Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).apply {
                            putExtra(Settings.EXTRA_APP_PACKAGE, packageName)
                        }
                    )
                }
                .setNegativeButton("Cancel", null)
                .show()
            return
        }

        val serviceIntent = Intent(this, BackgroundNotificationTestService::class.java).apply {
            action = BackgroundNotificationTestService.ACTION_START
        }
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                startForegroundService(serviceIntent)
            } else {
                startService(serviceIntent)
            }
            Toast.makeText(this, "Background notification test started.", Toast.LENGTH_SHORT).show()
        } catch (error: Exception) {
            Toast.makeText(
                this,
                "Could not start background test: ${error.message ?: "service error"}",
                Toast.LENGTH_LONG
            ).show()
        }
    }

    private fun stopBackgroundNotificationTest() {
        val stopped = stopService(Intent(this, BackgroundNotificationTestService::class.java))
        Toast.makeText(
            this,
            if (stopped) "Background notification test stopped." else "No background test was running.",
            Toast.LENGTH_SHORT
        ).show()
    }

    private fun shouldAutoSync(): Boolean {
        val location = prefs.getString(AppPreferences.KEY_LOCATION, AppPreferences.DEFAULT_LOCATION)
            ?.takeIf { it.isNotBlank() } ?: return true
        val key = AppPreferences.activeLocationKey(prefs, location)
        if (!prefs.getBoolean(AppPreferences.historyCompleteKey(key), false)) return true
        val lastSync = prefs.getLong(AppPreferences.syncTimeKey(key), 0L)
        if (lastSync == 0L || Instant.now().epochSecond - lastSync > 6L * 60L * 60L) return true
        val db = TemperatureDatabase(this)
        return try {
            val saved = db.getSavedCount(key)
            saved == 0 ||
                db.getModel(key) == null ||
                db.getModel(AppPreferences.SHARED_MODEL_KEY) == null
        } finally {
            db.close()
        }
    }

    private fun scheduleHourlySync() = HourlySyncScheduler.ensureScheduled(applicationContext)

    private fun newCard(color: Int = Color.WHITE): LinearLayout = LinearLayout(this).apply {
        orientation = LinearLayout.VERTICAL
        setPadding(dp(17), dp(17), dp(17), dp(17))
        background = roundedDrawable(color, 20)
        elevation = dp(1).toFloat()
    }

    private fun cardLayoutParams() = LinearLayout.LayoutParams(-1, -2).apply { bottomMargin = dp(15) }

    private fun addText(
        parent: LinearLayout,
        text: String,
        sizeSp: Float,
        color: Int,
        bold: Boolean
    ): TextView = TextView(this).apply {
        this.text = text
        setTextSize(TypedValue.COMPLEX_UNIT_SP, sizeSp)
        setTextColor(color)
        if (bold) typeface = Typeface.create("sans-serif-medium", Typeface.BOLD)
        else typeface = Typeface.create("sans-serif", Typeface.NORMAL)
        includeFontPadding = true
        parent.addView(this, LinearLayout.LayoutParams(-1, -2))
    }

    private fun addSpacer(parent: LinearLayout, heightDp: Int) {
        parent.addView(View(this), LinearLayout.LayoutParams(1, dp(heightDp)))
    }

    private fun roundedDrawable(fillColor: Int, radiusDp: Int, strokeColor: Int? = null): GradientDrawable =
        GradientDrawable().apply {
            shape = GradientDrawable.RECTANGLE
            setColor(fillColor)
            cornerRadius = dp(radiusDp).toFloat()
            if (strokeColor != null) setStroke(dp(1), strokeColor)
        }

    private fun dp(value: Int): Int = (value * resources.displayMetrics.density).toInt()

    companion object {
        private const val REQUEST_POST_NOTIFICATIONS = 104
        private const val REQUEST_BACKGROUND_TEST_NOTIFICATIONS = 105
        private const val KEY_EXACT_HOURLY_ALARM_PROMPTED = "exact_hourly_alarm_prompted_v1"
        private const val REQUEST_EXPORT_MODEL = 7412
    }

    private class TemperatureChartView(context: Context) : View(context) {
        private var readings: List<HourlyTemperature> = emptyList()
        private val gridPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            color = Color.rgb(229, 237, 233)
            strokeWidth = dpValue(1f)
            style = Paint.Style.STROKE
        }
        private val curvePaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            color = Color.rgb(8, 127, 107)
            strokeWidth = dpValue(2.8f)
            style = Paint.Style.STROKE
            strokeCap = Paint.Cap.ROUND
            strokeJoin = Paint.Join.ROUND
        }
        private val dotPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            color = Color.rgb(8, 127, 107)
            style = Paint.Style.FILL
        }
        private val textPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            color = Color.rgb(105, 126, 121)
            textSize = dpValue(10f)
            typeface = Typeface.create("sans-serif-medium", Typeface.NORMAL)
        }

        fun setReadings(newReadings: List<HourlyTemperature>) {
            readings = newReadings.toList()
            invalidate()
        }

        override fun onDraw(canvas: Canvas) {
            super.onDraw(canvas)
            if (readings.isEmpty()) {
                textPaint.textSize = dpValue(12f)
                canvas.drawText("Hourly temperature appears here after sync", dpValue(6f), height / 2f, textPaint)
                textPaint.textSize = dpValue(10f)
                return
            }
            val left = dpValue(31f)
            val right = width.toFloat() - dpValue(8f)
            val top = dpValue(13f)
            val bottom = height.toFloat() - dpValue(15f)
            val minimum = readings.minOf { it.temperatureC }
            val maximum = readings.maxOf { it.temperatureC }
            val padding = max(1.0, (maximum - minimum) * 0.15)
            val low = floor(minimum - padding)
            val high = ceil(maximum + padding).let { if (it <= low) low + 2.0 else it }
            val range = high - low

            for (line in 0..3) {
                val y = top + (bottom - top) * line / 3f
                canvas.drawLine(left, y, right, y, gridPaint)
                val value = high - range * line / 3.0
                canvas.drawText(String.format(Locale.getDefault(), "%.0f°", value), 0f, y + dpValue(3f), textPaint)
            }

            val path = Path()
            val xSpan = max(1, readings.size - 1)
            readings.forEachIndexed { index, reading ->
                val x = left + (right - left) * index / xSpan.toFloat()
                val y = bottom - ((reading.temperatureC - low) / range).toFloat() * (bottom - top)
                if (index == 0) path.moveTo(x, y) else path.lineTo(x, y)
                if (index == 0 || index == readings.lastIndex) canvas.drawCircle(x, y, dpValue(3.5f), dotPaint)
            }
            canvas.drawPath(path, curvePaint)
        }

        private fun dpValue(value: Float): Float = value * resources.displayMetrics.density
    }

}
