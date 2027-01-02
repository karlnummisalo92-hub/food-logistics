package io.github.karlnummisalo92.foodlogistics;

import android.app.Activity;
import android.content.Context;
import android.content.SharedPreferences;
import android.content.pm.ActivityInfo;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

/**
 * Turning of the view, chosen in the app's settings and kept on the phone:
 * "" follows the phone's own auto-rotate setting, "auto" always turns with the phone,
 * "portrait" stays upright, "landscape" stays sideways.
 */
@CapacitorPlugin(name = "FLScreen")
public class FLScreenPlugin extends Plugin {

    static SharedPreferences prefs(Context c) { return c.getSharedPreferences("fl_screen", Context.MODE_PRIVATE); }

    static void apply(Activity a) {
        String m = prefs(a).getString("rot", "");
        int o;
        switch (m) {
            case "auto": o = ActivityInfo.SCREEN_ORIENTATION_FULL_SENSOR; break;
            case "portrait": o = ActivityInfo.SCREEN_ORIENTATION_SENSOR_PORTRAIT; break;
            case "landscape": o = ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE; break;
            default: o = ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED;
        }
        a.setRequestedOrientation(o);
    }

    @PluginMethod
    public void setRotation(PluginCall call) {
        String m = call.getString("mode", "");
        prefs(getContext()).edit().putString("rot", m).apply();
        getActivity().runOnUiThread(() -> apply(getActivity()));
        call.resolve();
    }
}
