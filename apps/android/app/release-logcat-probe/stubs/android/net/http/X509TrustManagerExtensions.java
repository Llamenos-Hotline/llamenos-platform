package android.net.http;

import java.security.cert.X509Certificate;
import java.util.List;
import javax.net.ssl.X509TrustManager;

/** OkHttpClient builds its certificate chain cleaner from this; the probe never does TLS. */
public class X509TrustManagerExtensions {
    public X509TrustManagerExtensions(X509TrustManager trustManager) {}

    public List<X509Certificate> checkServerTrusted(X509Certificate[] chain, String authType, String host) {
        return List.of(chain);
    }
}
