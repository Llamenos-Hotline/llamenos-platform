package android.security;

/** OkHttp asks this before the probe's cleartext loopback request. */
public class NetworkSecurityPolicy {
    public static NetworkSecurityPolicy getInstance() { return new NetworkSecurityPolicy(); }
    public boolean isCleartextTrafficPermitted() { return true; }
    public boolean isCleartextTrafficPermitted(String hostname) { return true; }
}
