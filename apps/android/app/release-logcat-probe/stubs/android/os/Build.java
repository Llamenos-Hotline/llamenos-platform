package android.os;

/** OkHttp picks its Android platform by SDK level; 29 selects Android10Platform. */
public class Build {
    public static class VERSION {
        public static final int SDK_INT = Integer.parseInt("29");
    }
}
