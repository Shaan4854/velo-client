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
import java.util.HexFormat;
import java.util.Map;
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

	private static final Map<UUID, Entry> READY = new ConcurrentHashMap<>();
	private static final Map<UUID, Long> CHECKED_AT = new ConcurrentHashMap<>();
	private static final ExecutorService LOADER = Executors.newSingleThreadExecutor(r -> {
		Thread thread = new Thread(r, "velo-remote-skin");
		thread.setDaemon(true);
		thread.setPriority(Thread.MIN_PRIORITY);
		return thread;
	});

	private RemoteSkinCache() {
	}

	/** The shared skin to draw for this player, or null (not an offline-account Velo player, none shared, or not loaded yet). */
	public static Entry forPlayer(UUID uuid, String username) {
		if (uuid == null || uuid.version() != 3) { // only offline accounts have a UUID made from their name
			return null;
		}
		Entry ready = READY.get(uuid);
		long now = System.currentTimeMillis();
		Long at = CHECKED_AT.get(uuid);
		if ((at == null || now - at > (ready != null ? RECHECK_FOUND_MILLIS : RECHECK_MISSING_MILLIS))
				&& VeloUserRegistry.isOnline(uuid, username)) {
			CHECKED_AT.put(uuid, now);
			LOADER.execute(() -> refresh(uuid));
		}
		return ready;
	}

	private static void refresh(UUID uuid) {
		try {
			String base = VeloServerClient.serverBaseUrl();
			if (base == null) {
				return;
			}
			HttpResponse<String> info = VeloServerClient.HTTP.send(HttpRequest.newBuilder(
					URI.create(base + "/v1/skin/of/" + uuid.toString().replace("-", "")))
					.timeout(Duration.ofSeconds(15)).GET().build(), HttpResponse.BodyHandlers.ofString());
			if (info.statusCode() == 404) {
				READY.remove(uuid);
				return;
			}
			if (info.statusCode() / 100 != 2) {
				return;
			}
			JsonObject json = JsonParser.parseString(info.body()).getAsJsonObject();
			String hash = json.get("skinId").getAsString();
			boolean slim = json.has("slim") && json.get("slim").getAsBoolean();
			if (!hash.matches("[0-9a-f]{64}")) {
				return;
			}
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
			MinecraftClient.getInstance().execute(() -> {
				Identifier texture = net.veloclient.velo.client.gui.VeloSkinsScreen.texture(textureId, png);
				if (texture != null) {
					READY.put(uuid, new Entry(texture, slim));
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
