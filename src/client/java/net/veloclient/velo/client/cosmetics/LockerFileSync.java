package net.veloclient.velo.client.cosmetics;

import net.veloclient.velo.client.cosmetics.CapeManager;
import net.veloclient.velo.config.ConfigManager;
import net.veloclient.velo.config.SharedFileState;
import net.veloclient.velo.config.VeloPaths;

import java.nio.file.Files;
import java.nio.file.Path;
import java.util.LinkedHashMap;
import java.util.Map;

/**
 * The launcher's Locker and the game share the same files: what one equips (or a cloak it adds) shows up in the other
 * within half a second, without a restart. Each manager's {@code reloadFromDisk} only reads - it never saves - so a
 * change can't bounce back and forth. The name style watches its own file ({@code NameStyles}).
 *
 * <p>Changes are found by content ({@link SharedFileState}): the game's own writes are recorded when it saves
 * ({@link ConfigManager#save}), a half-written file waits for the next check, and a rewrite with the same size in the
 * same clock tick is still seen. Before a manager changes one of these files it calls {@link #pull} so it never writes
 * its stale copy over a newer launcher choice. Switching accounts reads everything again. Something new on you that
 * the wallet doesn't list yet (bought or granted in the launcher a moment ago) asks the server for the wallet again -
 * until then the renderer's ownership check would hide it.
 */
public final class LockerFileSync {

	private static final Map<String, Runnable> FILES = new LinkedHashMap<>();
	private static final SharedFileState STATE = ConfigManager.SHARED_FILES;
	// written on the client thread's check, read by pull (any thread); no lock is held while a manager reloads, so a
	// manager that calls pull from inside its own lock can't deadlock against the tick
	private static volatile String account;
	private static volatile boolean started;
	private static long capesStamp = Long.MIN_VALUE;
	private static long lastWalletAsk;
	private static int ticks;

	static {
		FILES.put("cosmetics-cape.json", CapeManager::reloadEquipped);
		FILES.put("cosmetics-wings.json", net.veloclient.velo.client.cosmetics.wings.WingsManager::reloadFromDisk);
		FILES.put("cosmetics-aura.json", net.veloclient.velo.client.cosmetics.aura.AuraManager::reloadFromDisk);
		FILES.put("cosmetics-wear.json", net.veloclient.velo.client.cosmetics.wear.WearManager::reloadFromDisk);
		FILES.put("cosmetics-killfx.json", net.veloclient.velo.client.cosmetics.killfx.KillFxManager::reloadFromDisk);
		FILES.put("cosmetics-emotes.json", net.veloclient.velo.client.emotes.EmoteCatalog::reloadFromDisk);
		FILES.put("cosmetics-shield.json", net.veloclient.velo.dev.shields.ShieldCosmetics::reloadFromDisk);
		// a launcher equipped something: its module goes on (equipped means visible)
		FILES.put(LockerVisibility.FILE, LockerVisibility::applyRequests);
		// Gemini's review: name-style.json was outside the shared-file set and its own reader compared mtime only, so a
		// Locker write in the same clock tick was never seen. It is watched here now, by content like the rest.
		FILES.put("name-style.json", net.veloclient.velo.client.namestyle.NameStyles::reloadFromDisk);
	}

	private LockerFileSync() {
	}



	/** Client tick: try-on previews every tick, the files every 10 ticks (a few stat calls). */
	public static void tick() {
		CosmeticPreviews.tick();
		// TEMPORARY INSTRUMENT (locker proof): what this client can resolve for the other players it can see.
		RenderProof.tick();
		if (++ticks % 10 != 0) {
			return;
		}
		check();
	}

	private static void check() {
		String now = VeloPaths.account();
		if (!started || !java.util.Objects.equals(account, now)) {
			boolean switched = started;
			started = true;
			account = now;
			// Proof line: the exact folder this game reads cosmetics from, next to the two JVM flags the launcher set.
			// The launcher logs the same file from its own side (launch.rs), so a mismatch is visible in one diff.
			net.veloclient.velo.VeloClient.LOGGER.info("Velo paths: account={} account-flag={} home={} wings-file={}",
					now, System.getProperty("velo.account"), System.getProperty("velo.home"),
					VeloPaths.accountConfig("cosmetics-wings.json"));
			STATE.clear();
			for (String name : FILES.keySet()) {
				STATE.baseline(VeloPaths.accountConfig(name));
				// TEMPORARY INSTRUMENT (locker proof): a baseline taken after the launcher already wrote the file
				// swallows that write for good - this says which files were baselined and when.
				CapeManager.capeDebug("baseline " + name + " exists=" + java.nio.file.Files.exists(VeloPaths.accountConfig(name))
						+ " account=" + now + " started=" + started);
			}
			capesStamp = capesStamp();
			// A baseline taken now says "known"; without this the first write after startup was swallowed for good,
			// because the file never changes again and nothing re-read it (runs 37-39: cloak and the second wear slot).
			for (Runnable reload : FILES.values()) {
				run(reload);
			}
			// equips a launcher made while this game wasn't running (or for this account) switch their modules on now
			run(LockerVisibility::applyRequests);
			if (switched) {
				// Another account (switched in game): what's in memory is the old account's - read this one's files,
				// or the next save would write the old account's look into the new account's folder.
				for (Runnable reload : FILES.values()) {
					run(reload);
				}
				run(CapeManager::reloadFromDisk);
				changedOutside();
			}
			return;
		}
		boolean changed = false;
		for (Map.Entry<String, Runnable> entry : FILES.entrySet()) {
			boolean moved = STATE.changed(VeloPaths.accountConfig(entry.getKey()));
			if (moved) {
				CapeManager.capeDebug("changed " + entry.getKey() + " -> reloading");
				run(entry.getValue());
				changed = true;
			}
		}
		long capes = capesStamp();
		if (capes != capesStamp) {
			capesStamp = capes;
			run(CapeManager::reloadFromDisk);
			changed = true;
		}
		if (changed) {
			changedOutside();
		}
	}

	/**
	 * Before changing {@code fileName} (e.g. {@code cosmetics-wings.json}): reads it first if the launcher changed it
	 * since the last check, so the save that follows starts from the launcher's choice instead of reverting it.
	 */
	public static void pull(String fileName) {
		Runnable reload = FILES.get(fileName);
		if (reload == null || !started || !java.util.Objects.equals(account, VeloPaths.account())) {
			return;
		}
		if (STATE.changed(VeloPaths.accountConfig(fileName))) {
			run(reload);
			// Gemini's review 2026-12-15: pull() runs on heartbeat()'s thread as well as on the client thread. Reading
			// the file again is fine anywhere; the screen check and the window redraw are not - they go to the client
			// thread. And a heartbeat that pulled is about to send the new state itself, so no second sync is queued.
			if (onClientThread()) {
				changedOutside();
			} else {
				changedOutsideLater();
			}
		}
	}

	private static boolean onClientThread() {
		//? if <26.1 {
		net.minecraft.client.MinecraftClient client = net.minecraft.client.MinecraftClient.getInstance();
		return client == null || client.isOnThread();
		//?} else {
		/*net.minecraft.client.Minecraft client = net.minecraft.client.Minecraft.getInstance();
		return client == null || client.isSameThread();
		*///?}
	}

	private static void changedOutside() {
		net.veloclient.velo.client.network.VeloServerClient.syncSoon();
		redrawLocker();
		refreshWalletIfStale();
	}

	/** The UI half of {@link #changedOutside()} for a caller on a background thread (the heartbeat). */
	private static void changedOutsideLater() {
		net.minecraft.client.MinecraftClient client = net.minecraft.client.MinecraftClient.getInstance();
		if (client == null) {
			return;
		}
		client.execute(() -> {
			redrawLocker();
			refreshWalletIfStale();
		});
	}

	/** An open Locker (or other Locker-type window) redraws its "equipped" marks. Client thread only. */
	private static void redrawLocker() {
		if (net.veloclient.velo.client.util.ClientCompat.currentScreen() instanceof net.veloclient.velo.client.gui.window.VeloWindow window) {
			try {
				window.lockerChangedOutside();
			} catch (RuntimeException e) {
				net.veloclient.velo.VeloClient.LOGGER.debug("Locker redraw failed", e);
			}
		}
	}

	/**
	 * Bought or granted in the launcher while the game runs: the wallet the game loaded at sign-in doesn't list it, and
	 * every "do you own it" check (what's drawn on you, what's sent to others) would hide it. At most every 3 s.
	 */
	private static void refreshWalletIfStale() {
		long time = System.currentTimeMillis();
		if (time - lastWalletAsk > 3_000 && net.veloclient.velo.client.network.VeloServerClient.sessionToken() != null) {
			lastWalletAsk = time;
			net.veloclient.velo.client.network.StoreClient.refreshWallet();
		}
	}

	private static void run(Runnable reload) {
		try {
			reload.run();
		} catch (RuntimeException e) {
			net.veloclient.velo.VeloClient.LOGGER.debug("Locker sync reload failed", e);
		}
	}

	private static long stamp(Path file) {
		try {
			return Files.exists(file) ? Files.getLastModifiedTime(file).toMillis() ^ Files.size(file) << 40 : 0;
		} catch (Exception e) {
			return -1;
		}
	}

	/** Changes when a cloak bundle is added, removed or rewritten (bundles are written with a rename, never in place). */
	private static long capesStamp() {
		try (var files = Files.list(VeloPaths.capes())) {
			long[] sum = {0};
			files.filter(p -> p.toString().endsWith(".velocape")).sorted()
					.forEach(p -> sum[0] = sum[0] * 31 + p.getFileName().hashCode() + stamp(p));
			return sum[0];
		} catch (Exception e) {
			return 0;
		}
	}
}
