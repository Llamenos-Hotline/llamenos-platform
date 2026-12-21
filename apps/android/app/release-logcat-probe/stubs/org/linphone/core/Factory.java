package org.linphone.core;

/** AppLog.init() also switches the Linphone SDK's logcat output; there is no SDK here. */
public abstract class Factory {
    public static Factory instance() { return new Factory() {}; }
    public void enableLogcatLogs(boolean enable) {}
}
