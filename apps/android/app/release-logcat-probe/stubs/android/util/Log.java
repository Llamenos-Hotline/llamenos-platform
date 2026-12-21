package android.util;

import java.util.ArrayList;
import java.util.Collections;
import java.util.List;

/** Stands in for logcat: records every write so the probe can require there were none. */
public final class Log {
    public static final int VERBOSE = 2;
    public static final int DEBUG = 3;
    public static final int INFO = 4;
    public static final int WARN = 5;
    public static final int ERROR = 6;
    public static final int ASSERT = 7;

    public static final List<String> WRITES = Collections.synchronizedList(new ArrayList<>());

    /** A device's default for a tag nobody has configured: INFO and above. */
    public static boolean isLoggable(String tag, int level) { return level >= INFO; }

    public static int println(int priority, String tag, String msg) { WRITES.add(tag + ": " + msg); return 0; }
    public static int v(String tag, String msg) { return println(VERBOSE, tag, msg); }
    public static int v(String tag, String msg, Throwable tr) { return println(VERBOSE, tag, msg); }
    public static int d(String tag, String msg) { return println(DEBUG, tag, msg); }
    public static int d(String tag, String msg, Throwable tr) { return println(DEBUG, tag, msg); }
    public static int i(String tag, String msg) { return println(INFO, tag, msg); }
    public static int i(String tag, String msg, Throwable tr) { return println(INFO, tag, msg); }
    public static int w(String tag, String msg) { return println(WARN, tag, msg); }
    public static int w(String tag, String msg, Throwable tr) { return println(WARN, tag, msg); }
    public static int e(String tag, String msg) { return println(ERROR, tag, msg); }
    public static int e(String tag, String msg, Throwable tr) { return println(ERROR, tag, msg); }
    public static String getStackTraceString(Throwable tr) { return tr == null ? "" : tr.toString(); }
}
