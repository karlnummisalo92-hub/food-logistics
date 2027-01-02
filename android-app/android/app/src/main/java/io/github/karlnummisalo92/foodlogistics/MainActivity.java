package io.github.karlnummisalo92.foodlogistics;

import android.os.Bundle;
import androidx.activity.EdgeToEdge;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        // the app's own plugins: Google sign-in on the phone, and the shopping list widget
        registerPlugin(FLAuthPlugin.class);
        registerPlugin(FLWidgetPlugin.class);
        registerPlugin(FLScreenPlugin.class); // turning of the view, from the settings
        super.onCreate(savedInstanceState);
        EdgeToEdge.enable(this);
        FLScreenPlugin.apply(this);
    }
}
