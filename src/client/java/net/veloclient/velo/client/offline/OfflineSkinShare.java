package net.veloclient.velo.client.offline;

import net.veloclient.velo.VeloClient;
import net.veloclient.velo.client.network.VeloServerClient;

import java.net.URI;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.util.Map;
import java.util.Objects;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * Shows an offline account's skin to other players: uploads the chosen skin PNG to the fork's backend
 * ({@code POST /v1/skin/upload}, authorised by the account's own Velo session) so their clients can draw it
 * (see {@code RemoteSkinCache}). Only runs while the offline-cosmetics unlock is active (a real offline game with a
 * backend session); Microsoft accounts keep their Mojang skin and never upload anything.
 *
 * <p>{@link #sync} is cheap and is called every few seconds: it only talks to the server when the wanted skin changed
 * since the last successful upload or removal, and never twice at once.
 */
final class OfflineSkinShare {

	private static final AtomicBoolean BUSY = new AtomicBoolean();
	private record Scope(String base, String account) {}
	private record Published(String skinId, boolean slim) {}
	/** Only a successful upload for this account/backend can trigger a later remove there. */
	private static final Map<Scope, Published> PUBLISHED = new ConcurrentHashMap<>();

	private OfflineSkinShare() {
	}

	static void sync(String skinId, boolean slim) {
		try {
			String base = VeloServerClient.serverBaseUrl();
			String account = net.veloclient.velo.config.VeloPaths.account();
			String token = base == null ? null : VeloServerClient.sessionTokenForServer(base);
			if (token == null || account == null || !account.equals(VeloServerClient.authenticatedUuid())) {
				return; // offline or account switch in progress
			}
			Scope scope = new Scope(base, account);
			Published want = skinId == null ? null : new Published(skinId, slim);
			if (Objects.equals(want, PUBLISHED.get(scope))) {
				return;
			}
			Path png = null;
			if (want != null) {
				var skin = net.veloclient.velo.client.skins.SkinLibrary.all().stream().filter(s -> s.id().equals(skinId)).findFirst().orElse(null);
				png = skin == null ? null : OfflineSkin.safePng(skin);
				if (png == null || !OfflineSkin.validPng(png)) {
					return; // the equip path already refuses such files; nothing to share
				}
			}
			if (!BUSY.compareAndSet(false, true)) {
				return;
			}
			Path file = png;
			Thread thread = new Thread(() -> {
				try {
					if (!token.equals(VeloServerClient.sessionTokenForServer(base))
							|| !account.equals(net.veloclient.velo.config.VeloPaths.account())
							|| !account.equals(VeloServerClient.authenticatedUuid())) {
						return; // don't publish the previously selected account's file after switching
					}
					if (want == null) {
						post(base + "/v1/skin/remove", token, new byte[0], "application/json");
						PUBLISHED.remove(scope);
					} else {
						post(base + "/v1/skin/upload?slim=" + (slim ? "1" : "0"), token, Files.readAllBytes(file), "image/png");
						PUBLISHED.put(scope, want);
					}
				} catch (Exception e) {
					VeloClient.LOGGER.debug("Sharing the offline skin failed (will retry)", e);
				} finally {
					BUSY.set(false);
				}
			}, "velo-skin-share");
			thread.setDaemon(true);
			thread.start();
		} catch (RuntimeException e) {
			VeloClient.LOGGER.debug("Offline skin share skipped", e);
		}
	}

	private static void post(String url, String token, byte[] body, String type) throws Exception {
		HttpRequest request = HttpRequest.newBuilder(URI.create(url))
				.header("Authorization", "Bearer " + token)
				.header("Content-Type", type)
				.timeout(Duration.ofSeconds(30))
				.POST(HttpRequest.BodyPublishers.ofByteArray(body))
				.build();
		HttpResponse<String> response = VeloServerClient.HTTP.send(request, HttpResponse.BodyHandlers.ofString());
		if (response.statusCode() / 100 != 2) {
			throw new java.io.IOException("Skin share returned " + response.statusCode());
		}
	}
}
