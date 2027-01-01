package io.github.karlnummisalo92.foodlogistics;

import android.app.PendingIntent;
import android.appwidget.AppWidgetManager;
import android.appwidget.AppWidgetProvider;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.net.Uri;
import android.view.View;
import android.widget.RemoteViews;
import org.json.JSONArray;
import org.json.JSONObject;

/**
 * Home screen widget: the shopping lists as buttons (as in the app) and the chosen list's items still to buy.
 * Tapping another list's button shows that list; tapping the chosen one, or an item, opens the list in the app.
 * The lists come from the app (FLWidgetPlugin) each time they change while it is open.
 */
public class ShopWidget extends AppWidgetProvider {
    static final String EXTRA_LIST = "fl_list";
    static final String ACTION_PICK = "io.github.karlnummisalo92.foodlogistics.WIDGET_PICK";
    static final String ACTION_OPEN = "io.github.karlnummisalo92.foodlogistics.WIDGET_OPEN";
    static final int CHIPS = 3;

    static SharedPreferences prefs(Context c) { return c.getSharedPreferences("fl_widget", Context.MODE_PRIVATE); }

    static JSONObject data(Context c) {
        try { return new JSONObject(prefs(c).getString("data", "{}")); } catch (Exception e) { return new JSONObject(); }
    }

    static JSONArray lists(Context c) {
        JSONArray a = data(c).optJSONArray("lists");
        return a != null ? a : new JSONArray();
    }

    static int indexOf(JSONArray ls, String id) {
        if (id == null) return -1;
        for (int i = 0; i < ls.length(); i++) { JSONObject l = ls.optJSONObject(i); if (l != null && id.equals(l.optString("id"))) return i; }
        return -1;
    }

    /** the list this widget shows: the one picked on it, else the one open in the app, else the first */
    static int selected(Context c, int wid) {
        JSONArray ls = lists(c);
        int i = indexOf(ls, prefs(c).getString("sel_" + wid, null));
        if (i < 0) i = indexOf(ls, data(c).optString("active", null));
        return i < 0 ? (ls.length() > 0 ? 0 : -1) : i;
    }

    static void updateAll(Context c) {
        AppWidgetManager m = AppWidgetManager.getInstance(c);
        int[] ids = m.getAppWidgetIds(new ComponentName(c, ShopWidget.class));
        for (int id : ids) update(c, m, id);
        if (ids.length > 0) m.notifyAppWidgetViewDataChanged(ids, R.id.items);
    }

    static PendingIntent openApp(Context c, int req, String listId) {
        Intent i = new Intent(c, MainActivity.class).setAction(ACTION_OPEN).putExtra(EXTRA_LIST, listId)
            .setData(Uri.parse("fl-widget://list/" + Uri.encode(listId)))
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        return PendingIntent.getActivity(c, req, i, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
    }

    static PendingIntent pick(Context c, int wid, int req, String listId) {
        Intent i = new Intent(c, ShopWidget.class).setAction(ACTION_PICK)
            .putExtra(AppWidgetManager.EXTRA_APPWIDGET_ID, wid).putExtra(EXTRA_LIST, listId)
            .setData(Uri.parse("fl-widget://pick/" + wid + "/" + Uri.encode(listId)));
        return PendingIntent.getBroadcast(c, req, i, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
    }

    static void update(Context c, AppWidgetManager m, int wid) {
        RemoteViews v = new RemoteViews(c.getPackageName(), R.layout.widget_shop);
        JSONArray ls = lists(c);
        int n = ls.length(), si = selected(c, wid);
        int[] chips = {R.id.chip0, R.id.chip1, R.id.chip2};
        // at most three buttons; with more lists ‹ › step through them and the chosen one stays in sight
        int start = n <= CHIPS ? 0 : Math.max(0, Math.min(si - 1, n - CHIPS));
        for (int k = 0; k < CHIPS; k++) {
            int idx = start + k;
            if (idx >= n) { v.setViewVisibility(chips[k], View.GONE); continue; }
            JSONObject l = ls.optJSONObject(idx);
            String id = l.optString("id"), name = l.optString("name");
            boolean on = idx == si;
            v.setViewVisibility(chips[k], View.VISIBLE);
            v.setTextViewText(chips[k], name);
            v.setInt(chips[k], "setBackgroundResource", on ? R.drawable.widget_chip_on : R.drawable.widget_chip);
            v.setTextColor(chips[k], c.getColor(on ? R.color.widget_accent_ink : R.color.widget_ink));
            v.setOnClickPendingIntent(chips[k], on ? openApp(c, wid * 10 + k, id) : pick(c, wid, wid * 10 + k, id));
        }
        boolean arrows = n > CHIPS;
        v.setViewVisibility(R.id.prev, arrows ? View.VISIBLE : View.GONE);
        v.setViewVisibility(R.id.next, arrows ? View.VISIBLE : View.GONE);
        if (arrows) {
            v.setOnClickPendingIntent(R.id.prev, pick(c, wid, wid * 10 + 7, ls.optJSONObject((si - 1 + n) % n).optString("id")));
            v.setOnClickPendingIntent(R.id.next, pick(c, wid, wid * 10 + 8, ls.optJSONObject((si + 1) % n).optString("id")));
        }
        v.setTextViewText(R.id.empty, n == 0 ? c.getString(R.string.widget_no_data) : c.getString(R.string.widget_empty));
        String selId = si >= 0 ? ls.optJSONObject(si).optString("id") : "";
        v.setOnClickPendingIntent(R.id.empty, openApp(c, wid * 10 + 9, selId));
        // the items: a scrolling list filled by ShopWidgetService; a tap opens the list in the app
        Intent svc = new Intent(c, ShopWidgetService.class).putExtra(AppWidgetManager.EXTRA_APPWIDGET_ID, wid);
        svc.setData(Uri.parse(svc.toUri(Intent.URI_INTENT_SCHEME)));
        v.setRemoteAdapter(R.id.items, svc);
        v.setEmptyView(R.id.items, R.id.empty);
        Intent tpl = new Intent(c, MainActivity.class).setAction(ACTION_OPEN).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        v.setPendingIntentTemplate(R.id.items, PendingIntent.getActivity(c, wid * 10 + 5, tpl, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_MUTABLE));
        m.updateAppWidget(wid, v);
    }

    @Override
    public void onUpdate(Context c, AppWidgetManager m, int[] ids) {
        for (int id : ids) update(c, m, id);
        m.notifyAppWidgetViewDataChanged(ids, R.id.items);
    }

    @Override
    public void onReceive(Context c, Intent in) {
        super.onReceive(c, in);
        if (!ACTION_PICK.equals(in.getAction())) return;
        int wid = in.getIntExtra(AppWidgetManager.EXTRA_APPWIDGET_ID, AppWidgetManager.INVALID_APPWIDGET_ID);
        String id = in.getStringExtra(EXTRA_LIST);
        if (wid == AppWidgetManager.INVALID_APPWIDGET_ID || id == null) return;
        prefs(c).edit().putString("sel_" + wid, id).apply();
        AppWidgetManager m = AppWidgetManager.getInstance(c);
        update(c, m, wid);
        m.notifyAppWidgetViewDataChanged(new int[]{wid}, R.id.items);
    }

    @Override
    public void onDeleted(Context c, int[] ids) {
        SharedPreferences.Editor e = prefs(c).edit();
        for (int id : ids) e.remove("sel_" + id);
        e.apply();
    }
}
