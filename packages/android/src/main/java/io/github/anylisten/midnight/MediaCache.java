package io.github.anylisten.midnight;

import android.content.Context;
import android.net.Uri;
import android.util.Log;
import androidx.media3.common.util.UnstableApi;
import androidx.media3.database.StandaloneDatabaseProvider;
import androidx.media3.datasource.DataSource;
import androidx.media3.datasource.DataSpec;
import androidx.media3.datasource.FileDataSource;
import androidx.media3.datasource.TransferListener;
import androidx.media3.datasource.cache.Cache;
import androidx.media3.datasource.cache.Cache.CacheException;
import androidx.media3.datasource.cache.CacheDataSink;
import androidx.media3.datasource.cache.CacheDataSource;
import androidx.media3.datasource.cache.CacheEvictor;
import androidx.media3.datasource.cache.CacheSpan;
import androidx.media3.datasource.cache.ContentMetadata;
import androidx.media3.datasource.cache.SimpleCache;
import java.io.File;
import java.io.IOException;
import java.util.List;
import java.util.Map;
import java.util.TreeSet;
import okio.ByteString;

/** Process-wide bounded cache of versioned audio representations. */
@androidx.annotation.OptIn(markerClass = UnstableApi.class)
final class MediaCache {
  private static final String TAG = "LxTiming";
  static final int MIN_MB = 246, DEFAULT_MB = 1024, MAX_MB = 5120;
  private static final long MB = 1024L * 1024L;
  private static final long FRAGMENT_SIZE_BYTES = 5L * 1024L * 1024L;
  private static SimpleCache instance;
  private static SizeEvictor evictor;
  private static boolean failed;

  private MediaCache() {}

  static int limitMb(Context context) {
    int saved = context.getSharedPreferences("media-cache-settings", Context.MODE_PRIVATE)
        .getInt("limitMb", DEFAULT_MB);
    return Math.max(MIN_MB, Math.min(MAX_MB, saved));
  }

  static synchronized void setLimitMb(Context context, int mb) {
    if (mb < MIN_MB || mb > MAX_MB) throw new IllegalArgumentException("缓存容量超出范围");
    context.getSharedPreferences("media-cache-settings", Context.MODE_PRIVATE)
        .edit().putInt("limitMb", mb).apply();
    // Open existing on-disk spans even if playback has not started in this process.
    SimpleCache cache = instance != null ? instance : get(context);
    if (cache != null) {
      synchronized (cache) {
        evictor.limit = mb * MB;
        evictor.trim(cache, 0);
      }
    }
  }

  static synchronized void clear(Context context) throws IOException {
    SimpleCache cache = instance != null ? instance : get(context);
    if (cache == null) throw new IOException("无法访问播放缓存");
    synchronized (cache) {
      for (String key : cache.getKeys()) cache.removeResource(key);
    }
  }

  // SimpleCache serializes callbacks on its monitor. Resizing under that same lock
  // keeps active data sources attached to the cache while changing the quota.
  private static final class SizeEvictor implements CacheEvictor {
    long limit;
    final TreeSet<CacheSpan> oldestFirst = new TreeSet<>((a, b) -> {
      int age = Long.compare(a.lastTouchTimestamp, b.lastTouchTimestamp);
      return age == 0 ? a.compareTo(b) : age;
    });

    SizeEvictor(long limit) { this.limit = limit; }

    void trim(Cache cache, long incoming) {
      while (!oldestFirst.isEmpty() && cache.getCacheSpace() > limit - incoming)
        cache.removeSpan(oldestFirst.first());
    }

    @Override public boolean requiresCacheSpanTouches() { return true; }
    @Override public void onCacheInitialized() {}
    @Override public void onStartFile(Cache cache, String key, long position, long length) {
      if (length > 0) trim(cache, length);
    }
    @Override public void onSpanAdded(Cache cache, CacheSpan span) {
      oldestFirst.add(span);
      trim(cache, 0);
    }
    @Override public void onSpanRemoved(Cache cache, CacheSpan span) { oldestFirst.remove(span); }
    @Override public void onSpanTouched(Cache cache, CacheSpan oldSpan, CacheSpan newSpan) {
      oldestFirst.remove(oldSpan);
      oldestFirst.add(newSpan);
    }
  }

  static String cacheKey(String sourceId, int revision, String platform, String songMid,
      String quality, String url, String generation) {
    StringBuilder identity = new StringBuilder();
    for (String part : new String[] {sourceId, String.valueOf(revision), platform, songMid, quality, url, generation}) {
      identity.append(part.length()).append(':').append(part);
    }
    return "v2:" + ByteString.encodeUtf8(identity.toString()).sha256().hex();
  }

  static synchronized SimpleCache get(Context context) {
    if (failed || context == null) return null;
    if (instance != null) return instance;
    try {
      Context app = context.getApplicationContext();
      File dir = new File(app.getCacheDir(), "media-cache");
      evictor = new SizeEvictor(limitMb(app) * MB);
      SimpleCache cache =
          new SimpleCache(
              dir,
              evictor,
              new StandaloneDatabaseProvider(app));
      try {
        cache.checkInitialization();
        instance = cache;
      } catch (CacheException error) {
        cache.release();
        throw error;
      }
    } catch (CacheException | RuntimeException error) {
      failed = true;
      Log.w(TAG, "media disk cache unavailable: " + error.getMessage());
    }
    return instance;
  }

  static DataSource wrap(Context context, DataSource upstream) {
    SimpleCache cache = get(context);
    if (cache == null) return upstream;
    DataSource cached = new CacheDataSource.Factory()
        .setCache(cache)
        .setUpstreamDataSourceFactory(() -> upstream)
        .setCacheReadDataSourceFactory(new FileDataSource.Factory())
        .setCacheWriteDataSinkFactory(
            new CacheDataSink.Factory().setCache(cache).setFragmentSize(FRAGMENT_SIZE_BYTES))
        .setFlags(CacheDataSource.FLAG_IGNORE_CACHE_ON_ERROR)
        .createDataSource();
    return new WithDiskFallback(cached, upstream);
  }

  static boolean complete(Context context, String key) {
    SimpleCache cache = get(context);
    if (cache == null) return false;
    long size = ContentMetadata.getContentLength(cache.getContentMetadata(key));
    return size > 0 && cache.isCached(key, 0, size);
  }

  // CacheDataSource's ignore-on-error flag only applies to its next open(). Resume the
  // same HTTP representation immediately, at the last byte actually given to our caller.
  static final class WithDiskFallback implements DataSource {
    private final DataSource cached, upstream;
    private DataSource current;
    private DataSpec spec;
    private long delivered;

    WithDiskFallback(DataSource cached, DataSource upstream) {
      this.cached = cached;
      this.upstream = upstream;
      this.current = cached;
    }

    @Override public long open(DataSpec spec) throws IOException {
      this.spec = spec;
      delivered = 0;
      try {
        return current.open(spec);
      } catch (IOException failure) {
        return bypass(failure);
      }
    }

    private long bypass(IOException failure) throws IOException {
      if (current != cached || !diskError(failure)) throw failure;
      disable(failure);
      try {
        cached.close();
      } catch (IOException closeFailure) {
        failure.addSuppressed(closeFailure);
      }
      current = upstream;
      return upstream.open(spec.subrange(delivered));
    }

    @Override public int read(byte[] buffer, int offset, int length) throws IOException {
      int count;
      try {
        count = current.read(buffer, offset, length);
      } catch (IOException failure) {
        bypass(failure);
        count = current.read(buffer, offset, length);
      }
      if (count > 0) delivered += count;
      return count;
    }

    @Override public Uri getUri() { return current.getUri(); }
    @Override public Map<String, List<String>> getResponseHeaders() { return current.getResponseHeaders(); }
    @Override public void addTransferListener(TransferListener listener) { cached.addTransferListener(listener); }
    @Override public void close() throws IOException {
      try {
        current.close();
      } catch (IOException failure) {
        if (current != cached || !diskError(failure)) throw failure;
        disable(failure);
      }
    }
  }

  private static synchronized void disable(IOException failure) {
    if (!failed) Log.w(TAG, "Bypassing failed media disk cache", failure);
    failed = true;
  }

  static boolean diskError(Throwable error) {
    for (; error != null; error = error.getCause()) {
      if (error instanceof CacheException || error instanceof FileDataSource.FileDataSourceException) return true;
    }
    return false;
  }
}
