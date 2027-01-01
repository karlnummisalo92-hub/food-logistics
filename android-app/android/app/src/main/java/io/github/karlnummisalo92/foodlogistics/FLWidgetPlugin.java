package io.github.karlnummisalo92.foodlogistics;

import android.content.Intent;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

/**
 * The web app sends its shopping lists here (update), and the widget's taps come back as an "openList" event.
 */
@CapacitorPlugin(name = "FLWidget")
public class FLWidgetPlugin extends Plugin {

    @Override
    public void load() { handle(getActivity().getIntent()); }

    @Override
    protected void handleOnNewIntent(Intent intent) {
        super.handleOnNewIntent(intent);
        handle(intent);
    }

    private void handle(Intent i) {
        if (i == null) return;
        String id = i.getStringExtra(ShopWidget.EXTRA_LIST);
        if (id == null) return;
        i.removeExtra(ShopWidget.EXTRA_LIST);
        JSObject o = new JSObject();
        o.put("id", id);
        notifyListeners("openList", o, true); // kept until the page listens, also when the app starts from the widget
    }

    @PluginMethod
    public void update(PluginCall call) {
        String d = call.getString("data");
        if (d == null) { call.reject("data puuttuu"); return; }
        ShopWidget.prefs(getContext()).edit().putString("data", d).apply();
        ShopWidget.updateAll(getContext());
        call.resolve();
    }
}
