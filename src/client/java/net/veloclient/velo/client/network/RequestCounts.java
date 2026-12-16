package net.veloclient.velo.client.network;

/**
 * TEMPORARY INSTRUMENT (quota audit, 2026-12-16): counts every HTTP request this client makes to the Velo server, per
 * route, and writes a line a minute to {@code <gameDir>/velo/request-counts.log}. The point is arithmetic, not
 * guesswork: at a 5s online poll one client spends 17,280 requests a day on that route alone, and the whole account
 * gets 100,000. Remove with the other proof instruments.
 */
public final class RequestCounts {

	private static final java.util.Map<String, Integer> COUNTS = new java.util.concurrent.ConcurrentHashMap<>();
	private static final java.util.concurrent.atomic.AtomicLong START = new java.util.concurrent.atomic.AtomicLong();
	private static volatile boolean started;

	private RequestCounts() {
	}

	/** One request went out. Pass the path only; the query string is dropped so {@code ?since=} does not split rows. */
	public static void hit(String path) {
		if (path == null) {
			return;
		}
		start();
		COUNTS.merge(route(path), 1, Integer::sum);
	}

	/** A one-off fact worth having in the same log (the heartbeat interval the client settled on, for instance). */
	public static void note(String line) {
		start();
		write("NOTE " + line);
	}

	/** Collapses a path to the route that costs money: ids and hashes become a star. Accepts a full URL or a path. */
	static String route(String path) {
		String p = path;
		int q = p.indexOf('?');
		if (q >= 0) {
			p = p.substring(0, q);
		}
		int scheme = p.indexOf("://");
		if (scheme >= 0) {
			int slash = p.indexOf('/', scheme + 3);
			p = slash >= 0 ? p.substring(slash) : "/";
		}
		int slash = p.indexOf('/', p.startsWith("/") ? 1 : 0);
		String head = slash > 0 ? p.substring(0, slash) : p;
		String tail = slash > 0 ? p.substring(slash) : "";
		// /v1/assets/file/<sha> and /v1/cosmetics/item?id=... are one route each however many ids pass through
		if (tail.startsWith("/assets/file/")) {
			return head + "/assets/file/*";
		}
		if (tail.startsWith("/notes/")) {
			int next = tail.indexOf('/', 6);
			return head + (next > 0 ? tail.substring(0, next) : tail);
		}
		return head + tail;
	}

	private static void start() {
		if (started) {
			return;
		}
		synchronized (RequestCounts.class) {
			if (started) {
				return;
			}
			started = true;
			START.set(System.currentTimeMillis());
			Thread t = new Thread(RequestCounts::loop, "velo-request-counts");
			t.setDaemon(true);
			t.start();
		}
	}

	private static void loop() {
		while (true) {
			try {
				Thread.sleep(60_000L);
			} catch (InterruptedException e) {
				return;
			}
			flush();
		}
	}

	/** One line a minute: the minute number, then route=count for every route seen since the last line. */
	private static void flush() {
		long minutes = (System.currentTimeMillis() - START.get()) / 60_000L;
		StringBuilder line = new StringBuilder("MINUTE ").append(minutes);
		int total = 0;
		java.util.List<String> routes = new java.util.ArrayList<>(COUNTS.keySet());
		java.util.Collections.sort(routes);
		for (String route : routes) {
			Integer n = COUNTS.remove(route);
			if (n == null || n == 0) {
				continue;
			}
			total += n;
			line.append(' ').append(route).append('=').append(n);
		}
		line.append(" TOTAL=").append(total);
		write(line.toString());
	}

	private static void write(String line) {
		try {
			java.nio.file.Path dir = net.fabricmc.loader.api.FabricLoader.getInstance().getGameDir().resolve("velo");
			java.nio.file.Files.createDirectories(dir);
			java.nio.file.Files.writeString(dir.resolve("request-counts.log"), line + System.lineSeparator(),
					java.nio.charset.StandardCharsets.UTF_8,
					java.nio.file.StandardOpenOption.CREATE, java.nio.file.StandardOpenOption.APPEND);
		} catch (Throwable ignored) {
			// best effort
		}
	}
}
