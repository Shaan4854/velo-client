package net.veloclient.velo.client.network;

import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import net.veloclient.velo.VeloClient;

import java.net.URI;
import java.net.http.WebSocket;
import java.time.Duration;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;

/**
 * Fork backend only: one WebSocket that tells us "something changed" (online list, friend/party/chat events) so the
 * normal HTTP reads run at once instead of on a timer. It carries no data of its own, so if it drops everything keeps
 * working through the slower polling (see {@link #connected()}); we reconnect with a growing delay.
 */
public final class VeloRealtime {

	private static final long PING_EVERY_SECONDS = 25;
	private static final long MAX_BACKOFF_SECONDS = 60;

	private static final Object LOCK = new Object();
	private static ScheduledExecutorService executor;
	private static WebSocket socket;
	private static String base;
	private static String token;
	private static volatile int generation;
	private static long backoffSeconds = 2;
	private static volatile boolean connected;
	/**
	 * Consecutive failed connects (a drop counts too). A socket that has failed this many times in a row is not coming
	 * back soon, and the player has no real-time updates anyway, so the online poll drops to 60 s until a socket does
	 * connect (see {@link #socketHopeless()}). Any successful connect clears it.
	 */
	private static volatile int connectFailures;
	/** How many consecutive failures make the socket hopeless. 0 disables the gate, which is how the proof measures the
	 *  old 8 s/20 s behaviour with the same build. */
	private static final int HOPELESS_AFTER = Integer.getInteger("velo.socketHopelessAfter", envInt("VELO_SOCKET_HOPELESS_AFTER", fileInt("socket-hopeless-after.txt", 5)));

	static {
		StringBuilder veloProperties = new StringBuilder();
		for (String key : System.getProperties().stringPropertyNames()) {
			if (key.startsWith("velo.")) {
				veloProperties.append(key).append('=').append(System.getProperty(key)).append(' ');
			}
		}
		net.veloclient.velo.VeloClient.LOGGER.info("Velo realtime: hopelessAfter={} env={} properties=[{}]",
				HOPELESS_AFTER, System.getenv("VELO_SOCKET_HOPELESS_AFTER"), veloProperties);
	}

	/**
	 * The last resort, and the only one a proof can always set: a file in the instance. The game JVM receives neither
	 * JAVA_TOOL_OPTIONS nor the launcher's environment (the launcher passes only its own properties), so a knob a proof
	 * must control is read from {@code <gameDir>/velo/}.
	 */
	private static int fileInt(String fileName, int fallback) {
		try {
			var loader = net.fabricmc.loader.api.FabricLoader.getInstance();
			java.nio.file.Path path = loader.getConfigDir().resolve("velo-client").resolve(fileName);
			String home = System.getProperty("velo.home");
			if (home != null && java.nio.file.Files.exists(java.nio.file.Path.of(home).resolve(fileName))) {
				path = java.nio.file.Path.of(home).resolve(fileName);
			} else if (!java.nio.file.Files.exists(path)) {
				path = loader.getGameDir().resolve("velo").resolve(fileName);
			}
			net.veloclient.velo.VeloClient.LOGGER.info("Velo realtime: knob {} at {} exists={}", fileName, path, java.nio.file.Files.exists(path));
			if (!java.nio.file.Files.exists(path)) {
				return fallback;
			}
			return Integer.parseInt(java.nio.file.Files.readString(path).trim());
		} catch (Throwable ignored) {
			return fallback;
		}
	}

	/** The environment variable, for when the JVM property did not arrive. */
	private static int envInt(String name, int fallback) {
		String value = System.getenv(name);
		if (value == null) {
			return fallback;
		}
		try {
			return Integer.parseInt(value.trim());
		} catch (NumberFormatException e) {
			return fallback;
		}
	}
	private static final long HOPELESS_POLL_MILLIS = 60_000;
	/** Latency probe for tests: millis of the last nudge received. */
	public static volatile long lastNudgeAt;
	/** Counts nudges received (tests). */
	public static volatile int nudges;

	private VeloRealtime() {
	}

	/** True while the socket is open, so the pollers may relax to a safety-net pace. */
	static boolean ownsGeneration(int generationToCheck) {
		return generation == generationToCheck;
	}

	public static boolean connected() {
		return connected;
	}

	/**
	 * True when the socket has failed to connect {@value #HOPELESS_AFTER} times in a row: real-time is not working for
	 * this player whatever the timer does, so the caller should poll slowly instead of at the busy 8 s pace.
	 */
	/** The configured failure count at which the online poll drops, 0 when the gate is off. */
	public static int hopelessAfter() {
		return HOPELESS_AFTER;
	}

	public static boolean socketHopeless() {
		return !connected && HOPELESS_AFTER > 0 && connectFailures >= HOPELESS_AFTER;
	}

	/** How many consecutive connects have failed - read by the poll log so a proof can see the gate's input. */
	public static int connectFailureCount() {
		return connectFailures;
	}

	/** The poll period to use when there is no socket: 8 s/20 s normally, 60 s once the socket has given up. */
	public static long noSocketPollMillis(long busyMillis, long idleMillis, boolean busy) {
		return socketHopeless() ? HOPELESS_POLL_MILLIS : busy ? busyMillis : idleMillis;
	}

	/** Starts (or restarts for a new token / server) the socket. Cheap to call on every heartbeat tick. */
	public static void ensure(String serverBase, String sessionToken) {
		if (serverBase == null || sessionToken == null || Boolean.getBoolean("velo.noRealtime")) {
			return;
		}
		synchronized (LOCK) {
			if (serverBase.equals(base) && sessionToken.equals(token) && (socket != null || executor != null && pendingConnect)) {
				return;
			}
			closeLocked();
			base = serverBase;
			token = sessionToken;
			backoffSeconds = 2;
			if (executor == null) {
				executor = Executors.newSingleThreadScheduledExecutor(r -> {
					Thread thread = new Thread(r, "velo-realtime");
					thread.setDaemon(true);
					return thread;
				});
				executor.scheduleWithFixedDelay(VeloRealtime::ping, PING_EVERY_SECONDS, PING_EVERY_SECONDS, TimeUnit.SECONDS);
			}
			int gen = ++generation;
			connectLocked(gen);
		}
	}

	public static void stop() {
		synchronized (LOCK) {
			closeLocked();
			base = null;
			token = null;
			++generation;
		}
	}

	private static boolean pendingConnect;

	private static void closeLocked() {
		connected = false;
		pendingConnect = false;
		WebSocket old = socket;
		socket = null;
		if (old != null) {
			try {
				old.sendClose(WebSocket.NORMAL_CLOSURE, "bye");
			} catch (Exception ignored) {
				// closing anyway
			}
		}
	}

	private static void connectLocked(int gen) {
		String url = base.replaceFirst("^http", "ws").replaceAll("/+$", "") + "/v1/ws";
		pendingConnect = true;
		VeloServerClient.HTTP.newWebSocketBuilder()
			.connectTimeout(Duration.ofSeconds(10))
			.header("Authorization", "Bearer " + token)
			.buildAsync(URI.create(url), new Listener(gen, base))
			.whenComplete((ws, error) -> {
				synchronized (LOCK) {
					if (gen != generation) {
						if (ws != null) {
							ws.abort();
						}
						return;
					}
					if (error != null) {
						pendingConnect = false;
						VeloClient.LOGGER.debug("Velo realtime unavailable: {}", String.valueOf(error.getMessage()));
						scheduleReconnectLocked(gen);
					}
				}
			});
	}

	private static void scheduleReconnectLocked(int gen) {
		connected = false;
		socket = null;
		pendingConnect = false;
		connectFailures++;
		long delay = backoffSeconds;
		backoffSeconds = Math.min(MAX_BACKOFF_SECONDS, backoffSeconds * 2);
		if (executor == null) {
			return;
		}
		executor.schedule(() -> {
			synchronized (LOCK) {
				if (gen == generation && base != null && token != null && socket == null) {
					connectLocked(gen);
				}
			}
		}, delay, TimeUnit.SECONDS);
	}

	private static void ping() {
		WebSocket ws;
		synchronized (LOCK) {
			ws = socket;
		}
		if (ws != null) {
			ws.sendText("ping", true);
		}
	}

	private static final class Listener implements WebSocket.Listener {
		private final int gen;
		private final String origin;
		private final StringBuilder text = new StringBuilder();

		Listener(int gen, String origin) {
			this.gen = gen;
			this.origin = origin;
		}

		@Override
		public void onOpen(WebSocket webSocket) {
			synchronized (LOCK) {
				if (gen != generation) {
					webSocket.abort();
					return;
				}
				socket = webSocket;
				pendingConnect = false;
				connected = true;
				backoffSeconds = 2;
				connectFailures = 0;
			}
			VeloClient.LOGGER.info("Velo realtime connected");
			webSocket.request(1);
		}

		@Override
		public CompletionStage<?> onText(WebSocket webSocket, CharSequence data, boolean last) {
			text.append(data);
			if (last) {
				String message = text.toString();
				text.setLength(0);
				handle(message);
			}
			webSocket.request(1);
			return null;
		}

		private void handle(String message) {
			if (gen != generation || "pong".equals(message)) {
				return;
			}
			try {
				JsonObject json = JsonParser.parseString(message).getAsJsonObject();
				String type = json.has("t") ? json.get("t").getAsString() : "";
				if (type.equals("online")) {
					lastNudgeAt = System.currentTimeMillis();
					nudges++;
					// Worker 9ff5030b carries the change in the frame: apply it and skip the read. An older server sends
					// only {t:"online", v} and falls through to the read, so both behave exactly as they did before.
					if (!VeloServerClient.applyPushedOnline(json, origin, gen)) {
						long version = json.has("v") && json.get("v").isJsonPrimitive() ? json.get("v").getAsLong() : -1;
						if (version < 0 || version > VeloServerClient.onlineVersionSeen()) {
							VeloServerClient.pollNow();
						}
					}
				} else if (type.equals("social")) {
					lastNudgeAt = System.currentTimeMillis();
					nudges++;
					if (json.has("events") && json.get("events").isJsonArray()) {
						long seq = json.has("seq") && json.get("seq").isJsonPrimitive() ? json.get("seq").getAsLong() : -1;
						boolean reset = json.has("reset") && json.get("reset").isJsonPrimitive() && json.get("reset").getAsBoolean();
						SocialClient.applyPushed(seq, reset, json.getAsJsonArray("events"));
					} else {
						SocialClient.nudge();
					}
				} else if (type.equals("notes")) {
					// a note was saved, checked, deleted, left, reported, given an image or a board was cleared: ask for
					// the list now instead of waiting for the 300 s safety net. Drawing strokes (/v1/notes/live) and
					// seen marks are deliberately not nudged - they fire many times a second and coalesce on the write.
					lastNudgeAt = System.currentTimeMillis();
					nudges++;
					net.veloclient.velo.dev.notes.NoteStore.requestRefresh();
				}
			} catch (Exception ignored) {
				// a malformed nudge is not worth anything
			}
		}

		@Override
		public CompletionStage<?> onClose(WebSocket webSocket, int statusCode, String reason) {
			dropped(webSocket);
			return null;
		}

		@Override
		public void onError(WebSocket webSocket, Throwable error) {
			dropped(webSocket);
		}

		private void dropped(WebSocket webSocket) {
			synchronized (LOCK) {
				if (gen != generation || socket != webSocket) {
					return;
				}
				VeloClient.LOGGER.info("Velo realtime dropped, falling back to polling");
				scheduleReconnectLocked(gen);
			}
			// the polling fallback should catch up now rather than at its slow pace
			VeloServerClient.pollNow();
			SocialClient.nudge();
		}
	}
}
