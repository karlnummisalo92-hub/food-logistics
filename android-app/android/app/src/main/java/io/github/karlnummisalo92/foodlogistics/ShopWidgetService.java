package io.github.karlnummisalo92.foodlogistics;

import android.appwidget.AppWidgetManager;
import android.content.Context;
import android.content.Intent;
import android.widget.RemoteViews;
import android.widget.RemoteViewsService;
import java.util.ArrayList;
import java.util.List;
import org.json.JSONArray;
import org.json.JSONObject;

/** The rows of the widget's list: the chosen shopping list's items still to buy, sub-items indented. */
public class ShopWidgetService extends RemoteViewsService {
    @Override
    public RemoteViewsFactory onGetViewFactory(Intent intent) {
        return new Rows(getApplicationContext(), intent.getIntExtra(AppWidgetManager.EXTRA_APPWIDGET_ID, 0));
    }

    static class Rows implements RemoteViewsFactory {
        private final Context c;
        private final int wid;
        private final List<String> text = new ArrayList<>();
        private final List<Integer> indent = new ArrayList<>();
        private String listId = "";

        Rows(Context c, int wid) { this.c = c; this.wid = wid; }

        @Override public void onCreate() {}
        @Override public void onDestroy() {}

        @Override
        public void onDataSetChanged() {
            text.clear(); indent.clear(); listId = "";
            JSONArray ls = ShopWidget.lists(c);
            int si = ShopWidget.selected(c, wid);
            if (si < 0) return;
            JSONObject l = ls.optJSONObject(si);
            listId = l.optString("id");
            JSONArray items = l.optJSONArray("items");
            if (items == null) return;
            for (int i = 0; i < items.length(); i++) {
                JSONObject it = items.optJSONObject(i);
                if (it == null) continue;
                text.add(it.optString("t"));
                indent.add(Math.max(0, Math.min(4, it.optInt("i", 0))));
            }
        }

        @Override public int getCount() { return text.size(); }

        @Override
        public RemoteViews getViewAt(int p) {
            RemoteViews r = new RemoteViews(c.getPackageName(), R.layout.widget_item);
            if (p >= text.size()) return r;
            float d = c.getResources().getDisplayMetrics().density;
            r.setTextViewText(R.id.text, "\u25CB  " + text.get(p));
            r.setViewPadding(R.id.text, (int) ((14 + indent.get(p) * 18) * d), (int) (7 * d), (int) (12 * d), (int) (7 * d));
            r.setOnClickFillInIntent(R.id.text, new Intent().putExtra(ShopWidget.EXTRA_LIST, listId));
            return r;
        }

        @Override public RemoteViews getLoadingView() { return null; }
        @Override public int getViewTypeCount() { return 1; }
        @Override public long getItemId(int p) { return p; }
        @Override public boolean hasStableIds() { return false; }
    }
}
