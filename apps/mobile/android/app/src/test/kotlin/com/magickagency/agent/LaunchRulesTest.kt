package com.magickagency.agent

import kotlin.test.Test
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class LaunchRulesTest {
    @Test
    fun anInviteLinkIsKept() {
        assertTrue(LaunchRules.keepsData("https", "/agency/join/abc123"))
        assertTrue(LaunchRules.keepsData("HTTPS", "/agency/join/abc123/"))
    }

    @Test
    fun anyOtherPathIsDropped() {
        // Another app's explicit intent must not open an in-app screen (SEC141).
        assertFalse(LaunchRules.keepsData("https", "/home/station/camp-1"))
        assertFalse(LaunchRules.keepsData("https", "/preflight/camp-1"))
        assertFalse(LaunchRules.keepsData("https", "/phone"))
        assertFalse(LaunchRules.keepsData("https", "/agency/join/"))
        assertFalse(LaunchRules.keepsData("https", "/agency/join/abc/../../home"))
        assertFalse(LaunchRules.keepsData("https", "/agency/joined/abc"))
        assertFalse(LaunchRules.keepsData("https", null))
    }

    @Test
    fun onlyHttps() {
        assertFalse(LaunchRules.keepsData("http", "/agency/join/abc123"))
        assertFalse(LaunchRules.keepsData("magick", "/agency/join/abc123"))
        assertFalse(LaunchRules.keepsData(null, "/agency/join/abc123"))
    }
}
