package org.llamenos.hotline.ui.components

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class ImeAllowlistTest {
    @Test
    fun `system and open-source keyboards are recognised`() {
        assertTrue(ImeAllowlist.isRecognized("com.google.android.inputmethod.latin/com.android.inputmethod.latin.LatinIME"))
        assertTrue(ImeAllowlist.isRecognized("com.samsung.android.honeyboard/.service.HoneyBoardService"))
        assertTrue(ImeAllowlist.isRecognized("helium314.keyboard.latin/.LatinIME".replace("helium314.keyboard.latin", "helium314.keyboard")))
    }

    @Test
    fun `an unknown keyboard, an assistive one or none at all is not recognised`() {
        assertFalse(ImeAllowlist.isRecognized("com.swiftkey.swiftkeyapp/.SwiftKeyIME"))
        assertFalse(ImeAllowlist.isRecognized("com.example.aac/.SwitchKeyboard"))
        assertFalse(ImeAllowlist.isRecognized(null))
    }

    @Test
    fun `a package that merely starts with an allowed one is not recognised`() {
        assertFalse(ImeAllowlist.isRecognized("com.google.android.inputmethod.latin.evil/.X"))
    }

    @Test
    fun `the package is the part before the slash`() {
        assertEquals("a.b", ImeAllowlist.packageOf("a.b/.C"))
    }
}
