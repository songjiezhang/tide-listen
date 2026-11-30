package io.github.anylisten.midnight;

import static io.github.anylisten.midnight.MusicStore.obj;

import android.content.Context;
import android.content.SharedPreferences;
import java.io.IOException;
import java.util.*;
import org.json.*;

/** Materializes the latest Any Listen snapshot with unsynced edits overlaid. */
final class DesktopPlaylists {
  private final SharedPreferences cache, legacy, settings;
  private final MusicStore store;
  private boolean loaded;
  private volatile View view;
  private String scope;
  private String revision = "", raw = "";
  private JSONArray pending = new JSONArray();
  private long version = 0;
  private final Map<String, String> committedDavShadow = new HashMap<>();

  static final class SnapshotState {
    final String scope;
    final long version;
    final JSONObject snapshot;

    SnapshotState(String scope, long version, JSONObject snapshot) {
      this.scope = scope;
      this.version = version;
      this.snapshot = snapshot;
    }
  }

  private static final class View {
    final JSONObject full;
    final JSONArray lists = new JSONArray();
    final Map<String, JSONArray> members = new LinkedHashMap<>();
    final Map<String, JSONObject> tracks = new HashMap<>();
    final Set<String> loved = new HashSet<>();

    View(MusicStore store, JSONObject full) throws JSONException {
      this.full = full;
      add(store, full.getJSONObject("loveList"), "我喜欢");
      add(store, full.getJSONObject("defaultList"), "试听列表");
      JSONArray users = full.getJSONArray("userList");
      for (int i = 0; i < users.length(); i++) add(store, users.getJSONObject(i), null);
    }

    private void add(MusicStore store, JSONObject list, String builtIn) throws JSONException {
      String id = list.getString("id");
      if (id.isEmpty() || members.containsKey(id)) throw new JSONException("歌单 ID 无效或重复");
      JSONArray input = list.getJSONArray("list"), ids = new JSONArray();
      JSONObject listMeta = list.optJSONObject("meta");
      String cover =
          listMeta == null || listMeta.isNull("pic")
              ? ""
              : CatalogEngine.art(listMeta.optString("pic"));
      String songCover = "";
      for (int i = 0; i < input.length(); i++) {
        JSONObject row = input.getJSONObject(i);
        String song = row.getString("id");
        String trackId = "shared:" + song;
        if (!tracks.containsKey(trackId)) {
          JSONObject deviceLocal = row.optBoolean("isLocal") ? store.deviceLocal(song) : null;
          JSONObject track =
              deviceLocal == null
                  ? convert(trackId, row)
                  : new JSONObject(deviceLocal.toString())
                      .put("id", trackId)
                      .put("desktopRow", row)
                      .put("platform", "本地文件")
                      .put("playable", true);
          tracks.put(trackId, track);
        }
        if ("love".equals(id)) loved.add(song);
        ids.put(trackId);
        if (songCover.isEmpty() && !"love".equals(id)) {
          String candidate = CatalogEngine.art(picture(row));
          if (!candidate.equals(cover)) songCover = candidate;
        }
      }
      members.put(id, ids);
      lists.put(
          obj(
              "id",
              id,
              "name",
              builtIn == null ? list.getString("name") : builtIn,
              "count",
              ids.length(),
              "cover",
              cover.isEmpty() ? songCover : cover,
              "coverFallback",
              cover.isEmpty() ? "" : songCover,
              "editable",
              "general".equals(list.optString("type")) || "online".equals(list.optString("type")),
              "type", list.optString("type"),
              "online", OnlinePlaylist.binding(list),
              "autoSync", listMeta != null && listMeta.optBoolean("autoSync"),
              "syncTime", listMeta == null ? 0 : listMeta.optLong("syncTime")));
    }
  }

  DesktopPlaylists(Context context, MusicStore store) {
    this.store = store;
    this.settings = store.prefs;
    cache = context.getSharedPreferences("playlist-library", Context.MODE_PRIVATE);
    legacy = context.getSharedPreferences("desktop-playlists", Context.MODE_PRIVATE);
  }

  private String account() {
    String tide = TideSync.scope(settings);
    if (!tide.isEmpty()) return tide;
    if (!DavSync.enabled(settings)) return "";
    String address = settings.getString("dav", "");
    if (address.isEmpty()) return "";
    return address + "\n" + settings.getString("user", "");
  }

  static String serialized(JSONObject source) {
    return source.toString().replace("\\/", "/");
  }

  static String picture(JSONObject row) {
    JSONObject meta = row == null ? null : row.optJSONObject("meta");
    return meta == null || meta.isNull("picUrl") ? "" : meta.optString("picUrl");
  }

  private static String key(String scope) {
    return "account-" + okio.ByteString.encodeUtf8(scope).sha256().hex();
  }

  synchronized void loadCachedOnce() throws Exception {
    if (!loaded || !account().equals(scope)) {
      String next = account();
      JSONObject record = new JSONObject(cache.getString(key(next), "{}"));
      String snapshot = record.optString("base");
      String snapshotKey = record.optString("revision");
      if (snapshot.isEmpty() && !next.isEmpty() && next.equals(legacy.getString("origin", ""))) {
        snapshot = legacy.getString("snapshot", "");
        snapshotKey = legacy.getString("revision", "");
      }
      JSONArray edits = record.optJSONArray("pending");
      if (edits == null) edits = new JSONArray();
      View parsed = materialize(snapshot, edits);
      scope = next;
      raw = snapshot;
      revision = snapshotKey;
      pending = edits;
      view = parsed;
      version++;
      loaded = true;
    }
    if (!cache.getBoolean("migrated-legacy", false)) {
      JSONArray all = new JSONArray(), loved = new JSONArray();
      for (JSONObject t : store.legacyTracks()) {
        JSONObject row = store.sharedRow(t);
        all.put(row);
        if (t.optBoolean("fav")) loved.put(row);
      }
      JSONArray edits = new JSONArray(pending.toString());
      if (all.length() != 0) edits.put(obj("action", "add", "listId", "default", "rows", all));
      if (loved.length() != 0) edits.put(obj("action", "add", "listId", "love", "rows", loved));
      save(raw, revision, edits, cache.edit().putBoolean("migrated-legacy", true));
    }
    if (!scope.isEmpty() && !scope.startsWith("tide\n") && !cache.getBoolean("adopted-device-journal", false)) {
      String offlineKey = key("");
      JSONObject offline = new JSONObject(cache.getString(offlineKey, "{}"));
      JSONArray deviceEdits = offline.optJSONArray("pending");
      JSONArray edits = new JSONArray(pending.toString());
      if (deviceEdits != null)
        for (int i = 0; i < deviceEdits.length(); i++) edits.put(deviceEdits.get(i));
      save(
          raw,
          revision,
          edits,
          cache.edit().remove(offlineKey).putBoolean("adopted-device-journal", true));
    }
  }

  private static JSONObject newList(String id, String name, String cover, boolean builtIn)
      throws JSONException {
    long now = System.currentTimeMillis();
    JSONObject meta =
        obj("playCount", 0, "playTime", 0, "createTime", now, "updateTime", 0, "posTime", 0);
    if (!builtIn) meta.put("pic", cover).put("desc", "").put("songCount", 0);
    return obj(
        "id",
        id,
        "name",
        name,
        "type",
        builtIn ? "default" : "general",
        "meta",
        meta,
        "parentId",
        JSONObject.NULL,
        "list",
        new JSONArray());
  }

  static JSONObject blank() throws JSONException {
    return obj(
        "defaultList",
        newList("default", "default", "", true),
        "loveList",
        newList("love", "love", "", true),
        "userList",
        new JSONArray());
  }

  private View materialize(String base, JSONArray edits) throws JSONException {
    JSONObject full = base.isEmpty() ? blank() : new JSONObject(base);
    for (int i = 0; i < edits.length(); i++) apply(full, edits.getJSONObject(i));
    return new View(store, full);
  }

  private static JSONObject find(JSONObject full, String id) throws JSONException {
    if ("default".equals(id)) return full.getJSONObject("defaultList");
    if ("love".equals(id)) return full.getJSONObject("loveList");
    JSONArray users = full.getJSONArray("userList");
    for (int i = 0; i < users.length(); i++) {
      JSONObject list = users.getJSONObject(i);
      if (id.equals(list.getString("id"))) return list;
    }
    return null;
  }

  private static void apply(JSONObject full, JSONObject edit) throws JSONException {
    String action = edit.getString("action");
    if ("replace".equals(action)) {
      JSONObject snap = edit.getJSONObject("snapshot");
      full.put("defaultList", new JSONObject(snap.getJSONObject("defaultList").toString()));
      full.put("loveList", new JSONObject(snap.getJSONObject("loveList").toString()));
      full.put("userList", new JSONArray(snap.getJSONArray("userList").toString()));
      return;
    }
    String id = edit.getString("listId");
    JSONObject list = find(full, id);
    if ("create".equals(action)) {
      if (list == null)
        full.getJSONArray("userList").put(new JSONObject(edit.getJSONObject("created").toString()));
      return;
    }
    if (list == null) return;
    if ("delete".equals(action)) {
      JSONArray users = full.getJSONArray("userList");
      for (int i = 0; i < users.length(); i++)
        if (id.equals(users.getJSONObject(i).getString("id"))) {
          users.remove(i);
          break;
        }
      return;
    }
    if ("properties".equals(action)) {
      JSONObject meta = list.getJSONObject("meta");
      list.put("name", edit.getString("name"));
      if (edit.has("online")) OnlinePlaylist.bind(list, edit.getJSONObject("online"));
      if ("online".equals(list.optString("type"))) meta.put("autoSync", edit.optBoolean("autoSync"));
      meta.put("updateTime", edit.getLong("time"));
      return;
    }
    if ("refresh".equals(action)) {
      if (!OnlinePlaylist.matches(list, edit.getJSONObject("online"))) return;
      JSONObject meta = list.getJSONObject("meta");
      if (meta.optLong("syncTime") > edit.getLong("time")) return;
      JSONArray songs = edit.getJSONArray("rows");
      list.put("list", songs);
      meta.put("syncTime", edit.getLong("time")).put("songCount", songs.length());
      if (!edit.optString("pic").isEmpty()) meta.put("pic", edit.getString("pic"));
      return;
    }
    if ("moveList".equals(action) || "moveSong".equals(action)) {
      JSONArray items = "moveList".equals(action) ? full.getJSONArray("userList") : list.getJSONArray("list");
      String moved = edit.getString("moved"), anchor = edit.getString("anchor");
      int from = indexOf(items, moved), target = indexOf(items, anchor);
      if (from < 0 || target < 0 || from == target) return;
      JSONObject row = items.getJSONObject(from);
      items.remove(from);
      int destination = indexOf(items, anchor) + (edit.getBoolean("after") ? 1 : 0);
      for (int i = items.length(); i > destination; i--) items.put(i, items.get(i - 1));
      items.put(destination, row);
      row.getJSONObject("meta").put("posTime", edit.getLong("time"));
      return;
    }
    if ("rename".equals(action)) {
      String name = edit.getString("name");
      if (!name.equals(list.getString("name"))) {
        list.put("name", name);
        JSONObject meta = list.getJSONObject("meta");
        meta.put("updateTime", Math.max(meta.optLong("updateTime"), edit.optLong("time")));
      }
      return;
    }
    JSONArray rows = list.getJSONArray("list");
    if ("remove".equals(action)) {
      for (int i = rows.length() - 1; i >= 0; i--)
        if (edit.getString("song").equals(rows.getJSONObject(i).getString("id"))) rows.remove(i);
    } else if ("add".equals(action)) {
      Set<String> seen = new HashSet<>();
      for (int i = 0; i < rows.length(); i++) seen.add(rows.getJSONObject(i).getString("id"));
      JSONArray add = edit.getJSONArray("rows");
      boolean prepend = edit.optBoolean("prepend");
      JSONArray output = prepend ? new JSONArray() : rows;
      for (int i = 0; i < add.length(); i++) {
        JSONObject row = add.getJSONObject(i);
        if (seen.add(row.getString("id"))) output.put(row);
      }
      if (prepend && output.length() != 0) {
        for (int i = 0; i < rows.length(); i++) output.put(rows.getJSONObject(i));
        rows = output;
        list.put("list", rows);
      }
    }
    JSONObject meta = list.getJSONObject("meta");
    if ("general".equals(list.optString("type"))) meta.put("songCount", rows.length());
  }

  private void save(
      String snapshot, String snapshotKey, JSONArray edits, SharedPreferences.Editor write)
      throws Exception {
    View next = materialize(snapshot, edits);
    String data = obj("base", snapshot, "revision", snapshotKey, "pending", edits).toString();
    if (!write.putString(key(scope), data).commit()) throw new IOException("歌单未能保存到设备");
    raw = snapshot;
    revision = snapshotKey;
    pending = edits;
    view = next;
    version++;
  }

  synchronized void acceptRemote(String snapshot, String snapshotKey, int acknowledged)
      throws Exception {
    JSONArray edits = new JSONArray();
    for (int i = acknowledged; i < pending.length(); i++) edits.put(pending.get(i));
    save(snapshot, snapshotKey, edits, cache.edit());
  }

  synchronized String base(String key) {
    return key.equals(revision) ? raw : "";
  }

  synchronized boolean hasRemoteBase() {
    return !raw.isEmpty();
  }

  synchronized int tideRevision() {
    try {
      return Integer.parseInt(revision);
    } catch (NumberFormatException error) {
      return -1;
    }
  }

  synchronized int pendingCount() {
    return pending.length();
  }

  synchronized String staged(String remote, int count) throws JSONException {
    JSONObject full = remote.isEmpty() ? blank() : new JSONObject(remote);
    for (int i = 0; i < count; i++) apply(full, pending.getJSONObject(i));
    new View(store, full);
    return serialized(full);
  }

  synchronized SnapshotState snapshotState() throws Exception {
    loadCachedOnce();
    return new SnapshotState(scope, version, new JSONObject(view.full.toString()));
  }

  synchronized JSONObject currentSnapshot() throws Exception {
    loadCachedOnce();
    return new JSONObject(view.full.toString());
  }

  synchronized void replaceLocal(JSONObject next) throws Exception {
    loadCachedOnce();
    JSONObject copy = new JSONObject(next.toString());
    new View(store, copy);
    enqueue(obj("action", "replace", "listId", "", "snapshot", copy));
  }

  synchronized void applyMergedOver(
      SnapshotState sampled, JSONObject merged, String davScope, String shadowSnapshot)
      throws Exception {
    loadCachedOnce();
    JSONObject current = new JSONObject(view.full.toString());
    JSONObject target = scope.equals(sampled.scope) && version != sampled.version
        ? mergeLibraries3Way(sampled.snapshot, current, merged)
        : new JSONObject(merged.toString());
    SharedPreferences.Editor write = cache.edit();
    if (davScope != null && !davScope.isEmpty() && shadowSnapshot != null) {
      write.putString(shadowKey(davScope), shadowSnapshot);
    }
    if (!serialized(current).equals(serialized(target))) {
      new View(store, target);
      JSONArray nextPending = new JSONArray(pending.toString())
          .put(obj("action", "replace", "listId", "", "snapshot", target));
      save(raw, revision, nextPending, write);
    } else if (!write.commit()) {
      throw new IOException("同步基线未能保存到设备");
    }
    if (davScope != null && !davScope.isEmpty() && shadowSnapshot != null) {
      committedDavShadow.put(davScope, shadowSnapshot);
    }
  }

  private static String shadowKey(String davScope) {
    return "dav-shadow-" + okio.ByteString.encodeUtf8(davScope).sha256().hex();
  }

  synchronized JSONObject davShadowBase(String davScope) throws JSONException {
    if (davScope == null || davScope.isEmpty()) return null;
    String stored = committedDavShadow.get(davScope);
    if (stored == null) {
      stored = cache.getString(shadowKey(davScope), "");
      committedDavShadow.put(davScope, stored);
    }
    return stored.isEmpty() ? null : new JSONObject(stored);
  }

  synchronized void saveDavShadowBase(String davScope, String snapshot) {
    if (davScope == null || davScope.isEmpty() || snapshot == null) return;
    if (cache.edit().putString(shadowKey(davScope), snapshot).commit()) {
      committedDavShadow.put(davScope, snapshot);
    }
  }

  synchronized void clearDavShadowBase(String davScope) {
    if (davScope == null || davScope.isEmpty()) return;
    cache.edit().remove(shadowKey(davScope)).commit();
    committedDavShadow.put(davScope, "");
  }

  private static JSONObject mergePlaylist(JSONObject first, JSONObject second) throws JSONException {
    JSONObject merged = new JSONObject(first.toString());
    String type = merged.optString("type");
    if ("online".equals(type)) {
      if ("online".equals(second.optString("type"))) {
        long firstSync = merged.optJSONObject("meta") == null ? 0 : merged.getJSONObject("meta").optLong("syncTime");
        long secondSync = second.optJSONObject("meta") == null ? 0 : second.getJSONObject("meta").optLong("syncTime");
        if (secondSync > firstSync) return new JSONObject(second.toString());
      }
      return merged;
    }
    JSONArray rows = merged.getJSONArray("list");
    Set<String> seen = new HashSet<>();
    for (int i = 0; i < rows.length(); i++) seen.add(rows.getJSONObject(i).getString("id"));
    JSONArray extra = second.getJSONArray("list");
    for (int i = 0; i < extra.length(); i++) {
      JSONObject song = extra.getJSONObject(i);
      if (seen.add(song.getString("id"))) rows.put(new JSONObject(song.toString()));
    }
    JSONObject meta = merged.optJSONObject("meta");
    if (meta != null) meta.put("songCount", rows.length());
    return merged;
  }

  static JSONObject mergeLibraries(JSONObject primary, JSONObject secondary) throws JSONException {
    if (secondary == null) return new JSONObject(primary.toString());
    if (primary == null) return new JSONObject(secondary.toString());
    JSONObject merged = new JSONObject(primary.toString());
    merged.put("defaultList", mergePlaylist(primary.getJSONObject("defaultList"), secondary.getJSONObject("defaultList")));
    merged.put("loveList", mergePlaylist(primary.getJSONObject("loveList"), secondary.getJSONObject("loveList")));
    JSONArray primaryUsers = primary.getJSONArray("userList");
    JSONArray secondaryUsers = secondary.getJSONArray("userList");
    Map<String, JSONObject> secondaryById = new LinkedHashMap<>();
    for (int i = 0; i < secondaryUsers.length(); i++) {
      JSONObject row = secondaryUsers.getJSONObject(i);
      secondaryById.put(row.getString("id"), row);
    }
    JSONArray userList = new JSONArray();
    Set<String> seenLists = new HashSet<>();
    for (int i = 0; i < primaryUsers.length(); i++) {
      JSONObject row = primaryUsers.getJSONObject(i);
      String listId = row.getString("id");
      seenLists.add(listId);
      JSONObject other = secondaryById.get(listId);
      userList.put(other == null ? new JSONObject(row.toString()) : mergePlaylist(row, other));
    }
    for (int i = 0; i < secondaryUsers.length(); i++) {
      JSONObject row = secondaryUsers.getJSONObject(i);
      if (seenLists.add(row.getString("id"))) userList.put(new JSONObject(row.toString()));
    }
    merged.put("userList", userList);
    return merged;
  }

  private static Map<String, JSONObject> indexById(JSONArray rows) throws JSONException {
    Map<String, JSONObject> map = new LinkedHashMap<>();
    if (rows == null) return map;
    for (int i = 0; i < rows.length(); i++) {
      JSONObject row = rows.getJSONObject(i);
      map.put(row.getString("id"), row);
    }
    return map;
  }

  private static List<String> commonOrder(JSONArray rows, Set<String> common) throws JSONException {
    List<String> order = new ArrayList<>();
    if (rows == null) return order;
    for (int i = 0; i < rows.length(); i++) {
      String id = rows.getJSONObject(i).getString("id");
      if (common.contains(id)) order.add(id);
    }
    return order;
  }

  private static JSONObject mergePlaylist3Way(JSONObject base, JSONObject local, JSONObject remote)
      throws JSONException {
    if (base != null && serialized(local).equals(serialized(base))) return new JSONObject(remote.toString());
    if (base != null && serialized(remote).equals(serialized(base))) return new JSONObject(local.toString());
    if ("online".equals(local.optString("type")) || "online".equals(remote.optString("type"))) {
      if ("online".equals(local.optString("type")) && "online".equals(remote.optString("type"))) {
        long localSync = local.optJSONObject("meta") == null ? 0 : local.getJSONObject("meta").optLong("syncTime");
        long remoteSync = remote.optJSONObject("meta") == null ? 0 : remote.getJSONObject("meta").optLong("syncTime");
        return new JSONObject((localSync >= remoteSync ? local : remote).toString());
      }
      boolean localTypeChanged = base != null && !local.optString("type").equals(base.optString("type"));
      return new JSONObject((localTypeChanged ? local : remote).toString());
    }
    JSONArray mergedSongs = mergeRows3Way(
        base == null ? null : base.getJSONArray("list"),
        local.getJSONArray("list"),
        remote.getJSONArray("list"),
        false);
    JSONObject out = new JSONObject(remote.toString());
    if (base != null) {
      if (!local.optString("name").equals(base.optString("name"))) out.put("name", local.optString("name"));
      if (!local.optString("type").equals(base.optString("type"))) out.put("type", local.optString("type"));
      Object baseParent = base.opt("parentId"), localParent = local.opt("parentId");
      if (!Objects.equals(baseParent, localParent)) out.put("parentId", localParent == null ? JSONObject.NULL : localParent);
      JSONObject baseMeta = base.optJSONObject("meta");
      JSONObject localMeta = local.optJSONObject("meta");
      JSONObject outMeta = out.optJSONObject("meta");
      if (localMeta != null && outMeta != null) {
        Iterator<String> keys = localMeta.keys();
        while (keys.hasNext()) {
          String k = keys.next();
          Object lv = localMeta.opt(k);
          Object bv = baseMeta == null ? null : baseMeta.opt(k);
          if (!String.valueOf(lv).equals(String.valueOf(bv))) outMeta.put(k, lv);
        }
      }
    }
    out.put("list", mergedSongs);
    JSONObject outMeta = out.optJSONObject("meta");
    if (outMeta != null) outMeta.put("songCount", mergedSongs.length());
    return out;
  }

  private static JSONArray mergeRows3Way(
      JSONArray baseRows, JSONArray localRows, JSONArray remoteRows, boolean playlists)
      throws JSONException {
    Map<String, JSONObject> before = indexById(baseRows);
    Map<String, JSONObject> here = indexById(localRows);
    Map<String, JSONObject> there = indexById(remoteRows);
    Map<String, JSONObject> resolved = new HashMap<>();
    Set<String> allIds = new LinkedHashSet<>();
    allIds.addAll(here.keySet());
    allIds.addAll(there.keySet());
    for (String id : allIds) {
      JSONObject old = before.get(id), l = here.get(id), r = there.get(id);
      if (l == null) {
        if (old == null && r != null) resolved.put(id, new JSONObject(r.toString()));
      } else if (r == null) {
        if (old == null) resolved.put(id, new JSONObject(l.toString()));
      } else if (playlists) {
        resolved.put(id, mergePlaylist3Way(old, l, r));
      } else {
        boolean localChanged = old != null && !serialized(old).equals(serialized(l));
        resolved.put(id, new JSONObject((localChanged ? l : r).toString()));
      }
    }
    Set<String> common = new HashSet<>();
    for (String id : before.keySet()) {
      if (here.containsKey(id) && there.containsKey(id)) common.add(id);
    }
    boolean localOrderChanged = !commonOrder(baseRows, common).equals(commonOrder(localRows, common));
    JSONArray primary = localOrderChanged || before.isEmpty() ? localRows : remoteRows;
    JSONArray secondary = primary == localRows ? remoteRows : localRows;
    List<String> keys = new ArrayList<>();
    Set<String> included = new HashSet<>();
    if (primary != null) {
      for (int i = 0; i < primary.length(); i++) {
        String id = primary.getJSONObject(i).getString("id");
        if (resolved.containsKey(id) && included.add(id)) keys.add(id);
      }
    }
    String anchor = null;
    if (secondary != null) {
      for (int i = 0; i < secondary.length(); i++) {
        String id = secondary.getJSONObject(i).getString("id");
        if (included.contains(id)) {
          anchor = id;
        } else if (resolved.containsKey(id)) {
          int pos = anchor == null ? 0 : keys.indexOf(anchor) + 1;
          keys.add(pos, id);
          included.add(id);
          anchor = id;
        }
      }
    }
    JSONArray result = new JSONArray();
    for (String id : keys) result.put(resolved.get(id));
    return result;
  }

  static JSONObject mergeLibraries3Way(JSONObject base, JSONObject local, JSONObject remote)
      throws JSONException {
    if (remote == null) return new JSONObject(local.toString());
    if (base == null) return mergeLibraries(local, remote);
    if (serialized(local).equals(serialized(base))) return new JSONObject(remote.toString());
    if (serialized(remote).equals(serialized(base))) return new JSONObject(local.toString());
    JSONObject merged = new JSONObject();
    merged.put(
        "defaultList",
        mergePlaylist3Way(
            base.getJSONObject("defaultList"),
            local.getJSONObject("defaultList"),
            remote.getJSONObject("defaultList")));
    merged.put(
        "loveList",
        mergePlaylist3Way(
            base.getJSONObject("loveList"),
            local.getJSONObject("loveList"),
            remote.getJSONObject("loveList")));
    merged.put(
        "userList",
        mergeRows3Way(
            base.getJSONArray("userList"),
            local.getJSONArray("userList"),
            remote.getJSONArray("userList"),
            true));
    return merged;
  }

  private synchronized void enqueue(JSONObject edit) throws Exception {
    loadCachedOnce();
    JSONArray next = new JSONArray(pending.toString()).put(edit);
    save(raw, revision, next, cache.edit());
  }

  synchronized String scopeId() throws Exception {
    loadCachedOnce();
    return scope;
  }

  synchronized String create(String name, String cover, JSONArray rows) throws Exception {
    String id = UUID.randomUUID().toString();
    JSONObject list = newList(id, name, cover, false);
    if (rows.length() > 0) {
      list.put("list", rows);
      list.getJSONObject("meta").put("songCount", rows.length());
    }
    enqueue(obj("action", "create", "listId", id, "created", list));
    return id;
  }

  private static int indexOf(JSONArray items, String id) throws JSONException {
    for (int i = 0; i < items.length(); i++)
      if (id.equals(items.getJSONObject(i).getString("id"))) return i;
    return -1;
  }

  synchronized void move(String listId, String moved, String anchor, boolean after) throws Exception {
    loadCachedOnce();
    boolean lists = listId.isEmpty();
    JSONObject list = lists ? null : find(view.full, listId);
    if (!lists && list == null) throw new IOException("歌单已被移除");
    JSONArray items = lists ? view.full.getJSONArray("userList") : list.getJSONArray("list");
    int from = indexOf(items, moved), to = indexOf(items, anchor);
    if (from < 0 || to < 0 || from == to || from == to + (after ? 1 : -1)) return;
    enqueue(obj("action", lists ? "moveList" : "moveSong", "listId", lists ? moved : listId,
        "moved", moved, "anchor", anchor, "after", after, "time", System.currentTimeMillis()));
  }

  synchronized void properties(String id, String name, JSONObject binding, boolean autoSync) throws Exception {
    loadCachedOnce();
    JSONObject list = find(view.full, id);
    if (list == null || !("general".equals(list.optString("type")) || "online".equals(list.optString("type"))))
      throw new IOException("此歌单无法编辑");
    if (name.isEmpty() || name.length() > 100) throw new IOException("请输入 1 至 100 个字符的歌单名称");
    if (binding != null) OnlinePlaylist.validate(binding);
    JSONObject edit = obj("action", "properties", "listId", id, "name", name,
        "time", System.currentTimeMillis(), "autoSync", autoSync);
    if (binding != null) edit.put("online", binding);
    enqueue(edit);
  }

  synchronized void saveOnline(String expectedScope, String id, String name, String cover,
      JSONObject binding, JSONArray rows, long started) throws Exception {
    if (!expectedScope.equals(scopeId())) throw new IOException("同步账号已变更，请重试");
    OnlinePlaylist.validate(binding);
    if (id.isEmpty()) {
      JSONArray users = view.full.getJSONArray("userList");
      for (int i = 0; i < users.length(); i++)
        if (OnlinePlaylist.matches(users.getJSONObject(i), binding)) throw new IOException("已收藏此在线列表");
      JSONObject list = newList(UUID.randomUUID().toString(), name, cover, false);
      OnlinePlaylist.bind(list, binding);
      list.put("list", rows).getJSONObject("meta").put("songCount", rows.length()).put("syncTime", started);
      enqueue(obj("action", "create", "listId", list.getString("id"), "created", list));
    } else {
      JSONObject list = find(view.full, id);
      if (list == null || !OnlinePlaylist.matches(list, binding))
        throw new IOException("歌单来源已更改，请重新更新");
      enqueue(obj("action", "refresh", "listId", id, "online", binding, "rows", rows,
          "pic", cover, "time", started));
    }
  }

  synchronized void delete(String id) throws Exception {
    if ("love".equals(id) || "default".equals(id)) return;
    enqueue(obj("action", "delete", "listId", id));
  }

  synchronized void add(String id, JSONArray rows) throws Exception {
    if (rows.length() == 0) return;
    loadCachedOnce();
    if (find(view.full, id) == null) throw new IOException("歌单已被移除");
    enqueue(obj("action", "add", "listId", id, "rows", rows, "prepend", true));
  }

  synchronized void remove(String id, String songId) throws Exception {
    enqueue(obj("action", "remove", "listId", id, "song", songId));
  }

  synchronized void toggleLoved(JSONObject row) throws Exception {
    loadCachedOnce();
    if (view.loved.contains(row.getString("id"))) remove("love", row.getString("id"));
    else add("love", new JSONArray().put(row));
  }

  JSONArray lists() {
    View v = view;
    return v == null ? new JSONArray() : v.lists;
  }

  JSONArray favoriteKeys() {
    View v = view;
    return v == null ? new JSONArray() : new JSONArray(v.loved);
  }

  boolean loved(JSONObject row) {
    View v = view;
    return v != null && v.loved.contains(row.optString("id"));
  }

  JSONArray songs(String listId) throws JSONException {
    View v = view;
    JSONArray result = new JSONArray();
    JSONArray ids = v == null ? null : v.members.get(listId);
    if (ids != null)
      for (int i = 0; i < ids.length(); i++) {
        JSONObject t = v.tracks.get(ids.getString(i));
        result.put(store.summary(t));
      }
    return result;
  }

  JSONObject track(String id) throws JSONException {
    View v = view;
    JSONObject t = v == null ? null : v.tracks.get(id);
    if (t == null) throw new JSONException("歌曲已从歌单移除");
    return t;
  }

  static JSONObject convert(String id, JSONObject row) throws JSONException {
    JSONObject meta = row.optJSONObject("meta");
    String platform = meta == null ? "" : meta.optString("source");
    boolean local = row.optBoolean("isLocal");
    String name = row.getString("name"),
        singer = row.isNull("singer") ? "" : row.getString("singer");
    if (!local
        && MusicStore.PLATFORMS.contains(platform)
        && !meta.isNull("musicId")
        && !meta.getString("musicId").isEmpty()) {
      JSONObject raw =
          obj(
              "id",
              row.getString("id"),
              "name",
              name,
              "singer",
              singer,
              "source",
              platform,
              "songmid",
              meta.get("musicId"),
              "interval",
              row.isNull("interval") ? "" : row.getString("interval"),
              "meta",
              meta);
      JSONObject t = MusicStore.fromLx(raw);
      JSONObject info = t.getJSONObject("music");
      if ("tx".equals(platform) && meta.has("songId")) info.put("songId", meta.get("songId"));
      return t.put("id", id)
          .put("desktopRow", row)
          .put("platform", MusicStore.platformName(platform))
          .put("playable", true);
    }
    return obj(
        "id",
        id,
        "name",
        name,
        "artist",
        singer,
        "platform",
        local ? "其他设备的本地文件" : "需要兼容的音源",
        "playable",
        false,
        "desktopRow",
        row);
  }
}
