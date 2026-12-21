package org.llamenos.hotline.releaselogcat;

import android.util.Log;
import java.io.BufferedReader;
import java.io.IOException;
import java.io.InputStreamReader;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.Set;
import java.util.TreeSet;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.logging.Level;
import java.util.logging.LogManager;
import java.util.logging.Logger;
import okhttp3.Call;
import okhttp3.Callback;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.Response;
import org.llamenos.hotline.logging.AppLog;

/**
 * Run by the checkReleaseOkHttpLogcat Gradle task against R8's output: the release build's
 * AppLog and OkHttp, minified with the app's ProGuard rules (#3916). Throws, naming every
 * failure, when OkHttp can still reach logcat; otherwise writes its result to the file named
 * by the first argument.
 */
public final class ReleaseLogcatProbe {

    private static final List<String> FAILURES = new ArrayList<>();

    public static void main(String[] args) throws Exception {
        AppLog.INSTANCE.init();

        // A logger OkHttp routes to logcat is one it gave a handler to; the root logger's
        // handler is the JVM's own. AppLog silences loggers by name, so the two sets differ
        // as soon as a name AppLog lists is not the name OkHttp uses.
        Set<String> routed = new TreeSet<>();
        Set<String> loud = new TreeSet<>();
        Set<String> stale = new TreeSet<>();
        for (String name : Collections.list(LogManager.getLogManager().getLoggerNames())) {
            if (name.isEmpty()) continue;
            Logger logger = Logger.getLogger(name);
            boolean handled = logger.getHandlers().length > 0;
            boolean off = Level.OFF.equals(logger.getLevel());
            if (handled) routed.add(name);
            if (handled && !off) loud.add(name + "=" + logger.getLevel());
            if (!handled && off) stale.add(name);
        }
        check(!routed.isEmpty(), "OkHttp configured no logger: the probe is not running its Android platform");
        check(loud.isEmpty(), "OkHttp loggers still reach logcat: " + loud + " (of " + routed.size() + ")");
        check(stale.isEmpty(), "AppLog silences loggers OkHttp does not use: " + stale);

        failAsyncCall();
        check(Log.WRITES.isEmpty(), "OkHttp wrote to logcat " + Log.WRITES.size() + " time(s) past its loggers");

        if (!FAILURES.isEmpty()) throw new AssertionError(String.join("\n", FAILURES));
        Files.writeString(
            Path.of(args[0]),
            "release logcat: " + routed.size() + " OkHttp loggers off, a failed async call logged nothing");
    }

    /**
     * An async call whose response callback fails: OkHttp reports that through Platform.log(),
     * which on Android writes to logcat directly, whatever the loggers' levels are.
     */
    private static void failAsyncCall() throws Exception {
        OkHttpClient client = new OkHttpClient();
        AtomicBoolean failedInCallback = new AtomicBoolean();
        try (ServerSocket server = new ServerSocket(0, 1, InetAddress.getByName("127.0.0.1"))) {
            server.setSoTimeout(30_000);
            Request request = new Request.Builder().url("http://127.0.0.1:" + server.getLocalPort() + "/").build();
            client.newCall(request).enqueue(new Callback() {
                @Override public void onFailure(Call call, IOException e) {}

                @Override public void onResponse(Call call, Response response) throws IOException {
                    response.close();
                    failedInCallback.set(true);
                    throw new IOException("probe");
                }
            });
            try (Socket socket = server.accept()) {
                BufferedReader in = new BufferedReader(
                    new InputStreamReader(socket.getInputStream(), StandardCharsets.US_ASCII));
                for (String line = in.readLine(); line != null && !line.isEmpty(); line = in.readLine()) {}
                socket.getOutputStream().write(
                    "HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                        .getBytes(StandardCharsets.US_ASCII));
                socket.getOutputStream().flush();
                // Terminates only after the call's runnable, and so its error handling, is done.
                client.dispatcher().executorService().shutdown();
                boolean done = client.dispatcher().executorService().awaitTermination(30, TimeUnit.SECONDS);
                check(done && failedInCallback.get(), "the probe's async call did not reach its failing callback");
            }
        }
    }

    private static void check(boolean condition, String failure) {
        if (!condition) FAILURES.add("release logcat: " + failure);
    }
}
