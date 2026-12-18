package net.veloclient.velo.client.network;

import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import net.veloclient.velo.VeloClient;
import net.veloclient.velo.client.auth.VeloAccountAuth;
import net.veloclient.velo.client.cosmetics.CapeDefinition;
import net.veloclient.velo.client.cosmetics.CapeManager;

import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.time.Duration;
import java.util.HashMap;
import java.util.Map;
import java.util.Optional;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;

/**
 * Talks to a self-hosted Velo Client server (see {@code /server}) so this
 * client and others running Velo Client can see each other's badge/cape.
 * Runs entirely on its own background scheduler - never touches the render
 * thread - and degrades to a no-op the moment {@link VeloNetworkConfig}
 * isn't configured, so a player who's never set a server URL sees zero
 * behavior change.
 *
 * <p>The identity handshake ({@link #authenticate}) is the same
 * join-a-server / hasJoined flow real Minecraft servers use for online-mode
 * auth: the client's real access token is only ever sent to Mojang, never to
 * this server (see server/MojangSessionVerifier.java for the other half).
 * The token comes from the running game's own session ({@link
 * GameSessionReader}) - that's what makes this work no matter which launcher
 * started the game - with the Velo launcher's {@code account.json} only as a
 * fallback for refreshing an expired token of that same account.
 */
public final class VeloServerClient {

	/** Same text as the 1.8.9 build's VeloNetwork for offline accounts. */
	public static final String OFFLINE_ACCOUNT_MESSAGE = "Offline account - sign in with a Microsoft account to use Velo Network";

	/** True for a real game started with an offline account (see {@link GameSessionReader#isOfflineSession()}). */
	public static boolean isOfflineGameSession() {
		return GameSessionReader.isOfflineSession();
	}

	/** Extra heartbeat fields from features outside the core (dev build: the pet you have out). */
	public static final java.util.List<java.util.function.Consumer<JsonObject>> HEARTBEAT_EXTRAS = new java.util.concurrent.CopyOnWriteArrayList<>();
	/** Called with the online list's users after each poll (dev build: other players' pets). */
	public static final java.util.List<java.util.function.Consumer<com.google.gson.JsonArray>> ONLINE_LISTENERS = new java.util.concurrent.CopyOnWriteArrayList<>();

	// Deliberately independent of the server-advertised heartbeat interval
	// (see VerifyResponse#heartbeatIntervalSeconds) - a short, fixed period
	// keeps newly-joined players' badges appearing quickly for everyone else
	// without needing to coordinate the two sides' timing.
	private static final long TICK_INTERVAL_SECONDS = 20;
	private static final long POLL_BUSY_MILLIS = 8_000;
	private static final long POLL_IDLE_MILLIS = 20_000;
	/** Heartbeat period: the server's advertised one (clamped 20..300 s), 20 s until it said. */
	private static volatile long tickIntervalMillis = TICK_INTERVAL_SECONDS * 1000;
	private static volatile long lastTickAt;
	private static volatile long lastPollAt;
	/** The poll period last written to the log, so a proof sees the branch that was chosen without spamming. */
	private static long loggedPollEvery = -1;
	/** Consecutive failed online polls, and the earliest time the next one may run (see {@link #pollFailed}). */
	private static int pollFailures;
	private static volatile long pollRetryAt;
	/** The fork backend said it speaks the realtime socket (see {@link VeloRealtime}). */
	private static volatile boolean realtimeAdvertised;
	/**
	 * Quota (2026-12-16): the account gets 100,000 requests a day for every player, so a poll must not be the thing a
	 * client spends its day on. With the socket open the timer poll is only a safety net: it stands down while nudges
	 * are arriving (a nudge IS the change), falls back to 60 s when the socket is quiet, and the 8 s/20 s pace only
	 * applies when there is no socket at all.
	 */
	private static final long POLL_SAFETY_MILLIS = 300_000;
	private static final long POLL_SOCKET_QUIET_MILLIS = 60_000;
	/** A nudge within this window means the socket is delivering, so the timer poll can stay out of the way. */
	private static final long NUDGE_FRESH_MILLIS = 120_000;
	/** Bursts of nudges cost one poll, not one each. */
	private static final long NUDGE_COALESCE_MILLIS = 5_000;
	/**
	 * A backend that refuses every request must not be polled at the socket-less 8 s pace: the next attempt waits
	 * 15 s, then 30, 60, 120, 240, 300 (capped), so a whole day of 500s costs a few hundred requests, not 10,800.
	 * Any success clears it.
	 */
	private static final long POLL_BACKOFF_FIRST_MILLIS = 15_000;
	private static final long POLL_BACKOFF_MAX_MILLIS = 300_000;
	private static volatile boolean staffRouteAdvertised = true;

	/** The online feed version this client has already read, so a nudge for a version we hold costs nothing. */
	static long onlineVersionSeen() {
		return onlineVersion;
	}

	/** A realtime nudge arrived: run the online read now (on the client's own thread so reads never overlap). */	static void pollNow() {
		ScheduledExecutorService s = scheduler;
		String base = serverBaseUrl();
		if (s == null || base == null || sessionToken.get() == null) {
			return;
		}
		s.execute(() -> {
			// several nudges can land inside one change (online + social); they are one read, not several
			long now = System.currentTimeMillis();
			if (now < pollRetryAt || now - lastPollAt < NUDGE_COALESCE_MILLIS) {
				return;
			}
			poll(base);
			fetchOfflineLooks(base);
		});
	}

	/** Honors the server's heartbeatIntervalSeconds (the fork backend asks for 60 s to stay inside the free plan). */
	private static void applyAdvertisedIntervals(JsonObject response) {
		if (response != null && response.has("realtime") && response.get("realtime").isJsonPrimitive()) {
			realtimeAdvertised = response.get("realtime").getAsBoolean();
		}
		if (response != null && response.has("staffRoute") && response.get("staffRoute").isJsonPrimitive()) {
			staffRouteAdvertised = response.get("staffRoute").getAsBoolean();
		}
		if (response != null && response.has("heartbeatIntervalSeconds") && response.get("heartbeatIntervalSeconds").isJsonPrimitive()) {
			long seconds = response.get("heartbeatIntervalSeconds").getAsLong();
			long applied = Math.max(20, Math.min(300, seconds));
			if (applied != tickIntervalMillis / 1000) {
				// the quota audit has to show the client following the server, not just claim it: 300 s must pass through
				RequestCounts.note("HEARTBEAT interval=" + applied + "s advertised=" + seconds + "s");
			}
			tickIntervalMillis = applied * 1000;
		}
	}
	/** Other players' cosmetics are fetched this often (the public /v1/online list, cheap) - 20 s felt laggy. */
	private static final long POLL_INTERVAL_SECONDS = 5;
	private static final java.util.concurrent.atomic.AtomicBoolean SYNC_QUEUED = new java.util.concurrent.atomic.AtomicBoolean();
	// Mojang rate-limits session/minecraft/join; a failing auth used to be
	// retried every single tick (20s) forever.
	private static final long AUTH_RETRY_MILLIS = 120_000;

	public static final HttpClient HTTP = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(10)).build();

	private static final AtomicReference<String> sessionToken = new AtomicReference<>();
	// Keep an origin binding for queued cosmetic requests, without retaining an invalidated token.
	private record EndpointSession(String base, java.lang.ref.WeakReference<String> token) {
	}
	private static volatile EndpointSession endpointSession;
	private static volatile String authenticatedUuid;
	private static volatile long nextAuthAttemptMillis;
	private static ScheduledExecutorService scheduler;

	/**
	 * Human-readable connection state for the UI (Friends screen, Velo Network settings) - this
	 * used to fail silently at debug log level, so an unreachable server (e.g. the reverse proxy
	 * answering 502 because the backend was down) just looked like "nobody else has Velo".
	 */
	private static volatile String status = "Not connected";
	private static volatile boolean warnedUnreachable;

	/** Whether a custom (non-Store) equipped cape is uploaded and shown to other Velo users - see {@code VeloNetworkModule}. */
	public static volatile boolean shareCustomCapes = true;

	private VeloServerClient() {
	}

	/** Thrown for a non-2xx reply, so callers can tell "server said no" (e.g. 401) apart from "couldn't reach it". */
	public static final class HttpStatusException extends java.io.IOException {
		public final int status;

		public HttpStatusException(int status, String message) {
			super(message);
			this.status = status;
		}
	}

	public static String status() {
		return status;
	}

	public static boolean isRunning() {
		return scheduler != null;
	}

	/** The live session token, or null until authenticated - shared with {@link SocialClient}. */
	/** The (dashless) UUID the game is signed in as, or null for offline / dev sessions. */
	public static String sessionUuid() {
		return GameSessionReader.read().map(ActiveAccountReader.Account::uuid).orElse(null);
	}

	public static String sessionToken() {
		return sessionToken.get();
	}

	/** A token may only go to the configured server that issued it. */
	public static String sessionTokenForServer(String base) {
		String token = sessionToken.get();
		EndpointSession endpoint = endpointSession;
		return token != null && endpoint != null && endpoint.token().get() == token && endpoint.base().equals(base)
				? token : null;
	}

	/** True while the live session came from an offline claim (not Microsoft). */
	private static volatile boolean offlineClaimSession;

	/** The session token for the offline-cosmetics gate: an offline claim does not count as a "real" Velo session. */
	public static String sessionTokenForOfflineGate() {
		return offlineClaimSession ? null : sessionToken.get();
	}

	/** Dashless uuid of the authenticated account, or null. */
	public static String authenticatedUuid() {
		return authenticatedUuid;
	}

	/** "Retry" on the Friends screen: try signing in again right away instead of waiting for the next retry slot. */
	public static void retryNow() {
		nextAuthAttemptMillis = 0;
		ScheduledExecutorService current = scheduler;
		if (current != null) {
			current.execute(VeloServerClient::tick);
		}
		SocialClient.wake();
	}

	/** Called by {@link SocialClient} when the server rejects the token, so the next tick re-authenticates. */
	static void invalidateSession(String token) {
		sessionToken.compareAndSet(token, null);
	}

	private static void reportReachable(String message) {
		status = message;
		warnedUnreachable = false;
	}

	private static void reportUnreachable(String message, Exception cause) {
		status = message;
		if (!warnedUnreachable) {
			warnedUnreachable = true;
			VeloClient.LOGGER.warn("Velo Network: {} ({})", message, cause.getMessage());
		} else {
			VeloClient.LOGGER.debug("Velo Network sync failed", cause);
		}
	}

	public static synchronized void start() {
		if (scheduler != null) {
			return;
		}
		status = "Connecting...";
		SocialClient.start();
		nextAuthAttemptMillis = 0;
		scheduler = Executors.newSingleThreadScheduledExecutor(r -> {
			Thread thread = new Thread(r, "velo-server-client");
			thread.setDaemon(true);
			return thread;
		});
		// Fork backend (free Cloudflare plan): the heartbeat period is the one the server advertises (60 s there).
		// The online poll only runs at 8 s/20 s when there is no socket; with one open, the socket's nudges are the
		// updates and the timer is a 300 s (or 60 s, if the socket has gone quiet) safety net.
		scheduler.scheduleWithFixedDelay(() -> {
			if (System.currentTimeMillis() - lastTickAt >= tickIntervalMillis) {
				tick();
			}
		}, 0, 5, TimeUnit.SECONDS);
		scheduler.scheduleWithFixedDelay(() -> {
			String base = serverBaseUrl();
			resetOnlineFor(base);
			long every;
			if (VeloRealtime.connected()) {
				long sinceNudge = System.currentTimeMillis() - VeloRealtime.lastNudgeAt;
				every = sinceNudge < NUDGE_FRESH_MILLIS ? POLL_SAFETY_MILLIS : POLL_SOCKET_QUIET_MILLIS;
			} else {
				// A socket that keeps failing to connect is not coming back soon and this player has no real-time updates
				// either way, so the poll slows to 60 s instead of spending 13,200 requests a day at 8 s. Any successful
				// connect puts it straight back to the normal cadence.
				every = VeloRealtime.noSocketPollMillis(POLL_BUSY_MILLIS, POLL_IDLE_MILLIS, ONLINE.size() > 1);
			}
			if (every != loggedPollEvery) {
				loggedPollEvery = every;
				VeloClient.LOGGER.info("Velo poll: every={}s socket={} hopeless={} connectFailures={} players={} hopelessAfter={}",
						every / 1000, VeloRealtime.connected(), VeloRealtime.socketHopeless(),
						VeloRealtime.connectFailureCount(), ONLINE.size(), VeloRealtime.hopelessAfter());
			}
			long now = System.currentTimeMillis();
			if (base != null && sessionToken.get() != null) {
				if (now >= pollRetryAt && now - lastPollAt >= every) {
					poll(base);
				}
				// A newly visible offline player should not have to wait for the socket safety poll.
				fetchOfflineLooks(base);
			}
		}, POLL_INTERVAL_SECONDS, POLL_INTERVAL_SECONDS, TimeUnit.SECONDS);
	}

	/**
	 * You changed what you wear (cape, wings, aura or their settings): publish it right away instead of at the next
	 * 20-second heartbeat. Changes within a quarter second are sent together.
	 */
	public static synchronized void syncSoon() {
		if (scheduler == null || !SYNC_QUEUED.compareAndSet(false, true)) {
			return;
		}
		scheduler.schedule(() -> {
			SYNC_QUEUED.set(false);
			tick();
		}, 250, TimeUnit.MILLISECONDS);
	}

	public static synchronized void stop() {
		VeloRealtime.stop();
		if (scheduler == null) {
			return;
		}
		scheduler.shutdownNow();
		scheduler = null;
		SocialClient.stop();
		status = "Disabled";
		String token = sessionToken.getAndSet(null);
		authenticatedUuid = null;
		clearOnlineFor(null);
		if (token != null) {
			// Best-effort "going offline now" rather than waiting out the
			// server's own session TTL - fire-and-forget on a throwaway
			// thread since the module's disabling right now and shouldn't
			// block on it.
			Thread.ofVirtual().start(() -> endSessionQuietly(token));
		}
	}

	/**
	 * The game is closing: tell the server we're going offline now (friends see it at once instead of after the session
	 * TTL), waiting at most two seconds so a slow or unreachable server never delays quitting.
	 */
	public static void stopOnGameExit() {
		String token = sessionToken.getAndSet(null);
		if (token != null) {
			Thread end = Thread.ofPlatform().daemon().start(() -> endSessionQuietly(token));
			try {
				end.join(2000);
			} catch (InterruptedException e) {
				Thread.currentThread().interrupt();
			}
		}
		stop();
	}

	/** The configured server's base URL, or null if none - shared with {@code RemoteCapeCache}'s downloads. */
	public static String serverBaseUrl() {
		VeloNetworkConfig config = VeloNetworkConfig.load();
		return config.isConfigured() ? config.normalizedUrl() : null;
	}

	/** Whether the server has a staff route. The fork backend advertises {@code staffRoute: false} with the session, and
	 * then {@code SocialClient.staffLevel()} does not ask at all - it used to ask once a minute, 404 every time. */
	public static boolean staffRoute() {
		return staffRouteAdvertised;
	}

	private static void tick() {
		lastTickAt = System.currentTimeMillis();
		try {
			String base = serverBaseUrl();
			resetOnlineFor(base);
			if (base == null) {
				return;
			}
			// Switched accounts in-game (e.g. the session fixer) - the old
			// session would keep badging the previous account's name.
			Optional<ActiveAccountReader.Account> gameAccount = GameSessionReader.read();
			if (sessionToken.get() != null && gameAccount.isPresent()
					&& !gameAccount.get().uuid().equals(authenticatedUuid)) {
				String old = sessionToken.getAndSet(null);
				endSessionQuietly(old);
			}
			if (sessionToken.get() == null) {
				authenticate(base, gameAccount);
			}
			String token = sessionToken.get();
			if (token == null) {
				if (gameAccount.isEmpty() && ActiveAccountReader.read().isEmpty()) {
					status = "Offline account - sign in with a Microsoft account to use Velo Network";
				}
				return;
			}
			if (realtimeAdvertised) {
				VeloRealtime.ensure(base, token);
			}
			// Safety net (Gemini's plan): pull the four publish-relevant files before the body is built, so a change the
			// tick watcher missed still reaches the server on this heartbeat. pull() is the existing thread-safe read.
			for (String shared : new String[] {"cosmetics-cape.json", "cosmetics-wear.json", "name-style.json", "cosmetics-emotes.json"}) {
				net.veloclient.velo.client.cosmetics.LockerFileSync.pull(shared);
			}
			// TEMPORARY INSTRUMENT (locker proof): the built value and the gate behind it, for the four categories that
			// were not reaching the feed. Remove with the wings instrument.
			try {
				net.veloclient.velo.client.cosmetics.CapeManager.capeDebug(
						"GATES cape: moduleOn=" + net.veloclient.velo.client.cosmetics.CapeManager.moduleOn("cape-cosmetics")
						+ " equipped=" + net.veloclient.velo.client.cosmetics.CapeManager.equipped().map(d -> d.id()).orElse("-")
						+ " published=" + publishedCapeId(base, token));
				net.veloclient.velo.client.cosmetics.CapeManager.capeDebug(
						"GATES cape file: equipped=" + net.veloclient.velo.client.cosmetics.CapeManager.fileEquippedId()
						+ " resolved=" + net.veloclient.velo.client.cosmetics.CapeManager.resolveLibraryId(
								net.veloclient.velo.client.cosmetics.CapeManager.fileEquippedId())
						+ " library=" + net.veloclient.velo.client.cosmetics.CapeManager.library().size());
				net.veloclient.velo.client.cosmetics.CapeManager.capeDebug(
						"GATES wear: built=" + net.veloclient.velo.client.cosmetics.wear.WearManager.networkValue()
						+ " slots=" + net.veloclient.velo.client.cosmetics.wear.WearManager.equippedAll()
						+ " catalog=" + net.veloclient.velo.client.cosmetics.wear.WearManager.all().size());
				net.veloclient.velo.client.cosmetics.CapeManager.capeDebug(
						"GATES namestyle: ownEnabled=" + net.veloclient.velo.client.namestyle.NameStyles.ownEnabled()
						+ " plus=" + net.veloclient.velo.client.namestyle.NameStyles.plus()
						+ " own=" + net.veloclient.velo.client.namestyle.NameStyles.own().encode()
						+ " networkValue=" + net.veloclient.velo.client.namestyle.NameStyles.networkValue());
				net.veloclient.velo.client.cosmetics.CapeManager.capeDebug(
						"GATES emote: networkValue=" + net.veloclient.velo.client.emotes.Emotes.networkValue()
						+ " slot0=" + net.veloclient.velo.client.emotes.EmoteCatalog.slot(0)
						+ " owned=" + net.veloclient.velo.client.emotes.EmoteCatalog.owned());
			} catch (Throwable t) {
				net.veloclient.velo.client.cosmetics.CapeManager.capeDebug("GATES failed: " + t);
			}
			String capeId = publishedCapeId(base, token);
			try {
				String accepted = heartbeat(base, token, capeId);
				if (capeId != null && capeId.startsWith(CustomCapeUploader.CUSTOM_PREFIX) && !capeId.equals(accepted)) {
					// Server no longer has our upload (data reset, or removed) - forget the mapping
					// so the next tick re-uploads (a removed/banned cape is then refused for good).
					CustomCapeUploader.forget(capeId);
				}
			} catch (HttpStatusException e) {
				if (e.status == 401) {
					sessionToken.compareAndSet(token, null);
				}
				return;
			}
			// A heartbeat publishes the local change; the socket sends the remote delta. Bootstrap once if
			// the socket has not connected, then let the existing poll timer handle HTTP fallback/backoff.
			long now = System.currentTimeMillis();
			if (!VeloRealtime.connected() && (!onlineSeen || !base.equals(onlineBase))
					&& now >= pollRetryAt && now - lastPollAt >= NUDGE_COALESCE_MILLIS) {
				poll(base);
			}
			reportReachable("Connected");
		} catch (HttpStatusException e) {
			reportUnreachable(e.status >= 500
					? "Velo server is down (HTTP " + e.status + ") - try again later"
					: "Velo server rejected the request (HTTP " + e.status + ")", e);
		} catch (Exception e) {
			// Network blips land here - keep the session token, just try again next tick.
			reportUnreachable("Can't reach the Velo server", e);
		}
	}

	/** Store capes publish their catalog id; a custom cape publishes {@code custom:<hash>} after uploading it once. */
	private static String publishedCapeId(String base, String token) {
		// Cosmetic Cloaks off = no cloak for others either. (Switching it off used to unequip the cloak for good - a
		// profile or server auto-profile with the module off wiped the Locker's choice on every load.)
		Optional<CapeDefinition> equipped = CapeManager.moduleOn("cape-cosmetics") ? CapeManager.equipped() : Optional.empty();
		// TEMPORARY INSTRUMENT (locker proof run 31): which of the three gates stopped the cloak from being published.
		net.veloclient.velo.client.cosmetics.CapeManager.capeDebug("publishedCapeId moduleOn="
				+ CapeManager.moduleOn("cape-cosmetics") + " equippedPresent=" + equipped.isPresent()
				+ " id=" + equipped.map(d -> d.id() + "/" + d.sourceItemId()).orElse("-"));
		try {
			net.veloclient.velo.VeloClient.LOGGER.info("Velo cape publish: moduleOn={} equippedPresent={} id={}",
					CapeManager.moduleOn("cape-cosmetics"), equipped.isPresent(),
					equipped.map(d -> d.id() + "/" + d.sourceItemId()).orElse("-"));
		} catch (Throwable t) {
			net.veloclient.velo.VeloClient.LOGGER.info("Velo cape publish: instrument failed {}", t.toString());
		}
		if (equipped.isEmpty()) {
			return null;
		}
		CapeDefinition definition = equipped.get();
		if (definition.sourceItemId() != null && !definition.sourceItemId().isBlank()) {
			return definition.sourceItemId();
		}
		if (!shareCustomCapes) {
			return null;
		}
		return CustomCapeUploader.publishedIdFor(base, token, definition);
	}

	private static void authenticate(String base, Optional<ActiveAccountReader.Account> gameAccount) {
		long now = System.currentTimeMillis();
		if (now < nextAuthAttemptMillis) {
			return;
		}
		nextAuthAttemptMillis = now + AUTH_RETRY_MILLIS;

		if (gameAccount.isPresent() && tryAuthenticate(base, gameAccount.get())) {
			nextAuthAttemptMillis = 0;
			return;
		}
		if (gameAccount.isEmpty()) {
			Optional<ActiveAccountReader.Account> offline = GameSessionReader.readOffline();
			if (offline.isPresent() && (GameSessionReader.isOfflineSession() || ActiveAccountReader.read().isEmpty())) {
				if (tryOfflineClaim(base, offline.get())) {
					nextAuthAttemptMillis = 0;
				}
				return;
			}
		}
		if (gameAccount.isEmpty() && GameSessionReader.isOfflineSession()) {
			// Offline game: never fall back to the launcher's saved (Microsoft) account - that would put its badge and
			// cosmetics on a different player (e.g. after switching accounts in the launcher mid-game).
			reportUnreachable(OFFLINE_ACCOUNT_MESSAGE, new IllegalStateException("offline account"));
			return;
		}
		// The game's own token can expire in a very long session - the Velo
		// launcher's saved account can refresh it, but only if it's the same
		// account actually playing (never badge someone else's name).
		Optional<ActiveAccountReader.Account> saved = ActiveAccountReader.read();
		if (saved.isEmpty()) {
			if (gameAccount.isEmpty()) {
				reportUnreachable("No signed-in Minecraft account to sign in to Velo Network with", new IllegalStateException("no account"));
			}
			return;
		}
		String savedUuid = normalizeUuid(saved.get().uuid());
		if (gameAccount.isPresent() && !gameAccount.get().uuid().equals(savedUuid)) {
			return;
		}
		ActiveAccountReader.Account account = saved.get();
		if (!account.tokenLikelyValid()) {
			try {
				VeloAccountAuth.RefreshedSession refreshed = VeloAccountAuth.refreshActiveAccount();
				account = new ActiveAccountReader.Account(refreshed.uuid(), refreshed.username(), refreshed.accessToken(), Long.MAX_VALUE);
			} catch (VeloAccountAuth.AuthRefreshException e) {
				reportUnreachable("Your Minecraft sign-in expired - restart the game from the launcher", e);
				return;
			}
		}
		if (tryAuthenticate(base, account)) {
			nextAuthAttemptMillis = 0;
		}
	}

	/** Fork backend: an offline account signs in with its own uuid, name and a per-install secret (trust on first use). */
	private static boolean tryOfflineClaim(String base, ActiveAccountReader.Account account) {
		try {
			String uuid = normalizeUuid(account.uuid());
			JsonObject body = new JsonObject();
			body.addProperty("uuid", uuid);
			body.addProperty("username", account.username());
			body.addProperty("secret", OfflineIdentity.secret());
			body.addProperty("kind", "game");
			JsonObject response = postJson(base + "/v1/session/offline-claim", body);
			String token = requireString(response, "sessionToken");
			applyAdvertisedIntervals(response);
			authenticatedUuid = uuid;
			offlineClaimSession = true;
			endpointSession = new EndpointSession(base, new java.lang.ref.WeakReference<>(token));
			sessionToken.set(token);
			net.veloclient.velo.client.cosmetics.CosmeticsCatalog.refresh(true);
			return true;
		} catch (HttpStatusException e) {
			reportUnreachable(e.status == 403 ? "This offline name is already used by another Velo install - pick another name"
					: e.status >= 500 ? "Velo server is down (HTTP " + e.status + ") - try again later"
					: "Sign-in to the Velo server failed (HTTP " + e.status + ")", e);
			return false;
		} catch (Exception e) {
			reportUnreachable("Can't reach the Velo server", e);
			return false;
		}
	}

	private static boolean tryAuthenticate(String base, ActiveAccountReader.Account account) {
		String uuid = normalizeUuid(account.uuid());
		if (uuid == null || account.accessToken() == null || account.username() == null) {
			return false;
		}
		try {
			String serverId = requestChallenge(base, uuid, account.username());
			joinMojangSession(account.accessToken(), uuid, serverId);
			String token = verifySession(base, uuid, serverId);
			authenticatedUuid = uuid;
			offlineClaimSession = false;
			endpointSession = new EndpointSession(base, new java.lang.ref.WeakReference<>(token));
			sessionToken.set(token);
			// Fetch what you own right away - until then your equipped wings/cape couldn't be shown on you.
			StoreClient.refresh(true, null);
			// Signed in: the catalog now includes what you own (testing pairs the owner gave you too).
			net.veloclient.velo.client.cosmetics.CosmeticsCatalog.refresh(true);
			return true;
		} catch (HttpStatusException e) {
			reportUnreachable(e.status >= 500
					? "Velo server is down (HTTP " + e.status + ") - try again later"
					: "Sign-in to the Velo server failed (HTTP " + e.status + ")", e);
			return false;
		} catch (Exception e) {
			reportUnreachable("Sign-in to the Velo server failed: " + e.getMessage(), e);
			return false;
		}
	}

	private static String requestChallenge(String base, String uuid, String username) throws Exception {
		JsonObject body = new JsonObject();
		body.addProperty("uuid", uuid);
		body.addProperty("username", username);
		body.addProperty("kind", "game");
		JsonObject response = postJson(base + "/v1/session/challenge", body);
		return requireString(response, "serverId");
	}

	/** Mojang's own "join a server" call - our server never sees this access token, only that this succeeded. */
	private static void joinMojangSession(String accessToken, String uuid, String serverId) throws Exception {
		JsonObject body = new JsonObject();
		body.addProperty("accessToken", accessToken);
		body.addProperty("selectedProfile", uuid);
		body.addProperty("serverId", serverId);
		HttpRequest request = HttpRequest.newBuilder(URI.create("https://sessionserver.mojang.com/session/minecraft/join"))
				.header("Content-Type", "application/json")
				.timeout(Duration.ofSeconds(15))
				.POST(HttpRequest.BodyPublishers.ofString(body.toString()))
				.build();
		HttpResponse<String> response = HTTP.send(request, HttpResponse.BodyHandlers.ofString());
		if (response.statusCode() / 100 != 2) {
			throw new java.io.IOException("Mojang rejected the join request (" + response.statusCode() + ")");
		}
	}

	private static String verifySession(String base, String uuid, String serverId) throws Exception {
		JsonObject body = new JsonObject();
		body.addProperty("uuid", uuid);
		body.addProperty("serverId", serverId);
		body.addProperty("kind", "game");
		JsonObject response = postJson(base + "/v1/session/verify", body);
		applyAdvertisedIntervals(response);
		return requireString(response, "sessionToken");
	}

	/** Returns the cape id the server actually accepted (null if it rejected/cleared it). */
	private static String heartbeat(String base, String token, String capeId) throws Exception {
		JsonObject body = new JsonObject();
		body.addProperty("sessionToken", token);
		if (capeId != null) {
			body.addProperty("capeId", capeId);
		}
		String wingsId = net.veloclient.velo.client.cosmetics.wings.WingsManager.networkValue();
		if (wingsId != null) {
			body.addProperty("wingsId", wingsId);
		}
		// Whether to show the + of Velo+ on your badge to others (shared with the launcher's setting).
		body.addProperty("hidePlus", !PlusBadgeSetting.show());
		// The OG badge instead of the normal one (opt-in; the server only shows it for eligible accounts).
		body.addProperty("og", OgBadgeSetting.use());
		String auraId = net.veloclient.velo.client.cosmetics.aura.AuraManager.networkValue();
		if (auraId != null) {
			body.addProperty("auraId", auraId);
		}
		String wear = net.veloclient.velo.client.cosmetics.wear.WearManager.networkValue();
		if (wear != null) {
			body.addProperty("wear", wear);
		}
		String nameStyle = net.veloclient.velo.client.namestyle.NameStyles.networkValue();
		if (nameStyle != null) {
			body.addProperty("nameStyle", nameStyle);
		}
		String emote = net.veloclient.velo.client.emotes.Emotes.networkValue();
		if (emote != null) {
			body.addProperty("emote", emote);
		}
		for (var extra : HEARTBEAT_EXTRAS) {
			extra.accept(body);
		}
		JsonObject response = postJson(base + "/v1/heartbeat", body);
		if (response.has("ogEligible")) {
			OgBadgeSetting.setEligible(response.get("ogEligible").getAsBoolean());
		}
		// Older servers don't echo the cape back - treat that as "accepted as sent".
		if (!response.has("capeId")) {
			return capeId;
		}
		return response.get("capeId").isJsonNull() ? null : response.get("capeId").getAsString();
	}

	// The online list as last merged (uuid -> entry) and its feed version; a newer server answers ?since= with only
	// what changed, so a quiet poll is ~100 bytes instead of the whole list. Older servers just send the full list.
	private static final Map<String, JsonObject> ONLINE = new java.util.LinkedHashMap<>();
	private static long onlineVersion = -1;
	private static String onlineBase;

	private static synchronized void poll(String base) {
		String configured = serverBaseUrl();
		resetOnlineFor(configured);
		if (!base.equals(configured)) {
			return;
		}
		lastPollAt = System.currentTimeMillis();
		try {
			String url = base + "/v1/online" + (onlineVersion >= 0 ? "?since=" + onlineVersion : "");
			RequestCounts.hit(url);
			HttpRequest request = HttpRequest.newBuilder(URI.create(url))
					.timeout(Duration.ofSeconds(10))
					.header("Accept-Encoding", "gzip")
					.GET()
					.build();
			HttpResponse<byte[]> response = HTTP.send(request, HttpResponse.BodyHandlers.ofByteArray());
			configured = serverBaseUrl();
			if (!base.equals(configured)) {
				resetOnlineFor(configured);
				return;
			}
			if (response.statusCode() / 100 != 2) {
				pollFailed(response.statusCode());
				return;
			}
			byte[] body = response.body();
			if (response.headers().firstValue("Content-Encoding").map(v -> v.equalsIgnoreCase("gzip")).orElse(false)) {
				try (var in = new java.util.zip.GZIPInputStream(new java.io.ByteArrayInputStream(body))) {
					body = in.readAllBytes();
				}
			}
			JsonObject json = JsonParser.parseString(new String(body, java.nio.charset.StandardCharsets.UTF_8)).getAsJsonObject();
			mergeOnlineFrame(json, false);
			pollFailures = 0;
			pollRetryAt = 0;
		} catch (Exception e) {
			onlineVersion = -1; // start over with the full list next time
			VeloClient.LOGGER.debug("Velo Network online-list poll failed", e);
			pollFailed(0);
		}
	}

	/**
	 * Applies an online frame. The HTTP read and a socket nudge carry the same shape, so both come through
	 * here: {@code users} with {@code delta:true} merges into what this client holds, without it the list is
	 * replaced. Returns false when the frame is not usable - no user list, or the server said to read - so the
	 * caller can fall back to the HTTP read exactly as before.
	 */
	private static synchronized void resetOnlineFor(String base) {
		if (!java.util.Objects.equals(base, onlineBase)) {
			clearOnlineFor(base);
		}
	}

	private static void clearOnlineFor(String base) {
		onlineBase = base;
		onlineVersion = -1;
		onlineSeen = false;
		ONLINE.clear();
		VeloUserRegistry.clear();
		net.veloclient.velo.client.skins.RemoteSkinCache.reset(base);
	}

	private static synchronized boolean mergeOnlineFrame(JsonObject json, boolean pushed) {
		if (json == null || !json.has("users") || !json.get("users").isJsonArray()) {
			return false;
		}
		if (json.has("read") && json.get("read").isJsonPrimitive() && json.get("read").getAsBoolean()) {
			return false;
		}
		boolean delta = json.has("delta") && json.get("delta").isJsonPrimitive() && json.get("delta").getAsBoolean();
		long version = json.has("version") && json.get("version").isJsonPrimitive() ? json.get("version").getAsLong() : -1;
		// A socket frame delayed behind the HTTP poll must not roll the applied look back.
		// An authoritative full HTTP snapshot can reset the server epoch after a restart.
		if ((pushed || delta) && version >= 0 && version < onlineVersion) {
			return true;
		}
		boolean changed = false;
		if (!delta) {
			Map<String, JsonObject> full = new java.util.LinkedHashMap<>();
			for (var element : json.getAsJsonArray("users")) {
				JsonObject user = element.getAsJsonObject();
				String uuid = normalizeUuid(user.has("uuid") ? user.get("uuid").getAsString() : null);
				if (uuid != null) {
					full.put(uuid, user);
				}
			}
			changed = !full.equals(ONLINE);
			ONLINE.clear();
			ONLINE.putAll(full);
		} else {
			for (var element : json.getAsJsonArray("users")) {
				JsonObject user = element.getAsJsonObject();
				String uuid = normalizeUuid(user.has("uuid") ? user.get("uuid").getAsString() : null);
				if (uuid != null) {
					changed |= !user.equals(ONLINE.put(uuid, user));
				}
			}
			if (json.has("removed")) {
				for (var element : json.getAsJsonArray("removed")) {
					changed |= ONLINE.remove(normalizeUuid(element.getAsString())) != null;
				}
			}
		}
		onlineVersion = version;
		if (!changed && onlineSeen) {
			return true; // nothing new: the registry, emotes and pets are already up to date
		}
		onlineSeen = true;
		Map<String, VeloUserRegistry.Entry> entries = new HashMap<>();
		Map<String, String> emotes = new HashMap<>();
		com.google.gson.JsonArray users = new com.google.gson.JsonArray();
		for (Map.Entry<String, JsonObject> e : ONLINE.entrySet()) {
			String uuid = e.getKey();
			JsonObject user = e.getValue();
			users.add(user);
			String username = user.has("username") && !user.get("username").isJsonNull() ? user.get("username").getAsString() : null;
			// Fork backend stamps when the emote started (server clock): one that began over 8 s before this answer is
			// too old to play now, so skip it instead of replaying it late.
			boolean staleEmote = user.has("emoteAtMillis") && json.has("serverTimeMillis")
					&& json.get("serverTimeMillis").getAsLong() - user.get("emoteAtMillis").getAsLong() > 8_000;
			if (!staleEmote && user.has("emote") && !user.get("emote").isJsonNull()) {
				emotes.put(uuid, user.get("emote").getAsString());
			}
			if (username != null) {
				boolean plus = user.has("plus") && !user.get("plus").isJsonNull() && user.get("plus").getAsBoolean();
				boolean og = user.has("og") && !user.get("og").isJsonNull() && user.get("og").getAsBoolean();
				entries.put(uuid, new VeloUserRegistry.Entry(username, str(user, "capeId"), str(user, "wingsId"), str(user, "auraId"), plus,
						str(user, "nameStyle"), str(user, "wear"), og, str(user, "shield")));
			}
		}
		VeloUserRegistry.replaceAll(entries);
		net.veloclient.velo.client.skins.RemoteSkinCache.acceptOnline(ONLINE);
		net.veloclient.velo.client.emotes.Emotes.onOnline(emotes);
		for (var listener : ONLINE_LISTENERS) {
			listener.accept(users);
		}
		return true;
	}

	/**
	 * A socket nudge that carries the change itself: apply it and skip the HTTP read. False means the frame was not
	 * usable (an older server, or one that said "read"), so the caller falls back to the read exactly as before.
	 */
	static synchronized boolean applyPushedOnline(JsonObject frame, String base, int generation) {
		if (scheduler == null || !VeloRealtime.ownsGeneration(generation) || !base.equals(onlineBase)) {
			return true; // a stopped or stale socket need not trigger an HTTP read
		}
		return mergeOnlineFrame(frame, true);
	}

	/**
	 * One failed online poll: space the next attempt out (15 s doubling to a 5 min cap) instead of retrying at the
	 * normal pace. A refused backend is not a reason to ask it more often.
	 */
	private static void pollFailed(int status) {
		pollFailures = Math.min(pollFailures + 1, 8);
		long delay = Math.min(POLL_BACKOFF_MAX_MILLIS, POLL_BACKOFF_FIRST_MILLIS << (pollFailures - 1));
		pollRetryAt = System.currentTimeMillis() + delay;
		VeloClient.LOGGER.info("Velo Network online poll failed ({}), next try in {} s", status == 0 ? "error" : String.valueOf(status), delay / 1000);
	}

	private static boolean onlineSeen;

	private static void endSessionQuietly(String token) {
		try {
			JsonObject body = new JsonObject();
			body.addProperty("sessionToken", token);
			String base = serverBaseUrl();
			if (base != null) {
				postJson(base + "/v1/session/end", body);
			}
		} catch (Exception ignored) {
			// Not worth surfacing - the session will simply expire on its own.
		}
	}

	private static long nextOfflineLookAt;
	private static int offlineLookFailures;

	/**
	 * The last in-game look of players we see who aren't online with Velo right now (they play on another client) - asked
	 * for in batches of up to 100 the render code queued (see VeloUserRegistry#offline). Failing is harmless.
	 */
	private static void fetchOfflineLooks(String base) {
		long now = System.currentTimeMillis();
		if (now < nextOfflineLookAt) {
			return;
		}
		java.util.List<String> wanted = VeloUserRegistry.takeWanted(100);
		if (wanted.isEmpty()) {
			return;
		}
		nextOfflineLookAt = now + 5_000;
		try {
			JsonObject body = new JsonObject();
			com.google.gson.JsonArray uuids = new com.google.gson.JsonArray();
			wanted.forEach(uuids::add);
			body.add("uuids", uuids);
			JsonObject json = postJson(base + "/v1/cosmetics/of", body);
			Map<String, VeloUserRegistry.Entry> found = new HashMap<>();
			for (var element : json.getAsJsonArray("users")) {
				JsonObject user = element.getAsJsonObject();
				String uuid = normalizeUuid(user.has("uuid") ? user.get("uuid").getAsString() : null);
				if (uuid == null) {
					continue;
				}
				found.put(uuid, new VeloUserRegistry.Entry("", str(user, "capeId"), str(user, "wingsId"), str(user, "auraId"), false, null,
						str(user, "wear"), false, str(user, "shield")));
			}
			VeloUserRegistry.putOffline(wanted, found);
			offlineLookFailures = 0;
		} catch (Exception e) {
			offlineLookFailures = Math.min(offlineLookFailures + 1, 6);
			nextOfflineLookAt = System.currentTimeMillis() + Math.min(300_000L, 15_000L << (offlineLookFailures - 1));
			VeloUserRegistry.offlineLookupFailed(wanted);
		}
	}

	private static String str(JsonObject json, String field) {
		return json.has(field) && !json.get(field).isJsonNull() ? json.get(field).getAsString() : null;
	}

	static JsonObject postJson(String url, JsonObject payload) throws Exception {
		RequestCounts.hit(url);
		HttpRequest request = HttpRequest.newBuilder(URI.create(url))
				.header("Content-Type", "application/json")
				.header("Accept", "application/json")
				.timeout(Duration.ofSeconds(15))
				.POST(HttpRequest.BodyPublishers.ofString(payload.toString()))
				.build();
		HttpResponse<String> response = HTTP.send(request, HttpResponse.BodyHandlers.ofString());
		if (response.statusCode() / 100 != 2) {
			throw new HttpStatusException(response.statusCode(), "Velo server returned " + response.statusCode() + ": " + response.body());
		}
		return JsonParser.parseString(response.body()).getAsJsonObject();
	}

	private static String requireString(JsonObject json, String field) throws java.io.IOException {
		if (!json.has(field) || json.get(field).isJsonNull()) {
			throw new java.io.IOException("Velo server response missing \"" + field + "\"");
		}
		return json.get(field).getAsString();
	}

	static String normalizeUuid(String uuid) {
		if (uuid == null) {
			return null;
		}
		String normalized = uuid.replace("-", "").toLowerCase();
		return normalized.length() == 32 ? normalized : null;
	}
}
