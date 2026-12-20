package com.abdelfattah.watchroom;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertTrue;

import android.content.Context;
import android.net.Uri;
import android.webkit.WebResourceResponse;

import androidx.test.core.app.ApplicationProvider;
import androidx.webkit.WebViewAssetLoader;

import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.annotation.Config;

import java.io.InputStream;
import java.lang.reflect.Field;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Runs the real WebViewAssetLoader against the real assets in this app and asks it for exactly
 * the URL MainActivity loads. This is the check that was missing when the app shipped broken:
 * the page loaded nothing because a link pointed outside the asset prefix.
 *
 * Run: ./gradlew testDebugUnitTest
 */
@RunWith(RobolectricTestRunner.class)
@Config(sdk = 30)
public class AssetLoaderTest {

    private static final String START_URL = "https://appassets.androidplatform.net/assets/www/index.html";
    private static final String PREFIX = "/assets/";

    private WebViewAssetLoader loader() {
        Context context = ApplicationProvider.getApplicationContext();
        return new WebViewAssetLoader.Builder()
                .addPathHandler(PREFIX, new WebViewAssetLoader.AssetsPathHandler(context))
                .build();
    }

    private static String read(WebResourceResponse response) throws Exception {
        assertNotNull("loader returned no response", response);
        InputStream stream = response.getData();
        assertNotNull("response has no stream", stream);
        StringBuilder out = new StringBuilder();
        byte[] buffer = new byte[8192];
        int n;
        while ((n = stream.read(buffer)) > 0) out.append(new String(buffer, 0, n, StandardCharsets.UTF_8));
        stream.close();
        return out.toString();
    }

    /** the URL the app actually loads must come back from the loader, not from the network */
    @Test
    public void startUrlIsServedFromAssets() throws Exception {
        WebResourceResponse response = loader().shouldInterceptRequest(Uri.parse(START_URL));
        String html = read(response);
        assertTrue("served page is not the app", html.contains("سينما السلاحف"));
        assertTrue("served page has no host link", html.contains("host.html"));
    }

    /** and the constant in the activity has to be the same URL the test just proved */
    @Test
    public void activityStartUrlMatches() throws Exception {
        Field field = MainActivity.class.getDeclaredField("START_URL");
        field.setAccessible(true);
        assertEquals("MainActivity loads a different url than the one proven here",
                START_URL, field.get(null));
    }

    /** every page and script the app links to is served too */
    @Test
    public void everyLinkedAssetIsServed() throws Exception {
        WebViewAssetLoader loader = loader();
        List<String> missing = new ArrayList<>();
        List<String> urls = new ArrayList<>();

        collect(loader, START_URL, urls, missing, 0);

        assertTrue("no urls collected", urls.size() > 5);
        assertTrue("not served from assets: " + missing, missing.isEmpty());
    }

    private void collect(WebViewAssetLoader loader, String pageUrl, List<String> urls,
                         List<String> missing, int depth) throws Exception {
        if (depth > 2 || urls.contains(pageUrl)) return;
        urls.add(pageUrl);
        String body = read(loader.shouldInterceptRequest(Uri.parse(pageUrl)));

        Matcher m = Pattern.compile("(?:href|src)\\s*=\\s*\"([^\"]+)\"").matcher(body);
        while (m.find()) {
            String target = m.group(1);
            if (target.startsWith("#") || target.startsWith("data:") || target.startsWith("http")) continue;
            String resolved = new java.net.URL(new java.net.URL(pageUrl), target).toString();
            if (!urls.contains(resolved)) {
                WebResourceResponse res = loader.shouldInterceptRequest(Uri.parse(resolved));
                if (res == null || res.getData() == null) missing.add(resolved);
                else {
                    urls.add(resolved);
                    if (resolved.endsWith(".html")) collect(loader, resolved, urls, missing, depth + 1);
                }
            }
        }

        // links built in javascript must stay inside the app directory
        Matcher js = Pattern.compile("\\.href\\s*=\\s*['\"]/(?!/)[^'\"]*['\"]").matcher(body);
        while (js.find()) missing.add("absolute link in " + pageUrl + ": " + js.group());
    }
}
