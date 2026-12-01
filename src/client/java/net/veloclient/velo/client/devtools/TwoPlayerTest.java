package net.veloclient.velo.client.devtools;

import net.minecraft.client.MinecraftClient;
import net.veloclient.velo.VeloClient;
import net.veloclient.velo.client.emotes.Emotes;
import net.veloclient.velo.client.network.SocialClient;

import java.nio.file.Files;
import java.nio.file.Path;
import java.util.UUID;

/**
 * CI-only (throwaway branch): two clients in one dedicated-server world. Role A equips a local skin (offline account), role B screenshots A.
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
		java.awt.image.BufferedImage img = new java.awt.image.BufferedImage(64, 64, java.awt.image.BufferedImage.TYPE_INT_ARGB);
		for (int y = 0; y < 64; y++) {
			for (int x = 0; x < 64; x++) {
				img.setRGB(x, y, ((x / 4 + y / 4) % 2 == 0) ? 0xFFFF00FF : 0xFF00E0FF); // loud magenta/cyan checkerboard
			}
		}
		java.io.ByteArrayOutputStream out = new java.io.ByteArrayOutputStream();
		javax.imageio.ImageIO.write(img, "png", out);
		var skin = net.veloclient.velo.client.skins.SkinLibrary.addPng("ci-test-skin", out.toByteArray(), false);
		net.veloclient.velo.client.offline.OfflineSkin.equipLocal(skin);
		log("A equipped offline skin " + skin.id() + " active=" + net.veloclient.velo.client.offline.OfflineCosmetics.isActive());
		touch("ready-A", "1");
		for (int n = 0; n < 40; n++) {
			if (!waitFor("phase-" + nextPhase[0], 900, () -> exists("phase-" + nextPhase[0]))) {
				return;
			}
			int cur = nextPhase[0]++;
			if (read("phase-" + cur).equals("end")) {
				log("end");
				return;
			}
			if (!waitFor("bready-" + cur, 300, () -> exists("bready-" + cur))) {
				return;
			}
			if (!waitFor("bdone-" + cur, 300, () -> exists("bdone-" + cur))) {
				return;
			}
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
		log("A is " + aName + " entity uuid=" + a + " version=" + a.version());
		var before = net.veloclient.velo.client.skins.RemoteSkinCache.forPlayer(a, aName);
		log("B sees shared skin right away: " + (before != null));
		boolean got = waitFor("A shared skin", 150, () -> net.veloclient.velo.client.skins.RemoteSkinCache.forPlayer(a, aName) != null);
		log("RESULT shared skin loaded by B: " + got);
		touch("ready-B", "1");
		for (int cur = 0; cur < 40; cur++) {
			final int ph = cur;
			if (!waitFor("phase-" + ph, 900, () -> exists("phase-" + ph))) {
				return;
			}
			if (read("phase-" + ph).equals("end")) {
				log("end");
				return;
			}
			String view = exists("view-" + ph) ? read("view-" + ph) : "back";
			Thread.sleep(6000); // teleport + settle in software GL
			shot(mc, String.format("p%02d-%s-skin-0", ph, view));
			Thread.sleep(2500);
			shot(mc, String.format("p%02d-%s-skin-1", ph, view));
			Thread.sleep(2500);
			touch("bready-" + ph, "1");
			touch("bdone-" + ph, got ? "skin" : "no-skin");
		}
	}
}
