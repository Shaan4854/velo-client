package net.veloclient.velo.client.devtools;

import net.minecraft.client.MinecraftClient;
import net.veloclient.velo.VeloClient;
import net.veloclient.velo.client.emotes.Emotes;
import net.veloclient.velo.client.network.SocialClient;

import java.nio.file.Files;
import java.nio.file.Path;
import java.util.UUID;

/**
 * CI-only (throwaway branch): two clients in one dedicated-server world. Role A equips a cloak and plays emotes, role B
 * (watching from the position the workflow teleports it to) screenshots A before and during every emote.
 * -Dvelo.twoPlayer=A|B, -Dvelo.twoPlayer.dir=/tmp/tp. Phases are driven by files the workflow writes.
 */
public final class TwoPlayerTest {
	private static String role;
	private static Path dir;

	private TwoPlayerTest() {
	}

	public static void initIfRequested() {
		role = System.getProperty("velo.twoPlayer");
		if (role == null || role.isBlank()) {
			return;
		}
		dir = Path.of(System.getProperty("velo.twoPlayer.dir", "/tmp/tp"));
		Thread t = new Thread(TwoPlayerTest::run, "velo-twoplayer");
		t.setDaemon(true);
		t.start();
	}

	private static void log(String msg) {
		VeloClient.LOGGER.info("TWOPLAYER {} {}", role, msg);
	}

	private static boolean waitFor(String what, int seconds, java.util.function.BooleanSupplier c) throws InterruptedException {
		long end = System.currentTimeMillis() + seconds * 1000L;
		while (System.currentTimeMillis() < end) {
			try {
				if (c.getAsBoolean()) {
					return true;
				}
			} catch (RuntimeException ignored) {
				// keep polling
			}
			Thread.sleep(500);
		}
		log("TIMEOUT " + what);
		return false;
	}

	private static UUID dashed(String u) {
		String h = u.replace("-", "");
		return UUID.fromString(h.replaceFirst("(\\p{XDigit}{8})(\\p{XDigit}{4})(\\p{XDigit}{4})(\\p{XDigit}{4})(\\p{XDigit}+)", "$1-$2-$3-$4-$5"));
	}

	private static String selfName(MinecraftClient mc) {
		return mc.player.getName().getString();
	}

	private static UUID otherUuid(MinecraftClient mc, String name) {
		for (var p : mc.world.getPlayers()) {
			if (p.getName().getString().equals(name)) {
				return p.getUuid();
			}
		}
		return null;
	}

	private static void shot(MinecraftClient mc, String name) {
		try {
			Files.createDirectories(dir.resolve("shots"));
			Path file = dir.resolve("shots").resolve(name + ".png");
			mc.execute(() -> net.minecraft.client.util.ScreenshotRecorder.takeScreenshot(mc.getFramebuffer(), image -> {
				try (image) {
					image.writeTo(file);
					log("shot saved " + file.getFileName());
				} catch (Exception e) {
					log("shot failed " + e);
				}
			}));
		} catch (Exception e) {
			log("shot failed " + e);
		}
	}

	private static String read(String f) throws Exception {
		return Files.readString(dir.resolve(f)).trim();
	}

	private static void touch(String f, String content) throws Exception {
		Files.createDirectories(dir);
		Files.writeString(dir.resolve(f), content);
	}

	private static boolean exists(String f) {
		return Files.exists(dir.resolve(f));
	}

	private static void run() {
		try {
			MinecraftClient mc = MinecraftClient.getInstance();
			if (!waitFor("in world", 600, () -> mc.world != null && mc.player != null)) {
				return;
			}
			log("in world as " + selfName(mc) + " uuid=" + mc.player.getUuid());
			mc.execute(() -> mc.options.hudHidden = true);
			if (!waitFor("backend ready", 180, () -> SocialClient.isReady() && SocialClient.snapshot().me != null)) {
				return;
			}
			log("backend ready, backend uuid=" + SocialClient.myUuidPublic() + " entity uuid=" + mc.player.getUuid());
			touch("name-" + role, selfName(mc));
			touch("backend-uuid-" + role, SocialClient.myUuidPublic());
			if (role.equals("A")) {
				runA(mc);
			} else {
				runB(mc);
			}
		} catch (Exception e) {
			log("exception " + e);
		}
	}

	private static void runA(MinecraftClient mc) throws Exception {
		UUID self = mc.player.getUuid();
		String cape = null;
		if (waitFor("cloak catalog", 120, () -> !net.veloclient.velo.client.offline.OfflineLockerCloaks.missing().isEmpty())) {
			var item = net.veloclient.velo.client.offline.OfflineLockerCloaks.missing().get(0);
			String[] c = new String[1];
			waitFor("cloak import", 120, () -> (c[0] = net.veloclient.velo.client.offline.OfflineCosmetics.importCape(item.id())) != null);
			cape = c[0];
			if (cape != null) {
				net.veloclient.velo.client.cosmetics.CapeManager.equip(cape);
				net.veloclient.velo.client.network.VeloServerClient.syncSoon();
				log("cloak equipped: " + item.name() + " (" + item.id() + ")");
				touch("cape-item", item.id() + "|" + item.name());
			}
		}
		touch("ready-A", "1");
		for (int n = 0; n < 40; n++) {
			if (!waitFor("phase-" + n, 900, () -> exists("phase-" + nextPhase[0]))) {
				return;
			}
			int cur = nextPhase[0]++;
			String id = read("phase-" + cur);
			if (id.equals("end")) {
				log("end");
				return;
			}
			if (!waitFor("bready-" + cur, 300, () -> exists("bready-" + cur))) {
				return;
			}
			log("playing " + id + " in phase " + cur);
			Emotes.playLocal(self, id);
			Thread.sleep(1500);
			waitFor("emote end", 25, () -> !Emotes.playing(self));
			touch("adone-" + cur, "1");
		}
	}

	private static final int[] nextPhase = {0};

	private static void runB(MinecraftClient mc) throws Exception {
		if (!waitFor("A name", 300, () -> exists("name-A"))) {
			return;
		}
		String aName = read("name-A");
		if (!waitFor("A in my world", 300, () -> otherUuid(mc, aName) != null)) {
			return;
		}
		UUID a = otherUuid(mc, aName);
		log("A is " + aName + " entity uuid=" + a);
		String[] capeSeen = new String[1];
		waitFor("A cloak known", 150, () -> exists("cape-item")
				&& (capeSeen[0] = net.veloclient.velo.client.network.VeloUserRegistry.capeIdFor(a, aName)) != null);
		log("A cloak id seen by B: " + capeSeen[0] + " (A's item: " + (exists("cape-item") ? read("cape-item") : "none") + ")");
		touch("ready-B", "1");
		for (int cur = 0; cur < 40; cur++) {
			final int ph = cur;
			if (!waitFor("phase-" + ph, 900, () -> exists("phase-" + ph))) {
				return;
			}
			String id = read("phase-" + ph);
			if (id.equals("end")) {
				log("end");
				return;
			}
			String view = exists("view-" + ph) ? read("view-" + ph) : "back";
			String tag = String.format("p%02d-%s-%s", ph, view, id);
			Thread.sleep(6000); // teleport + chunk/entity settle in software GL
			shot(mc, tag + "-0-idle");
			Thread.sleep(4000);
			// remember the entry now so only a NEW emote of A counts
			Object[] before = {null};
			Emotes.forEachPlaying((u, pl) -> {
				if (u.equals(a)) {
					before[0] = pl;
				}
			});
			touch("bready-" + ph, "1");
			Object[] now = {null};
			long t0 = System.currentTimeMillis();
			boolean seen = false;
			while (System.currentTimeMillis() - t0 < 90_000) {
				Emotes.forEachPlaying((u, pl) -> {
					if (u.equals(a)) {
						now[0] = pl;
					}
				});
				if (now[0] != null && now[0] != before[0]) {
					seen = true;
					break;
				}
				Thread.sleep(10);
			}
			log(tag + " emote seen by B: " + seen + " after " + (System.currentTimeMillis() - t0) + " ms");
			if (seen) {
				int shots = 0;
				long s0 = System.currentTimeMillis();
				while (shots < 14 && System.currentTimeMillis() - s0 < 16_000) {
					float sec = ((Emotes.Playing) now[0]).seconds();
					log(tag + " shot " + shots + " emote-seconds=" + sec + " playing=" + Emotes.playing(a));
					shot(mc, tag + "-1-play-" + String.format("%02d", shots));
					shots++;
					Thread.sleep(700);
				}
			}
			touch("bdone-" + ph, seen ? "seen" : "not-seen");
		}
	}
}
