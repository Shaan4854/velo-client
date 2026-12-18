package net.veloclient.velo.client.skins;

import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import net.minecraft.client.MinecraftClient;
import net.minecraft.util.Identifier;
import net.veloclient.velo.VeloClient;
import net.veloclient.velo.client.network.VeloServerClient;
import net.veloclient.velo.client.network.VeloUserRegistry;
import net.veloclient.velo.config.VeloPaths;

import java.io.IOException;
import java.io.InputStream;
import java.net.URI;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.MessageDigest;
import java.time.Duration;
import java.util.HashMap;
import java.util.HexFormat;
import java.util.Map;
import java.util.Objects;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Skins of other players on offline accounts, shared through the fork's backend ({@code /v1/skin/of/<uuid>}).
 * An offline account has no Mojang skin, so everybody else saw the default Steve/Alex. The owner's client uploads the
 * chosen skin (see {@code OfflineSkinShare}); this cache looks it up for players who are on the Velo network and have an
 * offline-type UUID, downloads the PNG once (checked against its hash, cached on disk) and hands the texture to
 * {@code LocalPlayerSkinCapeMixin}. {@link #forPlayer} never blocks and is cheap enough to call every frame.
 */
public final class RemoteSkinCache {

	public record Entry(Identifier texture, boolean slim) {
	}

	private static final long RECHECK_FOUND_MILLIS = 2 * 60_000;
	private static final long RECHECK_MISSING_MILLIS = 5 * 60_000;
	private static final int MAX_BYTES = 1_000_000;

	private record AdvertisedSkin(String hash, boolean slim) {}
	private record Scope(String base) {}
	private record Feed(Scope scope, Map<UUID, AdvertisedSkin> advertised) {}
	private record ReadySkin(Scope scope, String hash, Entry entry) {}
	private record Attempt(Scope scope, AdvertisedSkin target, long at) {}
	private static final AdvertisedSkin CLEAR = new AdvertisedSkin(null, false);
	private static volatile Feed feed = new Feed(new Scope(null), Map.of());
	private static final Map<UUID, ReadySkin> READY = new ConcurrentHashMap<>();
	private static final Map<UUID, Attempt> ATTEMPTS = new ConcurrentHashMap<>();
	private static final ExecutorService LOADER = Executors.newSingleThreadExecutor(r -> {
		Thread thread = new Thread(r, "velo-remote-skin");
		thread.setDaemon(true);
		thread.setPriority(Thread.MIN_PRIORITY);
		return thread;
	});

	private RemoteSkinCache() {
	}

	/** Consume the merged online snapshot; absence stays compatible with older Workers. */
	public static synchronized void acceptOnline(Map<String, JsonObject> users) {
		Map<UUID, AdvertisedSkin> next = new HashMap<>();
		for (var row : users.entrySet()) {
			String key = row.getKey();
			var field = row.getValue().get("skin");
			if (key.length() != 32 || key.charAt(12) != '3' || field == null) {
				continue;
			}
			UUID uuid;
			try {
				uuid = parseUuid(key);
			} catch (IllegalArgumentException ignored) {
				continue;
			}
			if (field.isJsonNull()) {
				next.put(uuid, CLEAR);
			} else if (field.isJsonObject()) {
				JsonObject skin = field.getAsJsonObject();
				if (skin.has("hash") && skin.get("hash").isJsonPrimitive() && skin.has("slim") && skin.get("slim").isJsonPrimitive()) {
					String hash = skin.get("hash").getAsString();
					if (hash.matches("[0-9a-f]{64}") && skin.get("slim").getAsJsonPrimitive().isBoolean()) {
						next.put(uuid, new AdvertisedSkin(hash, skin.get("slim").getAsBoolean()));
					}
				}
			}
		}
		Feed beforeFeed = feed;
		Map<UUID, AdvertisedSkin> old = beforeFeed.advertised();
		feed = new Feed(beforeFeed.scope(), Map.copyOf(next));
		for (var before : old.entrySet()) {
			if (!Objects.equals(before.getValue(), next.get(before.getKey()))) {
				ATTEMPTS.computeIfPresent(before.getKey(), (uuid, attempt) ->
						Objects.equals(attempt.target(), before.getValue()) ? null : attempt);
			}
		}
		for (var row : next.entrySet()) {
			UUID uuid = row.getKey();
			if (!old.containsKey(uuid)) {
				// An in-flight legacy metadata request also loses ownership upon first announcement.
				ATTEMPTS.computeIfPresent(uuid, (key, attempt) -> attempt.target() == null ? null : attempt);
			}
			if (row.getValue() == CLEAR) {
				READY.remove(uuid);
			}
		}
	}

	private static UUID parseUuid(String key) {
		return UUID.fromString(key.substring(0, 8) + "-" + key.substring(8, 12) + "-" + key.substring(12, 16)
				+ "-" + key.substring(16, 20) + "-" + key.substring(20));
	}

	public static synchronized void reset(String base) {
		feed = new Feed(new Scope(base), Map.of());
		ATTEMPTS.clear();
		READY.clear();
	}

	/** Only ask for assets of rendered, exact offline-account UUIDs. A clear does not make an HTTP request. */
	public static Entry forPlayer(UUID uuid, String username) {
		if (uuid == null || uuid.version() != 3) {
			return null;
		}
		Feed snapshot = feed;
		Scope scope = snapshot.scope();
		AdvertisedSkin target = snapshot.advertised().get(uuid);
		if (scope.base() == null || target == CLEAR) {
			return null;
		}
		ReadySkin ready = READY.get(uuid);
		if (ready != null && ready.scope() != scope) {
			ready = null;
		}
		if (target != null && ready != null && target.hash().equals(ready.hash())) {
			// A slim-only change keeps the texture, with a new lightweight entry just once.
			return entryForHint(uuid, target, ready);
		}
		long now = System.currentTimeMillis();
		Attempt last = ATTEMPTS.get(uuid);
		if ((target != null || VeloUserRegistry.isOnline(uuid, username))
				&& (last == null || last.scope() != scope || !Objects.equals(target, last.target())
						|| now - last.at() > (ready != null ? RECHECK_FOUND_MILLIS : RECHECK_MISSING_MILLIS))) {
			Attempt attempt = new Attempt(scope, target, now);
			if (last == null ? ATTEMPTS.putIfAbsent(uuid, attempt) == null : ATTEMPTS.replace(uuid, last, attempt)) {
				LOADER.execute(() -> refresh(uuid, attempt));
			}
		}
		return target == null && ready != null && feed.scope() == scope && feed.advertised().get(uuid) == null
				? ready.entry() : null;
	}

	private static Entry entryForHint(UUID uuid, AdvertisedSkin target, ReadySkin ready) {
		Feed now = feed;
		if (now.scope() != ready.scope() || !target.equals(now.advertised().get(uuid))) {
			return null;
		}
		if (ready.entry().slim() == target.slim()) {
			return ready.entry();
		}
		Entry entry = new Entry(ready.entry().texture(), target.slim());
		READY.replace(uuid, ready, new ReadySkin(ready.scope(), ready.hash(), entry));
		return entry;
	}

	private static boolean current(UUID uuid, Attempt attempt) {
		Feed now = feed;
		return now.scope() == attempt.scope() && ATTEMPTS.get(uuid) == attempt
				&& Objects.equals(now.advertised().get(uuid), attempt.target());
	}

	private static synchronized void clearIfCurrent(UUID uuid, Attempt attempt) {
		if (current(uuid, attempt)) {
			READY.remove(uuid);
		}
	}

	private static synchronized void setIfCurrent(UUID uuid, Attempt attempt, String hash, Entry entry) {
		if (current(uuid, attempt)) {
			READY.put(uuid, new ReadySkin(attempt.scope(), hash, entry));
		}
	}

	private static void refresh(UUID uuid, Attempt attempt) {
		try {
			String base = attempt.scope().base();
			if (!current(uuid, attempt) || !base.equals(VeloServerClient.serverBaseUrl())) {
				return;
			}
			AdvertisedSkin target = attempt.target();
			if (target == null) {
				// Older Worker: retain the original metadata lookup and its slow fallback cadence.
				HttpResponse<String> info = VeloServerClient.HTTP.send(HttpRequest.newBuilder(
						URI.create(base + "/v1/skin/of/" + uuid.toString().replace("-", "")))
						.timeout(Duration.ofSeconds(15)).GET().build(), HttpResponse.BodyHandlers.ofString());
				if (!current(uuid, attempt)) {
					return;
				}
				if (info.statusCode() == 404) {
					clearIfCurrent(uuid, attempt);
					return;
				}
				if (info.statusCode() / 100 != 2) {
					return;
				}
				JsonObject json = JsonParser.parseString(info.body()).getAsJsonObject();
				String hash = json.get("skinId").getAsString();
				if (!hash.matches("[0-9a-f]{64}")) {
					return;
				}
				target = new AdvertisedSkin(hash, json.has("slim") && json.get("slim").getAsBoolean());
			}
			String hash = target.hash();
			boolean slim = target.slim();
			String textureId = "remote_" + hash;
			Path dir = VeloPaths.root().resolve("cache").resolve("remote-skins");
			Path png = dir.resolve(hash + ".png");
			if (!Files.isRegularFile(png)) {
				Files.createDirectories(dir);
				byte[] bytes = download(base, hash);
				Path tmp = dir.resolve(hash + ".tmp");
				Files.write(tmp, bytes);
				Files.move(tmp, png, java.nio.file.StandardCopyOption.REPLACE_EXISTING);
			}
			if (!base.equals(VeloServerClient.serverBaseUrl())) {
				return;
			}
			MinecraftClient.getInstance().execute(() -> {
				if (!current(uuid, attempt)) {
					return;
				}
				Identifier texture = net.veloclient.velo.client.gui.VeloSkinsScreen.texture(textureId, png);
				if (texture != null) {
					setIfCurrent(uuid, attempt, hash, new Entry(texture, slim));
				}
			});
		} catch (Exception e) {
			VeloClient.LOGGER.debug("Could not load shared skin of {}", uuid, e);
		}
	}

	private static byte[] download(String base, String hash) throws Exception {
		HttpResponse<InputStream> response = VeloServerClient.HTTP.send(HttpRequest.newBuilder(URI.create(base + "/v1/skin/img/" + hash))
				.timeout(Duration.ofSeconds(30)).GET().build(), HttpResponse.BodyHandlers.ofInputStream());
		try (InputStream in = response.body()) {
			if (response.statusCode() != 200) {
				throw new IOException("Skin download returned " + response.statusCode());
			}
			byte[] bytes = in.readNBytes(MAX_BYTES + 1);
			if (bytes.length > MAX_BYTES) {
				throw new IOException("Skin download too large");
			}
			if (!hash.equals(HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(bytes)))) {
				throw new IOException("Skin download failed its integrity check");
			}
			return bytes;
		}
	}
}
