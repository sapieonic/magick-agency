package com.magickagency.agent

/**
 * What `MainActivity` keeps of a launch from outside the ring (F28, SEC141). It is exported (the
 * launcher, the invite App Link), so another app can start it with an explicit intent carrying any
 * data. Android-free, so the rule is JVM-tested.
 */
object LaunchRules {
    /** go_router's invite route (`Routes.invitePattern`): one token segment, an optional slash. */
    private val INVITE_PATH = Regex("^/agency/join/[^/]+/?$")

    /**
     * Whether a launch's data may reach Flutter's deep linking (`flutter_deeplinking_enabled`, which
     * hands go_router the whole URI): only an https invite link, the one link the app is opened
     * with (the email's App Link). Any other data is dropped, and the app opens where it would
     * from the launcher.
     */
    fun keepsData(scheme: String?, path: String?): Boolean =
        scheme.equals("https", ignoreCase = true) && path != null && INVITE_PATH.matches(path)
}
